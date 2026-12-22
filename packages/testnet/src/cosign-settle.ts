/**
 * `cosign-settle`'s input and checks: one public exit's `settlePublicExit` arguments with the enclave's co-signature,
 * and a checkpoint the co-signature does not cover, whose `eth_call` must fail on the signer before the real settle is
 * sent; the leaf is consumed before the co-signature is checked, so that is the only rejection observable.
 */
import {
	type Address,
	decodeErrorResult,
	encodeFunctionData,
	type Hash,
	type Hex,
	isAddress,
	isAddressEqual,
	isHex,
	parseAbi,
	parseEventLogs,
	type PublicClient,
	type TransactionReceipt,
} from "viem"
import { z } from "zod"
import { GuardError } from "./errors"
import { reread } from "./reread"
import type { KeyedTx } from "./tee-send"
import { PORTAL_ABI, TEE_REGISTRY_ABI, type TeeTargets } from "./tee-targets"

// 250,404 against fakes whose Outbox skips the membership proof; the real Outbox's consume adds to it.
export const SETTLE_GAS = 1_000_000n

const decimal = z.string().regex(/^(0|[1-9][0-9]{0,76})$/)
// Lower-cased once here: the receipt's topics and the chain's answers are lower-case hex.
const word = z
	.string()
	.refine((v) => isHex(v) && v.length === 66, "a 32-byte word")
	.transform((v) => v.toLowerCase())
const address = z.string().refine((v) => isAddress(v, { strict: false }), "an address")
const signature = z.string().refine((v) => isHex(v) && v.length === 132, "a 65-byte signature")

/** The exit file `cosign-settle` reads; every number is a decimal string. */
export const exitSchema = z
	.object({
		portal: address,
		payee: address,
		amount: decimal,
		epoch: decimal,
		numCheckpointsInEpoch: decimal,
		leafIndex: decimal,
		path: z.array(word).max(64),
		cosign: z.object({ checkpointNumber: decimal, exitId: word, signature }).strict(),
		/** A proven checkpoint other than the co-signed one: the same co-signature over it recovers to no registered key. */
		rejectionCheckpoint: decimal,
	})
	.strict()
	.refine((e) => e.rejectionCheckpoint !== e.cosign.checkpointNumber, "rejectionCheckpoint must differ from the co-signed checkpoint")

export type Exit = z.infer<typeof exitSchema>

/** @throws GuardError `exit` naming each offending field */
export function parseExit(json: unknown): Exit {
	const r = exitSchema.safeParse(json)
	if (!r.success) throw new GuardError("exit", r.error.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; "))
	return r.data
}

export function settleData(e: Exit, checkpointNumber: string = e.cosign.checkpointNumber): Hex {
	return encodeFunctionData({
		abi: PORTAL_ABI,
		functionName: "settlePublicExit",
		args: [
			e.payee as Address,
			BigInt(e.amount),
			BigInt(e.epoch),
			BigInt(e.numCheckpointsInEpoch),
			BigInt(e.leafIndex),
			e.path as Hex[],
			{ checkpointNumber: BigInt(checkpointNumber), exitId: e.cosign.exitId as Hex, signature: e.cosign.signature as Hex },
		],
	})
}

export const settleTx = (portal: Address, e: Exit): KeyedTx => ({ step: "settle", to: portal, data: settleData(e), gas: SETTLE_GAS })

/** viem's names for an endpoint's answer that the call reverted, as opposed to a failed request. */
const REVERTS = new Set(["ExecutionRevertedError", "RawContractError", "ContractFunctionRevertedError"])

/**
 * The revert along `e`'s cause chain, where viem nests the endpoint's answer, with the first revert data the chain
 * carries. Data alone proves nothing: a failed request carries the endpoint's own, so only a chain viem classified as
 * a revert counts.
 */
function revertIn(e: unknown): { data?: Hex } | undefined {
	let reverted = false
	let data: Hex | undefined
	for (let c: unknown = e, depth = 0; c && depth < 16; c = (c as { cause?: unknown }).cause, depth++) {
		const d = (c as { data?: unknown }).data
		const raw = typeof d === "string" ? d : (d as { data?: unknown } | undefined)?.data
		if (!data && typeof raw === "string" && isHex(raw) && raw.length >= 10) data = raw
		reverted ||= REVERTS.has((c as { name?: unknown }).name as string)
	}
	if (!reverted) return undefined
	return data ? { data } : {}
}

/**
 * The revert of `eth_call(data)` decoded against the portal's errors, or `undefined` when it does not revert: at the
 * latest block, or at the canonical block `blockHash` when given, re-read while a backend lacks it.
 * @throws the call's own error when it failed without reverting (a timeout, a refused request), which is no answer
 */
export async function revertOf(
	l1: Pick<PublicClient, "call">,
	from: Address,
	to: Address,
	data: Hex,
	blockHash?: Hash,
	pollMs = 3_000,
): Promise<{ name: string; args: readonly unknown[] } | undefined> {
	if (!blockHash) return decodedRevert(() => l1.call({ account: from, to, data }))
	return reread(() => decodedRevert(() => l1.call({ account: from, to, data, blockHash, requireCanonical: true })), pollMs)
}

/**
 * The portal's errors and the Aztec Outbox's refusal of a message it already consumed, which a replayed settle meets
 * once the portal's reserve covers the exit.
 */
const REVERT_ABI = [...PORTAL_ABI, ...parseAbi(["error Outbox__AlreadyNullified(uint256 checkpoint, uint256 leafIndex)"])]

/** The revert `call` meets, decoded against `REVERT_ABI`, or `undefined`; any other failure is rethrown. */
async function decodedRevert(call: () => Promise<unknown>): Promise<{ name: string; args: readonly unknown[] } | undefined> {
	try {
		await call()
		return undefined
	} catch (e) {
		const r = revertIn(e)
		if (!r) throw e
		if (!r.data) return { name: "revert without data", args: [] }
		try {
			const decoded = decodeErrorResult({ abi: REVERT_ABI, data: r.data })
			return { name: decoded.errorName, args: decoded.args ?? [] }
		} catch {
			return { name: r.data.slice(0, 10), args: [] }
		}
	}
}

const TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"])

/**
 * The confirmed settle paid this exit: its receipt holds the portal's `ExitSettled` for the payee, amount and exit id
 * and the asset's transfer of exactly the amount from the portal to the payee, `exitPaid` holds at its block, and
 * replaying the exit reverts there; both reads are at the receipt's block hash, re-read while a backend lacks it.
 * @throws Error naming what the receipt or the chain does not show; a read's error, as {@link reread}
 */
export async function assertSettled(
	l1: Pick<PublicClient, "call" | "readContract">,
	portal: Address,
	asset: Address,
	from: Address,
	e: Exit,
	receipt: TransactionReceipt,
	pollMs = 3_000,
): Promise<{ replay: string }> {
	const amount = BigInt(e.amount)
	const settledLog = parseEventLogs({ abi: PORTAL_ABI, eventName: "ExitSettled", logs: receipt.logs }).filter(
		(l) => isAddressEqual(l.address, portal) && l.args.exitId.toLowerCase() === e.cosign.exitId.toLowerCase(),
	)
	const [s] = settledLog
	if (settledLog.length !== 1 || !s || !isAddressEqual(s.args.payee, e.payee as Address) || s.args.amount !== amount)
		throw new Error(`the settle's receipt holds no single ExitSettled for ${e.cosign.exitId} paying ${amount} to ${e.payee}`)
	const transfers = parseEventLogs({ abi: TRANSFER, eventName: "Transfer", logs: receipt.logs }).filter(
		(l) => isAddressEqual(l.address, asset) && isAddressEqual(l.args.from, portal),
	)
	const [t] = transfers
	if (transfers.length !== 1 || !t || !isAddressEqual(t.args.to, e.payee as Address) || t.args.value !== amount)
		throw new Error(`the settle's receipt holds no single transfer of ${amount} from the portal to ${e.payee}`)
	const paid = await reread(
		() =>
			l1.readContract({
				address: portal,
				abi: PORTAL_ABI,
				functionName: "exitPaid",
				args: [e.cosign.exitId as Hex],
				blockHash: receipt.blockHash,
				requireCanonical: true,
			}),
		pollMs,
	)
	if (!paid) throw new Error(`exitPaid(${e.cosign.exitId}) is false at the settle's block ${receipt.blockNumber}`)
	const replay = await revertOf(l1, from, portal, settleData(e), receipt.blockHash, pollMs)
	if (!replay) throw new Error("replaying the settled exit does not revert")
	return { replay: replay.name }
}

/**
 * The exit is the file's portal's, the co-signature over another checkpoint reverts `UnregisteredSigner` naming a key
 * the registry does not hold, and the real settle does not revert: all by `eth_call`, before any key is read.
 * @throws GuardError `exit`
 */
export async function assertRejectionThenSettle(
	l1: Pick<PublicClient, "call" | "readContract">,
	t: TeeTargets,
	from: Address,
	e: Exit,
): Promise<{ rejectedSigner: Address }> {
	if (e.portal.toLowerCase() !== t.portal.toLowerCase())
		throw new GuardError("exit", `the exit names portal ${e.portal}, the file ${t.portal}`)
	const rejected = await revertOf(l1, from, t.portal, settleData(e, e.rejectionCheckpoint))
	if (rejected?.name !== "UnregisteredSigner")
		throw new GuardError(
			"exit",
			`the co-signature over checkpoint ${e.rejectionCheckpoint} gives ${rejected?.name ?? "no revert"}, not UnregisteredSigner`,
		)
	const signer = rejected.args[0] as Address
	if (await l1.readContract({ address: t.registry, abi: TEE_REGISTRY_ABI, functionName: "isTeeRegistered", args: [signer] }))
		throw new GuardError("exit", `the rejection named ${signer}, which the registry holds`)
	const real = await revertOf(l1, from, t.portal, settleData(e))
	if (real) throw new GuardError("exit", `the co-signed settle would revert ${real.name}`)
	return { rejectedSigner: signer }
}
