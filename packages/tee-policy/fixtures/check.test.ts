import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { BlockNumber, TreeLeafIndex } from "@aztec-labs/foundation/branded-types"
import { publicKeyFromPrivateKey } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { sha256 } from "@aztec-labs/foundation/crypto/sha256"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees"
import {
	BlockHeader,
	computeTxEffectMembershipWitness,
	GlobalVariables,
	PartialStateReference,
	StateReference,
	TxEffect,
} from "@aztec-labs/stdlib/tx"
import { MAX_DEPTH } from "@pp/bridge-spec"
import { describe, expect, it } from "vitest"
import type { SettleRequestV2 } from "../src/policy-signer"
import type { SettleRefusal } from "../src/refusals"
import { LABEL_PATH_MAX_SIBLINGS } from "../src/requests"
import { toTxEffectHintData } from "../src/tx-effect-hint"
import { fixtureNhkMs } from "./accounts"
import { canonicalText, fileProblems, foreignKeys, listProblems, settleHintProblems } from "./check"
import { PENDING } from "./pending"
import { RECORDINGS, type RecordingSpec } from "./schema"
import { registrationLeaf, sparseTree } from "./synthetic"

const DIR = import.meta.dirname

const CORE = {
	chainId: 31337n,
	rollupVersion: 1n,
	teeRegistry: "0x7e00000000000000000000000000000000000007",
	teeL2Recipient: `0x${"11".repeat(32)}`,
	hub: `0x${"0a".repeat(32)}`,
	token: `0x${"0b".repeat(32)}`,
	portal: "0xb0b0000000000000000000000000000000000b0b",
} as const

const headerAt = (block: number, fields: Parameters<typeof BlockHeader.empty>[0] = {}) =>
	BlockHeader.empty({ globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(block) }), ...fields })

/** An enclave's secp256k1 key, `x ‖ y`, from a public seed. */
const ENCLAVE_KEY = publicKeyFromPrivateKey(sha256(Buffer.from("pp.fixture.enclave.v1"))).subarray(1)

/**
 * A settle request whose every part folds to its root: T is the second of three txs in block 3; S1's anchor is
 * block 2; the registration is the enclave's `register_signer` message in block 4's L1→L2 tree; all three blocks
 * are in the archive the request names.
 */
async function settleRequest(): Promise<SettleRequestV2> {
	const txs = await Promise.all([0, 1, 2].map(() => TxEffect.random({ maxEffects: 2, numL2ToL1Msgs: 2, numPublicCallsPerTx: 0 })))
	const effects = await computeTxEffectMembershipWitness(txs, 1)
	const index = 5n
	const messages = await sparseTree(L1_TO_L2_MSG_TREE_HEIGHT, new Map([[index, await registrationLeaf(CORE, ENCLAVE_KEY, index)]]))
	const l1ToL2MessageTree = new AppendOnlyTreeSnapshot(messages.root, TreeLeafIndex(Number(index) + 1))
	const tBlock = headerAt(3, { txEffectsTreeRoot: effects.root })
	const anchor = headerAt(2)
	const regBlock = headerAt(4, { state: new StateReference(l1ToL2MessageTree, PartialStateReference.empty()) })
	const leaves = new Map<bigint, Fr>()
	for (const h of [anchor, tBlock, regBlock]) leaves.set(BigInt(h.getBlockNumber()), new Fr((await h.hash()).toBuffer()))
	const archive = await sparseTree(ARCHIVE_HEIGHT, leaves)
	const at = (h: BlockHeader) => ({ header: h, siblingPath: archive.path(BigInt(h.getBlockNumber())) as never })
	return {
		core: CORE,
		checkpointNumber: 2n,
		archiveRoot: archive.root.toString(),
		tx: {
			archiveMembershipWitness: new MembershipWitness(ARCHIVE_HEIGHT, 3n, archive.path(3n) as never),
			txEffectsHints: {
				txBlockHeader: tBlock,
				txEffect: await toTxEffectHintData(txs[1]!),
				leafIndex: effects.leafIndex,
				siblingPath: effects.siblingPath.toFields(),
			},
		},
		indexInTx: 1,
		anchor: at(anchor),
		reg: { archive: at(regBlock), leaf: new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, index, messages.path(index) as never) },
	}
}

/** `path` with its first sibling changed, so it folds to another root. */
const bump = (path: readonly Fr[]) => [path[0]!.add(Fr.ONE), ...path.slice(1)] as never

const SPEC: RecordingSpec = { name: "s2-exit-private", method: "cosignSettle", expect: "accepted" }

describe("fixtures:check", () => {
	it("passes the committed fixtures: each file checks, and the list names every recording", async () => {
		const names = readdirSync(DIR).filter((f) => f.endsWith(".json"))
		const problems = await Promise.all(names.map((f) => fileProblems(f.slice(0, -5), readFileSync(join(DIR, f), "utf8"), RECORDINGS)))
		const listed = listProblems(
			names.map((f) => f.slice(0, -5)),
			PENDING,
			RECORDINGS,
		)
		expect([...problems.flat(), ...listed]).toEqual([])
	})

	it("parses a settle recording back to itself, and finds no problem in one whose hints fold to its root", async () => {
		const recording = { name: SPEC.name, method: "cosignSettle", expect: "accepted", request: await settleRequest() }
		const text = await canonicalText(recording)
		expect(await canonicalText(JSON.parse(text))).toBe(text)
		expect(await fileProblems(SPEC.name, text, [SPEC])).toEqual([])
	})

	it("names the one hint each mutation breaks", async () => {
		const good = await settleRequest()
		const cases: [string, (r: SettleRequestV2) => SettleRequestV2][] = [
			["tx has no message at indexInTx", (r) => ({ ...r, indexInTx: 2 })],
			[
				"tx is not in archiveRoot",
				(r) => ({
					...r,
					tx: {
						...r.tx,
						archiveMembershipWitness: new MembershipWitness(
							ARCHIVE_HEIGHT,
							3n,
							bump(r.tx.archiveMembershipWitness.siblingPath),
						),
					},
				}),
			],
			["anchor is not in archiveRoot", (r) => ({ ...r, anchor: { ...r.anchor, siblingPath: bump(r.anchor.siblingPath) } })],
			[
				"reg.archive is not in archiveRoot",
				(r) => ({ ...r, reg: { ...r.reg, archive: { ...r.reg.archive, siblingPath: bump(r.reg.archive.siblingPath) } } }),
			],
		]
		for (const [problem, mutate] of cases) expect(await settleHintProblems(mutate(good))).toEqual([problem])
		expect(await settleHintProblems({ ...good, archiveRoot: `0x${"ff".repeat(32)}` })).toEqual(["archiveRoot is not a field element"])
	})

	it("lets a refused recording break only the hint its rule refuses it for", async () => {
		const good = await settleRequest()
		const problems = async (rule: SettleRefusal, request: SettleRequestV2) => {
			const name = "s2-refused"
			const text = await canonicalText({ name, method: "cosignSettle", expect: "refused", rule, request })
			return fileProblems(name, text, [{ name, method: "cosignSettle", expect: "refused", rule }])
		}
		const elsewhere = { ...good, anchor: { ...good.anchor, siblingPath: bump(good.anchor.siblingPath) } }
		expect(await problems("S2_ANCHOR", elsewhere)).toEqual([])
		expect(await problems("S2_S1_MISSING", elsewhere)).toEqual(["s2-refused: anchor is not in archiveRoot"])
		const outside = {
			...good,
			tx: {
				...good.tx,
				archiveMembershipWitness: new MembershipWitness(ARCHIVE_HEIGHT, 3n, bump(good.tx.archiveMembershipWitness.siblingPath)),
			},
		}
		expect(await problems("S2_TX_NOT_IN_ARCHIVE", outside)).toEqual([])
		expect(await problems("S2_TX_NOT_IN_ARCHIVE", { ...outside, indexInTx: 2 })).toEqual(["s2-refused: tx has no message at indexInTx"])
	})

	it("refuses a file that is not its recording's canonical form, names another recording, or breaks its spec", async () => {
		const recording = { name: SPEC.name, method: "cosignSettle", expect: "accepted", request: await settleRequest() }
		const text = await canonicalText(recording)
		const extra = text.replace('"expect": "accepted",', '"expect": "accepted",\n  "note": "rides along",')
		expect(extra).not.toBe(text)
		expect(await fileProblems(SPEC.name, extra, [SPEC])).toEqual([`${SPEC.name} is not the canonical form of its recording`])
		expect(await fileProblems("s2-ragequit", text, [SPEC])).toEqual(["s2-ragequit names another recording"])
		const refused = await canonicalText({ ...JSON.parse(text), expect: "refused", rule: "S2_S1_MISSING" })
		const breaks = [`${SPEC.name} does not match its spec's method or verdict`]
		expect(await fileProblems(SPEC.name, refused, [SPEC])).toEqual(breaks)
		expect(await fileProblems(SPEC.name, refused, [{ ...SPEC, expect: "refused", rule: "S2_NULLIFIERS" }])).toEqual(breaks)
		expect(await fileProblems(SPEC.name, text, [{ ...SPEC, method: "signValidity" }])).toEqual(breaks)
		expect(await fileProblems(SPEC.name, "{}", [SPEC])).toEqual([`${SPEC.name} does not parse as a recording`])
	})

	it("refuses a list with an unknown name, a recorded name still pending, or a recording neither recorded nor pending", () => {
		const specs = RECORDINGS.slice(0, 2)
		const [a, b] = specs.map((s) => s.name) as [string, string]
		expect(listProblems([a], [b], specs)).toEqual([])
		expect(listProblems([a, "s9-extra"], [b], specs)).toEqual(["s9-extra is not a known recording"])
		expect(listProblems([a, b], [b], specs)).toEqual([`${b} is recorded but still pending`])
		expect(listProblems([a], [], specs)).toEqual([`${b} is missing and not pending`])
		expect(listProblems([a], [b, "s9-extra"], specs)).toEqual(["s9-extra is pending but not a known recording"])
		expect(listProblems([a], [b, b], specs)).toEqual([`${b} is pending twice`])
		expect(listProblems([a], [b], [...specs, specs[0]!])).toEqual([`${a} is listed twice`])
	})

	it("counts spend keys that are no fixture account's", () => {
		expect(foreignKeys(fixtureNhkMs())).toBe(0)
		expect(foreignKeys([...fixtureNhkMs().slice(0, 2), GrumpkinScalar.random()])).toBe(1)
	})

	it("bounds label paths at pp_hash's depth", () => {
		expect(LABEL_PATH_MAX_SIBLINGS).toBe(MAX_DEPTH)
	})
})
