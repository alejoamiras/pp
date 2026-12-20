/**
 * `cosign-settle`'s input and checks: one public exit's `settlePublicExit` arguments with the enclave's co-signature,
 * and a checkpoint the co-signature does not cover, whose `eth_call` must fail on the signer before the real settle is
 * sent; the leaf is consumed before the co-signature is checked, so that is the only rejection observable.
 */
import { type Address, decodeErrorResult, encodeFunctionData, type Hex, isAddress, isHex, type PublicClient } from "viem"
import { z } from "zod"
import { GuardError } from "./errors"
import type { KeyedTx } from "./tee-send"
import { PORTAL_ABI, TEE_REGISTRY_ABI, type TeeTargets } from "./tee-targets"

// 250,404 against fakes whose Outbox skips the membership proof; the real Outbox's consume adds to it.
export const SETTLE_GAS = 1_000_000n

const decimal = z.string().regex(/^(0|[1-9][0-9]{0,76})$/)
const word = z.string().refine((v) => isHex(v) && v.length === 66, "a 32-byte word")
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

/** The first revert data along `e`'s cause chain, where viem nests the endpoint's answer. */
function revertData(e: unknown): Hex | undefined {
	for (let c: unknown = e, depth = 0; c && depth < 16; c = (c as { cause?: unknown }).cause, depth++) {
		const d = (c as { data?: unknown }).data
		const raw = typeof d === "string" ? d : (d as { data?: unknown } | undefined)?.data
		if (typeof raw === "string" && isHex(raw) && raw.length >= 10) return raw
	}
	return undefined
}

/** The revert of `eth_call(data)` decoded against the portal's errors, or `undefined` when it does not revert. */
export async function revertOf(
	l1: Pick<PublicClient, "call">,
	from: Address,
	to: Address,
	data: Hex,
): Promise<{ name: string; args: readonly unknown[] } | undefined> {
	try {
		await l1.call({ account: from, to, data })
		return undefined
	} catch (e) {
		const raw = revertData(e)
		if (!raw) return { name: "unknown", args: [] }
		try {
			const r = decodeErrorResult({ abi: PORTAL_ABI, data: raw })
			return { name: r.errorName, args: r.args ?? [] }
		} catch {
			return { name: raw.slice(0, 10), args: [] }
		}
	}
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
