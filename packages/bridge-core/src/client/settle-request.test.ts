import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { BlockNumber, TreeLeafIndex } from "@aztec-labs/foundation/branded-types"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { computeRootFromSiblingPath, MembershipWitness, SiblingPath } from "@aztec-labs/foundation/trees"
import type { BlockHash } from "@aztec-labs/stdlib/block"
import { computeMerkleHash } from "@aztec-labs/stdlib/hash"
import { PrivateLog } from "@aztec-labs/stdlib/logs"
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees"
import {
	BlockHeader,
	computeTxEffectMembershipWitness,
	GlobalVariables,
	PartialStateReference,
	StateReference,
	TxEffect,
	type TxHash,
	TxStatus,
} from "@aztec-labs/stdlib/tx"
import { type LinkCore, linkHashV1, type ValidityV1, validityDigestV1, validityLogsV1, validitySiloedTagV1 } from "@pp/bridge-spec/aztec"
import { publicInput } from "@pp/tee-policy/constrained"
import { registrationLeaf, sparseTree } from "@pp/tee-policy/fixtures/synthetic"
import { verifyBlockHeaderInArchive } from "@pp/tee-policy/membership"
import type { SettleRequestV2 } from "@pp/tee-policy/policy-signer"
import { SettleRequestV2Schema } from "@pp/tee-policy/requests"
import { verifyAndDecodeArchivedTxEffects } from "@pp/tee-policy/verify-and-decode-tx-effects"
import {
	type Address,
	decodeFunctionData,
	encodeAbiParameters,
	encodeFunctionResult,
	type Hex,
	keccak256,
	parseAbi,
	stringToHex,
	toFunctionSelector,
	toHex,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { DEPLOYMENT } from "../test/client-fakes"
import type { ClientDeployment } from "./deployment"
import { exitMessageHash } from "./exits-chain"
import { type SettleRequestFailure, s1In, settlePublicParts, settleRequestFor } from "./settle-request"
import type { ExitTicket } from "./types"

const TOKEN: Hex = toHex(0x70c3n, { size: 32 })
const TEE: Address = "0x7e00000000000000000000000000000000000007"
const ROLLUP: Address = "0x00000000000000000000000000000000000000a1"
const RECIPIENT: Hex = toHex(0x7ee2n, { size: 32 })
const AT = { number: 50n, hash: toHex(0x50n, { size: 32 }) }
const SIGNER = privateKeyToAccount(keccak256(stringToHex("pp settle-request test signer")))
const SIGNER_KEY = Buffer.from(SIGNER.publicKey.slice(4), "hex")
const deployment: ClientDeployment = { ...DEPLOYMENT, token: TOKEN, outbox: "0x00000000000000000000000000000000000000b0" }
const CORE: LinkCore = {
	chainId: BigInt(deployment.chainId),
	rollupVersion: deployment.rollupVersion,
	teeRegistry: TEE,
	teeL2Recipient: RECIPIENT,
	hub: deployment.hub as Hex,
	token: TOKEN,
	portal: deployment.portal,
}
const READS = [
	...PROCESSOR_PORTAL_ABI,
	...parseAbi([
		"function getProvenCheckpointNumber() view returns (uint256)",
		"function archiveAt(uint256) view returns (bytes32)",
		"function L2_RECIPIENT() view returns (bytes32)",
		"function $registrationMessages(address) view returns (bytes32 key, uint256 index)",
	]),
]
const ZERO_WORD = toHex(0n, { size: 32 })

const headerAt = (block: number, fields: Parameters<typeof BlockHeader.empty>[0] = {}) =>
	BlockHeader.empty({ globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(block) }), ...fields })

/** `fields` as a private log in a transaction's effect. */
const log = (fields: readonly bigint[]) =>
	PrivateLog.fromBlobFields(
		fields.length,
		fields.map((f) => new Fr(f)),
	)

/** S1's logs as the token's effect shows them, its tag siloed. */
async function s1Logs(v: ValidityV1, token = TOKEN) {
	const tag = await validitySiloedTagV1(token)
	return (await validityLogsV1(v)).map((l) => log([tag, ...l.slice(1)]))
}

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

/** The other signature of the same key over the same digest: `s → n − s`, `v` flipped. */
const malleated = (h: Hex): Hex =>
	`0x${h.slice(2, 66)}${toHex(SECP256K1_N - BigInt(`0x${h.slice(66, 130)}`), { size: 32 }).slice(2)}${h.slice(130) === "1b" ? "1c" : "1b"}`

/** `path` with its first sibling changed, so it folds to another root. */
const off = (path: readonly Fr[]): Fr[] => [path[0]!.add(Fr.ONE), ...path.slice(1)]

type Change = {
	logs?: (s1: PrivateLog[]) => PrivateLog[]
	registered?: boolean
	inArchive?: (block: number) => boolean
	message?: Fr
	regIndex?: bigint
	/** The registration is on L1 but not in the archive's L1→L2 tree yet. */
	pending?: boolean
	/** One witness the node gives is off by a sibling, or the block it names for the archive is not its tip. */
	bad?: "effect" | "archive" | "leaf" | "tip"
	/** The receipt comes without its effect. */
	unmined?: boolean
	/** The receipt's effect carries another message than the one T's leaf commits to. */
	forged?: boolean
	/** The node answers T's block hash with another block's header. */
	swapped?: boolean
	/** The node has no block for S1's anchor. */
	anchorUnknown?: boolean
	/** S1's unsigned `signer` field. */
	signerField?: Address
	/** S1's signature, from the signer's own. */
	signature?: (signed: Hex) => Hex
}

/**
 * One chain where every part folds to its root: a public exit's T is the second of three txs in block 3 and carries
 * an S1 anchored at block 2; the signer's registration is leaf 5 of block 4's L1→L2 tree; blocks 2–4 are the archive
 * of checkpoint 7, the proven one at `AT`, and block 4 is its tip.
 */
async function world(change: Change = {}) {
	const base = {
		kind: "public",
		token: TOKEN,
		payee: "0x00000000000000000000000000000000000000Ee",
		amount: 25n,
		messageIndexInTx: 1,
	} as const
	const [before, after, drawn] = await Promise.all([0, 1, 2].map(() => TxEffect.random({ maxEffects: 2, numPublicCallsPerTx: 0 })))
	const ticket: ExitTicket = { ...base, l2TxHash: drawn!.txHash.toString() as Hex }
	const anchor = headerAt(2)
	const nullifiers = [Fr.random(), Fr.random()]
	const body = {
		linkHash: linkHashV1(CORE),
		anchorBlockHash: (await anchor.hash()).toString() as Hex,
		requiredNullifiers: nullifiers.map((n) => n.toString() as Hex),
		siloedNoteHashes: [],
		exitMessageHashes: [exitMessageHash(deployment, ticket).toString() as Hex],
	}
	const signature = (change.signature ?? ((h) => h))(await SIGNER.sign({ hash: validityDigestV1(body) }))
	const s1: ValidityV1 = { ...body, signer: change.signerField ?? SIGNER.address, registrationLeafIndex: 5n, signature }
	const message = change.message ?? exitMessageHash(deployment, ticket)
	const unrelated = log([BigInt(await validitySiloedTagV1(toHex(0x0de1n, { size: 32 }))), 1n, 2n])
	const logs = [unrelated, ...(change.logs ?? ((s) => s))(await s1Logs(s1))]
	const carrying = (messages: Fr[]) =>
		new TxEffect(drawn!.revertCode, drawn!.txHash, drawn!.transactionFee, drawn!.noteHashes, nullifiers, messages, [], logs, [], [])
	const t = carrying([Fr.random(), message])
	const effects = await computeTxEffectMembershipWitness([before!, t, after!], 1)
	const tBlock = headerAt(3, { txEffectsTreeRoot: effects.root })
	const key = await registrationLeaf(CORE, SIGNER_KEY, 5n)
	const messages = await sparseTree(L1_TO_L2_MSG_TREE_HEIGHT, new Map([[5n, key]]))
	const hashes = new Map<bigint, Fr>()
	for (const h of [anchor, tBlock]) hashes.set(BigInt(h.getBlockNumber()), new Fr((await h.hash()).toBuffer()))
	const prior = await sparseTree(ARCHIVE_HEIGHT, hashes)
	const last = headerAt(4, {
		lastArchive: new AppendOnlyTreeSnapshot(prior.root, TreeLeafIndex(4)),
		state: new StateReference(new AppendOnlyTreeSnapshot(messages.root, TreeLeafIndex(6)), PartialStateReference.empty()),
	})
	const headers = [anchor, tBlock, last]
	hashes.set(4n, new Fr((await last.hash()).toBuffer()))
	const archive = await sparseTree(ARCHIVE_HEIGHT, hashes)
	const byHash = async (hash: BlockHash) => {
		for (const h of headers) if ((await h.hash()).equals(hash)) return h
		return undefined
	}
	const blockByHash = async (hash: BlockHash) => {
		if (change.swapped && hash.equals(await tBlock.hash())) return { header: anchor }
		if (change.anchorUnknown && hash.equals(await anchor.hash())) return undefined
		const header = await byHash(hash)
		return header && { header }
	}
	const node = {
		getTxReceipt: async (h: TxHash) => ({
			status: TxStatus.PROPOSED,
			txHash: h,
			blockHash: await tBlock.hash(),
			blockNumber: BlockNumber(3),
			...(change.unmined ? {} : { txEffect: change.forged ? carrying([Fr.random(), Fr.random()]) : t }),
		}),
		getBlockData: async (q: { hash?: BlockHash; archive?: Fr }) => {
			if (!q.archive) return blockByHash(q.hash!)
			return q.archive.equals(archive.root) ? { header: change.bad === "tip" ? tBlock : last } : undefined
		},
		getTxEffectMembershipWitness: async (h: TxHash) => {
			if (!h.equals(t.txHash)) throw new Error("asked for another transaction's witness")
			const path = change.bad === "effect" ? off(effects.siblingPath.toFields()) : effects.siblingPath.toFields()
			return {
				...effects,
				blockNumber: BlockNumber(3),
				siblingPath: new SiblingPath(
					path.length,
					path.map((f) => f.toBuffer()),
				),
			}
		},
		getBlockHashMembershipWitnessAtArchive: async (q: { archive: Fr }, hash: BlockHash) => {
			const n = (await byHash(hash))?.getBlockNumber()
			if (n === undefined || !q.archive.equals(archive.root) || !(change.inArchive ?? (() => true))(n)) return undefined
			const path = archive.path(BigInt(n))
			return new MembershipWitness(ARCHIVE_HEIGHT, BigInt(n), (change.bad === "archive" && n === 3 ? off(path) : path) as never)
		},
		getL1ToL2MessageMembershipWitness: async (q: { hash: BlockHash }, leaf: Fr) => {
			if (!q.hash?.equals(await last.hash())) throw new Error("the L1→L2 witness must be asked at the tip's hash")
			if (change.pending || !leaf.equals(key)) return undefined
			const path = change.bad === "leaf" ? off(messages.path(5n)) : messages.path(5n)
			return [
				change.regIndex ?? 5n,
				new SiblingPath(
					L1_TO_L2_MSG_TREE_HEIGHT,
					path.map((f) => f.toBuffer()),
				),
			] as const
		},
	}
	// Keyed by the call's arguments too, so a read with the wrong ones finds nothing.
	const results: Record<string, unknown> = {
		[`${deployment.portal}.TEE_REGISTRY()`]: TEE,
		[`${deployment.portal}.ROLLUP()`]: ROLLUP,
		[`${ROLLUP}.getProvenCheckpointNumber()`]: 7n,
		[`${ROLLUP}.archiveAt(7)`]: archive.root.toString(),
		[`${TEE}.L2_RECIPIENT()`]: RECIPIENT,
		[`${TEE}.$registrationMessages(${SIGNER.address})`]: change.registered === false ? [ZERO_WORD, 0n] : [key.toString(), 5n],
	}
	const reader = {
		request: async ({ params }: { params: readonly unknown[] }) => {
			const [{ to, data }, at] = params as [{ to: Address; data: Hex }, { blockHash: Hex }]
			if (at.blockHash !== AT.hash) throw new Error("read at another block")
			const { functionName, args = [] } = decodeFunctionData({ abi: READS, data })
			const call = `${to}.${functionName}(${args.map(String).join(",")})`.toLowerCase()
			const found = Object.entries(results).find(([k]) => k.toLowerCase() === call)
			// A registry holds nothing for a key it never registered.
			const result = found ? found[1] : functionName === "$registrationMessages" ? [ZERO_WORD, 0n] : undefined
			if (result === undefined) throw new Error(`unexpected ${call}`)
			return encodeFunctionResult({ abi: READS, functionName, result } as never)
		},
	}
	const c = { deployment, node: node as never, reader: reader as never }
	return { c, ticket, s1, archiveRoot: archive.root, key }
}

const refusal = (code: SettleRequestFailure) => ({ name: "SettleRequestError", code })

/** Every witness `req` carries, folded to the roots it names with the policy's own checks. */
async function folds(req: SettleRequestV2, key: Fr) {
	const root = publicInput(Fr.fromHexString(req.archiveRoot), "the request's archive")
	const { txEffect } = await verifyAndDecodeArchivedTxEffects(req.tx, root)
	for (const w of [req.anchor, req.reg.archive])
		await verifyBlockHeaderInArchive(
			w.header,
			new MembershipWitness(ARCHIVE_HEIGHT, BigInt(w.header.getBlockNumber()), w.siblingPath),
			root,
		)
	const hash = async (l: Buffer, r: Buffer) => (await computeMerkleHash(Fr.fromBuffer(l), Fr.fromBuffer(r))).toBuffer()
	const leafRoot = await computeRootFromSiblingPath(
		key.toBuffer(),
		req.reg.leaf.siblingPath.map((f) => f.toBuffer()),
		Number(req.reg.leaf.leafIndex),
		hash,
	)
	expect(Fr.fromBuffer(leafRoot)).toEqual(req.reg.archive.header.state.l1ToL2MessageTree.root)
	return txEffect
}

describe("settle request", () => {
	it("builds a request whose every part folds to the proven archive it names, also once the policy's schema parses it back", async () => {
		const { c, ticket, archiveRoot, key } = await world()
		const req = await settleRequestFor(c, ticket, AT)
		expect(req).toMatchObject({ core: CORE, checkpointNumber: 7n, archiveRoot: archiveRoot.toString(), indexInTx: 1 })
		expect(req.anchor.header.getBlockNumber()).toBe(2)
		expect(req.reg.archive.header.getBlockNumber()).toBe(4)
		expect((await folds(req, key)).l2ToL1Msgs[1]).toEqual(exitMessageHash(deployment, ticket))
		const parsed = await SettleRequestV2Schema.parseAsync(JSON.parse(jsonStringify(req)))
		expect((await folds(parsed, key)).l2ToL1Msgs[1]).toEqual(exitMessageHash(deployment, ticket))
	})

	it("builds the registration of the key that signed S1, whatever S1's unsigned signer field names", async () => {
		const { c, ticket, key } = await world({ signerField: "0x00000000000000000000000000000000000005e1" })
		expect((await settleRequestFor(c, ticket, AT)).reg.leaf.leafIndex).toBe(5n)
		// The shared leaf builder encodes the content as `abi.encodeWithSignature` does.
		const args = encodeAbiParameters(
			[{ type: "bytes32" }, { type: "bytes32" }],
			[`0x${SIGNER.publicKey.slice(4, 68)}`, `0x${SIGNER.publicKey.slice(68)}`],
		)
		const content = sha256ToField([
			Buffer.from(`${toFunctionSelector("register_signer(bytes32,bytes32)").slice(2)}${args.slice(2)}`, "hex"),
		])
		expect(content).toEqual(
			sha256ToField([
				Buffer.concat([Buffer.from(toFunctionSelector("register_signer(bytes32,bytes32)").slice(2), "hex"), SIGNER_KEY]),
			]),
		)
		expect(key).toEqual(await registrationLeaf(CORE, SIGNER_KEY, 5n))
	})

	it("finds the one S1 under the token's tag among other logs, and names a missing, a second and a malformed one", async () => {
		const { s1 } = await world()
		const one = await s1Logs(s1)
		const other = log([1n, 2n, 3n])
		// The payload carries the signer as a field, so it decodes without its checksum case.
		expect(await s1In({ privateLogs: [other, ...one, other] }, TOKEN)).toEqual({ ...s1, signer: s1.signer.toLowerCase() })
		const cases: [PrivateLog[], SettleRequestFailure][] = [
			[[other, ...(await s1Logs(s1, toHex(0x0de1n, { size: 32 })))], "S1_MISSING"],
			[[...one, ...one], "S1_MANY"],
			[[...one, one[0]!], "S1_MALFORMED"],
			[one.slice(1), "S1_MALFORMED"],
		]
		for (const [privateLogs, code] of cases) await expect(s1In({ privateLogs }, TOKEN)).rejects.toMatchObject(refusal(code))
	})

	it("refuses with the code of the part that cannot be built, or that the node's witnesses do not prove", async () => {
		const cases: [Change, SettleRequestFailure][] = [
			[{ unmined: true }, "TX_NOT_FOUND"],
			[{ message: Fr.random() }, "MESSAGE_MISMATCH"],
			[{ swapped: true }, "NODE_INCONSISTENT"],
			[{ inArchive: (n) => n !== 3 }, "NOT_IN_ARCHIVE"],
			[{ bad: "archive" }, "NODE_INCONSISTENT"],
			[{ bad: "effect" }, "NODE_INCONSISTENT"],
			[{ forged: true }, "NODE_INCONSISTENT"],
			[{ signature: () => `0x${"00".repeat(64)}1b` }, "S1_INVALID"],
			// The malleated twin (s → n − s, v flipped) and the 0/1 parity form recover the same key, but the portal
			// refuses both.
			[{ signature: malleated }, "S1_INVALID"],
			[{ signature: (h) => `${h.slice(0, 130)}0${Number.parseInt(h.slice(130), 16) - 27}` as Hex }, "S1_INVALID"],
			[{ anchorUnknown: true }, "ANCHOR_NOT_IN_ARCHIVE"],
			[{ inArchive: (n) => n !== 2 }, "ANCHOR_NOT_IN_ARCHIVE"],
			[{ registered: false }, "SIGNER_UNREGISTERED"],
			[{ bad: "tip" }, "NODE_INCONSISTENT"],
			[{ pending: true }, "REGISTRATION_NOT_IN_ARCHIVE"],
			[{ regIndex: 6n }, "NODE_INCONSISTENT"],
			[{ bad: "leaf" }, "NODE_INCONSISTENT"],
		]
		for (const [change, code] of cases) {
			const { c, ticket } = await world(change)
			await expect(settleRequestFor(c, ticket, AT), `${Object.keys(change)} → ${code}`).rejects.toMatchObject(refusal(code))
		}
	})

	it("builds the public parts of a transaction that carries no S1, and refuses the request for its missing S1", async () => {
		const { c, ticket, archiveRoot } = await world({ logs: () => [] })
		const parts = await settlePublicParts(c, ticket, AT)
		expect(parts).toMatchObject({ core: CORE, checkpointNumber: 7n, indexInTx: 1 })
		await verifyAndDecodeArchivedTxEffects(parts.tx, publicInput(archiveRoot, "the request's archive"))
		await expect(settleRequestFor(c, ticket, AT)).rejects.toMatchObject(refusal("S1_MISSING"))
	})
})
