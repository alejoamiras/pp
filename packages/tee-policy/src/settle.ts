/**
 * S2: whether the enclave co-signs a settle, from public data only. Every value a check reads is proven under
 * `archiveRoot`, which the portal checks is `archiveAt(checkpointNumber)` before it pays, so nothing is taken on the
 * client's word but the request's shape. A refusal names the first check that fails, in `SETTLE_REFUSALS`' order.
 */
import { ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { linkHashV1 } from "@pp/bridge-spec/aztec/link"
import { ACTOR_NUMBER_MAX, registerSignerLeaf } from "@pp/bridge-spec/aztec/register-signer"
import { type ValidityV1, validityExpiredV1 } from "@pp/bridge-spec/aztec/validity"
import { type CosignExitV2, exitIdOf } from "@pp/bridge-spec/cosign"
import { derive, publicInput } from "./constrained"
import { verifyBlockHeaderInArchive, verifyL1ToL2MessageMembership } from "./membership"
import type { ArchiveWitness, SettleRequestV2 } from "./policy-signer"
import type { SettleRefusal } from "./refusals"
import { type OneS1, oneS1, s1Signer } from "./s1"
import { verifyAndDecodeArchivedTxEffects } from "./verify-and-decode-tx-effects"

/** What the enclave signs for a settle `checkSettle` passes, reached through this package because the enclave names no other. */
export { type CosignExitV2, cosignExitDigestV2 } from "@pp/bridge-spec/cosign"

/** The policy's refusal of a settle request, naming the check that failed. */
export class SettleRefusedError extends Error {
	constructor(readonly code: SettleRefusal) {
		super(`settle refused: ${code}`)
		this.name = "SettleRefusedError"
	}
}

const refuse = (code: SettleRefusal): never => {
	throw new SettleRefusedError(code)
}

/** `check`, with any failure read as `code`. */
const or = <T>(code: SettleRefusal, check: () => Promise<T>): Promise<T> => check().catch(() => refuse(code))

const S1_PROBLEM: Record<Extract<OneS1, { problem: unknown }>["problem"], SettleRefusal> = {
	missing: "S2_S1_MISSING",
	many: "S2_S1_MANY",
	malformed: "S2_S1_MALFORMED",
}

type Root = ReturnType<typeof publicInput<Fr>>
type Hex = `0x${string}`

/** `core`'s link hash; a core no link holds, or whose registration no Aztec actor can name, is refused first. */
function linkOf(core: SettleRequestV2["core"]): Hex {
	if (!(core.chainId <= ACTOR_NUMBER_MAX && core.rollupVersion <= ACTOR_NUMBER_MAX)) return refuse("S2_LINK_MALFORMED")
	try {
		return linkHashV1(core)
	} catch {
		return refuse("S2_LINK_MALFORMED")
	}
}

/** The archive the request names, which the portal binds to its checkpoint. */
function rootOf(req: SettleRequestV2): Root {
	try {
		return publicInput(Fr.fromHexString(req.archiveRoot), "the portal checks it is archiveAt(checkpointNumber)")
	} catch {
		return refuse("S2_TX_NOT_IN_ARCHIVE")
	}
}

/** `w`'s header proven into `root` at the leaf its block number names. */
const inArchive = (w: ArchiveWitness, root: Root) =>
	verifyBlockHeaderInArchive(w.header, new MembershipWitness(ARCHIVE_HEIGHT, BigInt(w.header.getBlockNumber()), w.siblingPath), root)

/** T's effect and its block's header, both proven into `root`. */
async function provenTx(req: SettleRequestV2, root: Root) {
	const { archiveMembershipWitness: w, txEffectsHints: hints } = req.tx
	// The verifier folds the header at whatever leaf the witness names; a block's only leaf is its number.
	if (w.leafIndex !== BigInt(hints.txBlockHeader.getBlockNumber())) return refuse("S2_TX_NOT_IN_ARCHIVE")
	return or("S2_TX_NOT_IN_ARCHIVE", () => verifyAndDecodeArchivedTxEffects(req.tx, root))
}

type Proven = Awaited<ReturnType<typeof provenTx>>["txEffect"]

/** T's one S1 for the request's link, and the key that signed it. */
async function authenticS1(req: SettleRequestV2, effect: Proven, link: Hex) {
	const found = await oneS1(effect.privateLogs, req.core.token)
	if ("problem" in found) return refuse(S1_PROBLEM[found.problem])
	const signer = s1Signer(found.s1)
	if (!signer || BigInt(found.s1.linkHash) !== BigInt(link)) return refuse("S2_S1_INVALID")
	return { s1: found.s1, publicKey: signer.publicKey }
}

/** `reg` proves the key's `register_signer` leaf in the L1→L2 tree of a block of `root`. */
const registered = (req: SettleRequestV2, root: Root, publicKey: Buffer) =>
	or("S2_SIGNER_UNREGISTERED", async () => {
		const header = await inArchive(req.reg.archive, root)
		const leaf = await registerSignerLeaf(req.core, publicKey, req.reg.leaf.leafIndex)
		await verifyL1ToL2MessageMembership(
			leaf,
			req.reg.leaf,
			derive(header, (h) => h.state.l1ToL2MessageTree.root),
		)
	})

/** `anchor` is S1's anchor block, proven into `root`; returns its header. */
async function anchored(req: SettleRequestV2, root: Root, s1: ValidityV1) {
	if (BigInt((await req.anchor.header.hash()).toString()) !== BigInt(s1.anchorBlockHash)) return refuse("S2_ANCHOR")
	return or("S2_ANCHOR", () => inArchive(req.anchor, root))
}

const countOf = (xs: readonly bigint[], x: bigint): number => xs.filter((y) => y === x).length

/**
 * The co-signature's fields for a settle of `req`'s exit, once every check holds: the burn is in T, T carries the
 * exit's message at `indexInTx` no more often than S1 lists it, and `exitId` comes from T's own hash.
 * @throws SettleRefusedError with the code of the first check that fails
 */
export async function checkSettle(req: SettleRequestV2): Promise<CosignExitV2> {
	const link = linkOf(req.core)
	const root = rootOf(req)
	const { txEffect: effect, txBlockHeader } = await provenTx(req, root)
	const message = effect.l2ToL1Msgs[req.indexInTx] ?? refuse("S2_NO_MESSAGE")
	const { s1, publicKey } = await authenticS1(req, effect, link)
	await registered(req, root, publicKey)
	const spent = new Set(effect.nullifiers.map((n) => n.toBigInt()))
	// Hardening: S1's codec already refuses an empty required list, so this length check fires only if that changes.
	if (s1.requiredNullifiers.length === 0 || !s1.requiredNullifiers.every((n) => spent.has(BigInt(n)))) refuse("S2_NULLIFIERS")
	const anchor = await anchored(req, root, s1)
	// Both timestamps are proven under `root`, so the bound trusts no signer-supplied deadline.
	if (validityExpiredV1(s1.kind, anchor.globalVariables.timestamp, txBlockHeader.globalVariables.timestamp)) refuse("S2_EXPIRED")
	const sent = effect.l2ToL1Msgs.map((m) => m.toBigInt())
	if (countOf(sent, message.toBigInt()) > countOf(s1.exitMessageHashes.map(BigInt), message.toBigInt())) refuse("S2_EXIT_COUNT")
	return {
		teeRegistry: req.core.teeRegistry,
		archiveRoot: root.toString() as CosignExitV2["archiveRoot"],
		messageHash: message.toString() as CosignExitV2["messageHash"],
		exitId: exitIdOf(effect.txHash.toString() as CosignExitV2["exitId"], req.indexInTx),
	}
}
