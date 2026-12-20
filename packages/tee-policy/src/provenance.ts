/**
 * Input provenance: a spent note was created by a transaction T0 at or before the operation's anchor, under an S1 an
 * enclave registered for this link signed, which listed the note. By induction every accepted input descends from
 * claims through enclave-checked operations. A refusal names the first check that fails, in `SPEND_REFUSALS`'
 * order. A screened creating S1 holds T0 to its window, as S2 holds the transaction it settles.
 */
import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { BlockHeader } from "@aztec-labs/stdlib/tx"
import type { LinkCore } from "@pp/bridge-spec/aztec/link"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { registerSignerLeaf } from "@pp/bridge-spec/aztec/register-signer"
import { type ValidityV1, validityExpiredV1 } from "@pp/bridge-spec/aztec/validity"
import { inArchive } from "./archive"
import { type Constrained, derive, markConstrained } from "./constrained"
import { verifyL1ToL2MessageMembership } from "./membership"
import { siloedLabelledNote } from "./notes"
import type { SpentNote } from "./policy-signer"
import { type ValidityRefusal, ValidityRefusedError } from "./refusals"
import { type OneS1, oneS1, s1Signer } from "./s1"
import { verifyAndDecodeTxEffectsAtAnchor } from "./verify-and-decode-tx-effects"

type Hex = `0x${string}`

/** The link every spend of one request is checked against; its anchor travels beside it. */
export type Operation = { core: LinkCore; linkHash: Hex; token: AztecAddress }

const refuse = (code: ValidityRefusal): never => {
	throw new ValidityRefusedError(code)
}

const or = <T>(code: ValidityRefusal, check: () => Promise<T>): Promise<T> => check().catch(() => refuse(code))

const S1_PROBLEM: Record<Extract<OneS1, { problem: unknown }>["problem"], ValidityRefusal> = {
	missing: "S1_INPUT_S1_MISSING",
	many: "S1_INPUT_S1_MANY",
	malformed: "S1_INPUT_S1_MALFORMED",
}

/** T0's effect, proven in the anchor block or a block of its archive. */
async function creatingTx(spend: SpentNote, anchor: Constrained<BlockHeader>) {
	const { anchorRelation: relation, txEffectsHints: hints } = spend.creation.tx
	// The verifier folds the header at whatever leaf the witness names; a block's only leaf is its number.
	if (
		relation.kind === "txBlockIsAncestorOfAnchor" &&
		relation.archiveMembershipWitness.leafIndex !== BigInt(hints.txBlockHeader.getBlockNumber())
	)
		return refuse("S1_INPUT_TX")
	return await or("S1_INPUT_TX", () => verifyAndDecodeTxEffectsAtAnchor(spend.creation.tx, anchor))
}

type Effect = Awaited<ReturnType<typeof creatingTx>>

/** T0's one S1 for this link, and the key that signed it. */
async function creatingS1(effect: Effect, op: Operation) {
	const found = await oneS1(effect.privateLogs, op.core.token)
	if ("problem" in found) return refuse(S1_PROBLEM[found.problem])
	const signer = s1Signer(found.s1)
	if (!signer || BigInt(found.s1.linkHash) !== BigInt(op.linkHash)) return refuse("S1_INPUT_S1_INVALID")
	return { s1: found.s1, publicKey: signer.publicKey }
}

/**
 * `creation.reg` proves the key's `register_signer` leaf in the L1→L2 tree of a block of the anchor's archive; the tree
 * only grows, so the leaf is in the anchor's tree too. A key registered in the anchor block itself counts from the next.
 */
const registered = (spend: SpentNote, op: Operation, anchor: Constrained<BlockHeader>, publicKey: Buffer) =>
	or("S1_INPUT_SIGNER", async () => {
		const { archive, leaf } = spend.creation.reg
		const header = await inArchive(
			archive,
			derive(anchor, (h) => h.lastArchive.root),
		)
		const content = await registerSignerLeaf(op.core, publicKey, leaf.leafIndex)
		await verifyL1ToL2MessageMembership(
			content,
			leaf,
			derive(header, (h) => h.state.l1ToL2MessageTree.root),
		)
	})

/**
 * The note's unique hash: its siloed hash is listed once in S1, and exactly one index of T0's note hashes holds it
 * under that index's nonce from T0's first nullifier.
 */
const listedNote = (spend: SpentNote, effect: Effect, s1: ValidityV1, token: AztecAddress) =>
	or("S1_INPUT_NOTE", async () => {
		const note = {
			owner: spend.owner.address,
			label: spend.label.toBigInt(),
			value: spend.value,
			randomness: spend.randomness.toBigInt(),
		}
		const siloed = await siloedLabelledNote(note, token)
		if (s1.siloedNoteHashes.filter((h) => BigInt(h) === siloed).length !== 1) throw new Error("not listed once")
		const first = effect.nullifiers[0]?.toBigInt()
		if (first === undefined) throw new Error("no first nullifier")
		const held: bigint[] = []
		for (const [noteIndex, h] of effect.noteHashes.entries()) {
			const unique = await uniqueNoteHash({
				noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex }),
				siloedNoteHash: siloed,
			})
			if (unique === h.toBigInt()) held.push(unique)
		}
		if (held.length !== 1) throw new Error("not held once")
		return held[0]!
	})

/** S1's required nullifiers are among T0's, so S1 is the one T0 spent its inputs under; the decoder refuses an empty list. */
function requiredInTx(s1: ValidityV1, nullifiers: readonly Fr[]): void {
	const spent = new Set(nullifiers.map((n) => n.toBigInt()))
	if (s1.requiredNullifiers.length === 0 || !s1.requiredNullifiers.every((n) => spent.has(BigInt(n)))) refuse("S1_INPUT_NULLIFIERS")
}

/** `creation.s1Anchor` is S1's anchor block, proven into the anchor's archive; returns its header. */
async function s1Anchored(spend: SpentNote, s1: ValidityV1, anchor: Constrained<BlockHeader>) {
	const w = spend.creation.s1Anchor
	if (BigInt((await w.header.hash()).toString()) !== BigInt(s1.anchorBlockHash)) refuse("S1_INPUT_ANCHOR")
	return await or("S1_INPUT_ANCHOR", () =>
		inArchive(
			w,
			derive(anchor, (h) => h.lastArchive.root),
		),
	)
}

/** T0 landed within its S1's window, when that S1 is screened; T0's block is the one `creatingTx` proved. */
function landedInWindow(spend: SpentNote, s1: ValidityV1, s1Anchor: Constrained<BlockHeader>): void {
	const t0 = markConstrained(spend.creation.tx.txEffectsHints.txBlockHeader, "creatingTx proved it at or before the anchor")
	if (validityExpiredV1(s1.kind, s1Anchor.globalVariables.timestamp, t0.globalVariables.timestamp)) refuse("S1_INPUT_EXPIRED")
}

/**
 * The spent note's unique hash, once its creation is proven: T0 at or before the anchor, T0's one S1 signed by a key
 * registered before the anchor for this link, the note listed by S1 and held once by T0, S1's required nullifiers spent
 * by T0, S1's anchor in the anchor's archive, and T0 within a screened S1's window.
 * @throws ValidityRefusedError with the code of the first check that fails
 */
export async function checkProvenance(spend: SpentNote, op: Operation, anchor: Constrained<BlockHeader>): Promise<bigint> {
	const effect = await creatingTx(spend, anchor)
	const { s1, publicKey } = await creatingS1(effect, op)
	await registered(spend, op, anchor, publicKey)
	const unique = await listedNote(spend, effect, s1, op.token)
	requiredInTx(s1, effect.nullifiers)
	landedInWindow(spend, s1, await s1Anchored(spend, s1, anchor))
	return unique
}
