/**
 * What every co-signed settle must show, around its one send.
 *
 * Before the send, all by `eth_call` with the real settle's own Outbox arguments:
 * - the exit is unpaid;
 * - the real signature recovers to the signer the run asked;
 * - the same signature over another proven checkpoint reverts `UnregisteredSigner`, naming a key the registry does
 *   not hold;
 * - a throwaway key's signature over the real digest reverts `UnregisteredSigner`, naming that key.
 * The Outbox consumes the leaf before the portal checks the co-signature, so only a call made before the settle reaches
 * that check. After the send: the receipt pays the ticket and transfers exactly its amount, `exitPaid` holds, and a
 * replay reverts.
 */
import { computeL2ToL1MessageHash } from "@aztec-labs/stdlib/hash"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { type Cosign, type ExitTicket, PROCESSOR_PORTAL_ABI, ticketExitId } from "@pp/bridge-core"
import { cosignExitDigestV2, exitContentV1, ragequitContentV1 } from "@pp/bridge-spec"
import {
	type Address,
	encodeFunctionData,
	type Hex,
	isAddressEqual,
	parseAbi,
	parseEventLogs,
	type PublicClient,
	recoverAddress,
	type TransactionReceipt,
} from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { revertOf } from "../cosign-settle"
import { reread } from "../reread"
import { CanaryError } from "../report"
import { TEE_REGISTRY_ABI } from "../tee-targets"

const ROLLUP_ARCHIVE = parseAbi(["function archiveAt(uint256) view returns (bytes32)"])
const TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"])

/** The generation a settle is checked against. */
export type SettleTarget = {
	portal: Address
	asset: Address
	hub: Hex
	rollup: Address
	teeRegistry: Address
	rollupVersion: bigint
	chainId: number
	/** The signer the run asked for co-signatures. */
	cosigner: Address
}

type SettleName = "settleRagequit" | "settlePublicExit"
/** A settle call as the client hands it to its wallet. */
export type SettleCall = { functionName: SettleName; args: readonly unknown[] }

/** What one settle's checks saw. */
export type CosignSeen = {
	exitId: Hex
	checkpoint: bigint
	cosigner: Address
	/** The keys each rejected call named: the other checkpoint's recovery, and the throwaway key. */
	otherCheckpoint: Address
	unregistered: Address
	/** The real settle's calldata, replayed after it mined. */
	data: Hex
	/** Every hash this run's sends of the settle returned; the transaction that paid must be one of them. */
	sent: Hex[]
}

export const isSettleCall = (c: { functionName?: unknown }): c is SettleCall =>
	c.functionName === "settleRagequit" || c.functionName === "settlePublicExit"

const fail = (detail: string): never => {
	throw new CanaryError("FAILED", "COSIGN_CHECK", detail)
}

function callData(c: SettleCall, cosign: Cosign): Hex {
	const args = [...c.args.slice(0, -1), cosign]
	return encodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, functionName: c.functionName, args } as never)
}

/** The Outbox message the call's exit consumes: the hub to the portal, with the call's v1 content. */
function messageHashOf(t: SettleTarget, c: SettleCall): Hex {
	const [payee, amount] = c.args as [Address, bigint]
	const content =
		c.functionName === "settleRagequit"
			? ragequitContentV1({ payee, amount, label: c.args[2] as bigint })
			: exitContentV1({ payee, amount })
	return computeL2ToL1MessageHash({
		l2Sender: AztecAddress.fromStringUnsafe(t.hub),
		l1Recipient: EthAddress.fromString(t.portal),
		content: new Fr(content),
		rollupVersion: new Fr(t.rollupVersion),
		chainId: new Fr(t.chainId),
	}).toString() as Hex
}

/** `eth_call` of `data` must revert `UnregisteredSigner`; returns the key it names. */
async function rejectedSigner(l1: Pick<PublicClient, "call">, from: Address, t: SettleTarget, data: Hex, what: string) {
	const r = await revertOf(l1, from, t.portal, data)
	if (r?.name !== "UnregisteredSigner") return fail(`${what} gives ${r?.name ?? "no revert"}, not UnregisteredSigner`)
	return r.args[0] as Address
}

/**
 * The checks before `c` is sent from `from`.
 * @throws CanaryError `COSIGN_CHECK` naming the check that failed
 */
export async function checkBeforeSettle(
	l1: Pick<PublicClient, "call" | "readContract">,
	from: Address,
	t: SettleTarget,
	c: SettleCall,
): Promise<Omit<CosignSeen, "sent">> {
	const cosign = c.args.at(-1) as Cosign
	const { exitId, checkpointNumber: checkpoint } = cosign
	if (await l1.readContract({ address: t.portal, abi: PROCESSOR_PORTAL_ABI, functionName: "exitPaid", args: [exitId] }))
		fail(`exit ${exitId} is paid before its settle`)
	const archiveRoot = await l1.readContract({ address: t.rollup, abi: ROLLUP_ARCHIVE, functionName: "archiveAt", args: [checkpoint] })
	const digest = cosignExitDigestV2({ teeRegistry: t.teeRegistry, archiveRoot, messageHash: messageHashOf(t, c), exitId })
	const cosigner = await recoverAddress({ hash: digest, signature: cosign.signature })
	if (!isAddressEqual(cosigner, t.cosigner)) fail(`exit ${exitId} was co-signed by ${cosigner}, not the signer asked (${t.cosigner})`)
	if (checkpoint === 0n) fail(`exit ${exitId} is co-signed at checkpoint 0, before any exit`)
	const other = { ...cosign, checkpointNumber: checkpoint - 1n }
	const otherCheckpoint = await rejectedSigner(l1, from, t, callData(c, other), `the co-signature over checkpoint ${checkpoint - 1n}`)
	const held = await l1.readContract({
		address: t.teeRegistry,
		abi: TEE_REGISTRY_ABI,
		functionName: "isTeeRegistered",
		args: [otherCheckpoint],
	})
	if (held) fail(`the co-signature over checkpoint ${checkpoint - 1n} names ${otherCheckpoint}, which the registry holds`)
	const throwaway = privateKeyToAccount(generatePrivateKey())
	const forged = { ...cosign, signature: await throwaway.sign({ hash: digest }) }
	const unregistered = await rejectedSigner(l1, from, t, callData(c, forged), "an unregistered key's co-signature")
	if (!isAddressEqual(unregistered, throwaway.address)) fail(`an unregistered key's co-signature names ${unregistered}, not that key`)
	const data = callData(c, cosign)
	const real = await revertOf(l1, from, t.portal, data)
	if (real) fail(`the co-signed settle of ${exitId} would revert ${real.name}`)
	return { exitId, checkpoint, cosigner, otherCheckpoint, unregistered, data }
}

/** Reverts that refuse a second payment of one exit: the Outbox's of a consumed message, and the portal's own mark. */
const SECOND_PAYMENT_REFUSALS: readonly string[] = ["Outbox__AlreadyNullified", "ExitAlreadyPaid"]

/** Whether a replay's revert is a refusal of a second payment. */
export const refusesSecondPayment = (replay: unknown): boolean => SECOND_PAYMENT_REFUSALS.includes(String(replay))

/** The report's note on a replay that the paid-out reserve stopped before the Outbox could refuse it. */
export const NOTHING_LEFT =
	"nothing left to pay; the double payment itself is shown by the first settle's replay, by the stack suite's TP4 and by the L1 suite's test_eachTicketPaysOnce and test_settle_exitIdPaysOnceAtAnyLeaf"

/**
 * The checks after `seen`'s settle of `ticket` mined in `receipt`: its `ExitSettled` and the asset's transfer pay the
 * ticket exactly, `exitPaid` holds at its block, and a replay there is refused as a second payment, or meets
 * `ExceedsReserve` while the reserve at that block is below the ticket's amount (`replayNote` then says so).
 * @throws CanaryError `COSIGN_CHECK`, also when the replay cannot be read
 */
export async function checkAfterSettle(
	l1: Pick<PublicClient, "call" | "readContract">,
	from: Address,
	t: SettleTarget,
	ticket: ExitTicket,
	seen: CosignSeen,
	receipt: TransactionReceipt,
): Promise<{ replay: string; replayNote?: string }> {
	if (seen.exitId.toLowerCase() !== ticketExitId(ticket).toLowerCase()) fail(`the settle's exit id is not ${ticket.l2TxHash}'s`)
	const settled = parseEventLogs({ abi: PROCESSOR_PORTAL_ABI, eventName: "ExitSettled", logs: receipt.logs }).filter(
		(l) => isAddressEqual(l.address, t.portal) && l.args.exitId.toLowerCase() === seen.exitId.toLowerCase(),
	)
	if (settled.length !== 1 || !isAddressEqual(settled[0]!.args.payee, ticket.payee) || settled[0]!.args.amount !== ticket.amount)
		fail(`the settle's receipt holds no single ExitSettled paying ${ticket.amount} to ${ticket.payee}`)
	const transfers = parseEventLogs({ abi: TRANSFER, eventName: "Transfer", logs: receipt.logs }).filter(
		(l) => isAddressEqual(l.address, t.asset) && isAddressEqual(l.args.from, t.portal),
	)
	if (transfers.length !== 1 || !isAddressEqual(transfers[0]!.args.to, ticket.payee) || transfers[0]!.args.value !== ticket.amount)
		fail(`the settle's receipt holds no single transfer of ${ticket.amount} from the portal to ${ticket.payee}`)
	const at = { blockHash: receipt.blockHash, requireCanonical: true } as const
	const paid = await reread(() =>
		l1.readContract({ address: t.portal, abi: PROCESSOR_PORTAL_ABI, functionName: "exitPaid", args: [seen.exitId], ...at }),
	)
	if (!paid) fail(`exitPaid(${seen.exitId}) is false at the settle's block`)
	const what = `replaying the settle of ${seen.exitId}`
	const replay = await revertOf(l1, from, t.portal, seen.data, receipt.blockHash).catch((e: unknown) =>
		fail(`${what} could not be read: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`),
	)
	if (!replay) return fail(`${what} does not revert`)
	if (refusesSecondPayment(replay.name)) return { replay: replay.name }
	if (replay.name !== "ExceedsReserve") return fail(`${what} reverts ${replay.name}, which refuses no second payment`)
	// The portal checks its reserve before the Outbox: once the canary's own bridge is paid out, a replay stops there.
	const [gross, paidOut] = await Promise.all(
		(["grossAccepted", "totalPaid"] as const).map((functionName) =>
			reread(() => l1.readContract({ address: t.portal, abi: PROCESSOR_PORTAL_ABI, functionName, ...at })),
		),
	)
	const reserve = (gross as bigint) - (paidOut as bigint)
	if (reserve >= ticket.amount)
		return fail(`${what} reverts ExceedsReserve while the reserve ${reserve} at its block covers ${ticket.amount}`)
	return { replay: replay.name, replayNote: NOTHING_LEFT }
}

/**
 * `w` with every settle it sends checked first by `checkBeforeSettle`. Once a send returns, what its checks saw goes to
 * `seen` by lower-case exit id, with every hash a send of that exit returned; a send that throws records nothing. A check
 * that throws goes to `refused` under the exit id, since the bridge client reports any error from a send as `UNCERTAIN`.
 * Any other call passes through untouched.
 */
export function checkingSender<W extends { writeContract: (a: never) => Promise<Hex>; account?: { address: Address } }>(
	w: W,
	l1: Pick<PublicClient, "call" | "readContract">,
	t: SettleTarget,
	seen: Map<string, CosignSeen>,
	refused: Map<string, unknown>,
): W {
	const from = w.account?.address ?? fail("the sender has no account")
	const writeContract = async (a: { functionName?: unknown; args?: readonly unknown[] }) => {
		if (!isSettleCall(a as never)) return w.writeContract(a as never)
		const exitKey = ((a as SettleCall).args.at(-1) as Cosign).exitId.toLowerCase()
		refused.delete(exitKey)
		const s = await checkBeforeSettle(l1, from, t, a as SettleCall).catch((e: unknown) => {
			refused.set(exitKey, e)
			throw e
		})
		const hash = await w.writeContract(a as never)
		seen.set(exitKey, { ...s, sent: [...(seen.get(exitKey)?.sent ?? []), hash] })
		return hash
	}
	return { ...w, writeContract } as W
}
