import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { MembershipWitness, SiblingPath } from "@aztec-labs/foundation/trees"
import type { BlockHeader } from "@aztec-labs/stdlib/tx"
import { TxHash } from "@aztec-labs/stdlib/tx"
import { registerSignerLeaf } from "@pp/bridge-spec/aztec/register-signer"
import { type RagequitChange, type RagequitWorld, ragequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import { headerAt, REGISTERED_SIGNER, seededSigner } from "@pp/tee-policy/fixtures/synthetic"
import { checkValidity } from "@pp/tee-policy/validity"
import type { Hex } from "viem"
import { describe, expect, it } from "vitest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../artifacts"
import { type CreationNode, creationOf, ValidityRequestError } from "."

const CLASSES = { hub: tokenBridgeHubArtifact, token: labelledTokenArtifact }
/** The world's registration leaf of its one registered key. */
const SIGNER_AT = 5n

const codeOf = (p: Promise<unknown>) =>
	p.then(
		() => undefined,
		(e) => (e instanceof ValidityRequestError ? e.code : `threw ${e}`),
	)

type Lies = {
	txBlock?: number
	txPath?: boolean
	archiveLeaf?: (n: bigint) => bigint
	l1ToL2Index?: bigint
	numbered?: number
	/** The block the receipt names for T0. */
	t0In?: BlockHeader
}

/** A node over `w`'s chain: blocks 2 to 4 and the anchor, T0 in block 3 or the anchor, each answer bent by `lies`. */
function nodeOver(w: RagequitWorld, inAnchor = false, lies: Lies = {}): CreationNode {
	const blocks = [w.block2, w.block3, w.block4, w.anchor]
	const t0Block = lies.t0In ?? (inAnchor ? w.anchor : w.block3)
	const hints = w.request.spends[0]!.creation.tx.txEffectsHints
	const find = async (hash: { equals(o: unknown): boolean }) => {
		for (const b of blocks) if (hash.equals(await b.hash())) return b
		return undefined
	}
	const node = {
		getTxReceipt: async (tx: TxHash) =>
			tx.equals(w.t0.txHash)
				? { txHash: tx, txEffect: w.t0, blockHash: await t0Block.hash(), blockNumber: t0Block.getBlockNumber() }
				: { txHash: tx },
		getBlockData: async (p: { hash?: { equals(o: unknown): boolean }; number?: number }) => {
			const n = p.number === undefined ? undefined : (lies.numbered ?? p.number)
			const header = p.hash ? await find(p.hash) : blocks.find((b) => b.getBlockNumber() === n)
			return header && { header }
		},
		getTxEffectMembershipWitness: async (tx: TxHash) =>
			tx.equals(w.t0.txHash)
				? {
						blockNumber: lies.txBlock ?? t0Block.getBlockNumber(),
						leafIndex: hints.leafIndex,
						siblingPath: { toFields: () => (lies.txPath ? [Fr.random(), ...hints.siblingPath.slice(1)] : hints.siblingPath) },
					}
				: undefined,
		getBlockHashMembershipWitnessAtArchive: async (ref: { archive: Fr }, hash: { equals(o: unknown): boolean }) => {
			const b = ref.archive.equals(w.archive.root) && (await find(hash))
			if (!b || b === w.anchor) return undefined
			const n = (lies.archiveLeaf ?? ((i) => i))(BigInt(b.getBlockNumber()))
			return new MembershipWitness(ARCHIVE_HEIGHT, n, w.archive.path(n) as never)
		},
		getL1ToL2MessageMembershipWitness: async (ref: { hash: { equals(o: unknown): boolean } }, key: Fr) => {
			const at = ref.hash.equals(await w.block4.hash())
			const leaf = w.request.spends[0]!.creation.reg.leaf
			if (!at || !(await registered(w, SIGNER_AT)).equals(key)) return undefined
			return [
				lies.l1ToL2Index ?? leaf.leafIndex,
				new SiblingPath(
					L1_TO_L2_MSG_TREE_HEIGHT,
					leaf.siblingPath.map((f) => f.toBuffer()),
				),
			]
		},
	}
	return node as unknown as CreationNode
}

const registered = (w: RagequitWorld, index: bigint) => registerSignerLeaf(w.core, seededSigner(REGISTERED_SIGNER).publicKey, index)

const readerOf = (key: Fr | bigint, index: bigint) =>
	({ readContract: async () => [`0x${BigInt(key.toString()).toString(16).padStart(64, "0")}` as Hex, index] }) as unknown as Parameters<
		typeof creationOf
	>[1]

async function prove(w: RagequitWorld, o: { node?: CreationNode; reader?: Parameters<typeof creationOf>[1]; anchor?: BlockHeader } = {}) {
	const reader = o.reader ?? readerOf(await registered(w, SIGNER_AT), SIGNER_AT)
	return creationOf(o.node ?? nodeOver(w), reader, w.core, w.t0.txHash, o.anchor ?? w.anchor)
}

describe("creationOf", () => {
	it("proves the world's note: T0 in the anchor's archive or the anchor itself, its S1's signer and anchor, as the policy signs it", async () => {
		for (const inAnchor of [false, true]) {
			const w = await ragequitWorld(CLASSES, { inAnchor })
			const creation = await prove(w, { node: nodeOver(w, inAnchor) })
			expect(creation).toEqual(w.request.spends[0]!.creation)
			const request = { ...w.request, spends: [{ ...w.request.spends[0]!, creation }] }
			expect(await checkValidity(request)).toEqual(w.expected)
		}
	})

	it("refuses a T0 or an S1 anchor outside the anchor's archive, and a T0 without one S1 for the link", async () => {
		const w = await ragequitWorld(CLASSES)
		const unknown = TxHash.random()
		expect(await codeOf(creationOf(nodeOver(w), readerOf(await registered(w, SIGNER_AT), SIGNER_AT), w.core, unknown, w.anchor))).toBe(
			"NOT_IN_ANCHOR",
		)
		expect(await codeOf(prove(w, { anchor: w.block4 }))).toBe("NOT_IN_ANCHOR")
		for (const [change, code] of [
			[{ logs: () => [] }, "S1_INVALID"],
			[{ s1Core: (c) => ({ ...c, teeL2Recipient: `0x${"22".repeat(32)}` }) }, "S1_INVALID"],
			[{ s1Anchor: () => headerAt(7) }, "NOT_IN_ANCHOR"],
		] as [RagequitChange, string][]) {
			const other = await ragequitWorld(CLASSES, change)
			expect(await codeOf(prove(other))).toBe(code)
		}
	})

	it("refuses a genesis anchor, whose own block cannot prove a registration before it", async () => {
		const w = await ragequitWorld(CLASSES, { inAnchor: true })
		const { lastArchive, state, txEffectsTreeRoot, globalVariables } = w.anchor
		const genesis = headerAt(0, { lastArchive, state, txEffectsTreeRoot }, globalVariables.timestamp)
		expect(await codeOf(prove(w, { node: nodeOver(w, true, { t0In: genesis }), anchor: genesis }))).toBe("NOT_IN_ANCHOR")
	})

	it("refuses a signer the registry does not hold for this link, or whose registration is not in the archive's last block", async () => {
		const w = await ragequitWorld(CLASSES)
		const leaf = await registered(w, SIGNER_AT)
		expect(await codeOf(prove(w, { reader: readerOf(0n, 0n) }))).toBe("SIGNER_UNREGISTERED")
		expect(await codeOf(prove(w, { reader: readerOf(leaf, SIGNER_AT + 1n) }))).toBe("SIGNER_UNREGISTERED")
		const later = SIGNER_AT + 1n
		expect(await codeOf(prove(w, { reader: readerOf(await registered(w, later), later) }))).toBe("MESSAGE_NOT_IN_ANCHOR")
		expect(await codeOf(prove(w, { reader: readerOf(Fr.MODULUS, SIGNER_AT) }))).toBe("NODE_INCONSISTENT")
	})

	it("refuses a node whose witnesses name another block, another archive leaf or another message leaf", async () => {
		const w = await ragequitWorld(CLASSES)
		const lying: Lies[] = [
			{ txBlock: 4 },
			{ txPath: true },
			{ archiveLeaf: (n) => n + 1n },
			{ l1ToL2Index: SIGNER_AT + 1n },
			{ numbered: 2 },
		]
		for (const lies of lying) expect(await codeOf(prove(w, { node: nodeOver(w, false, lies) }))).toBe("NODE_INCONSISTENT")
		// T0's block folds into the archive at leaf 6, which is not its number.
		const misplaced = await ragequitWorld(CLASSES, { archivedAt: 6n })
		const node = nodeOver(misplaced, false, { archiveLeaf: (n) => (n === 3n ? 6n : n) })
		expect(await codeOf(prove(misplaced, { node }))).toBe("NODE_INCONSISTENT")
	})

	it("proves what it was given, whatever the caller changes while a read is pending", async () => {
		const w = await ragequitWorld(CLASSES)
		const core = { ...w.core }
		const inner = nodeOver(w)
		const node = {
			...inner,
			getTxReceipt: (...a: Parameters<CreationNode["getTxReceipt"]>) => {
				core.teeRegistry = "0x0000000000000000000000000000000000000bad"
				core.token = `0x${"0b".repeat(32)}`
				return inner.getTxReceipt(...a)
			},
		}
		const asked: string[] = []
		const leaf = await registered(w, SIGNER_AT)
		const reader = {
			readContract: async (r: { address: string }) => {
				asked.push(r.address)
				return [leaf.toString(), SIGNER_AT]
			},
		} as unknown as Parameters<typeof creationOf>[1]
		expect(await creationOf(node, reader, core, w.t0.txHash, w.anchor)).toEqual(w.request.spends[0]!.creation)
		expect(asked).toEqual([w.core.teeRegistry])
	})
})
