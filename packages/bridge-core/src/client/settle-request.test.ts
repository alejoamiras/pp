import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { BlockNumber, TreeLeafIndex } from "@aztec-labs/foundation/branded-types"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { computeRootFromSiblingPath, MembershipWitness, SiblingPath } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { BlockHash } from "@aztec-labs/stdlib/block"
import { computeMerkleHash } from "@aztec-labs/stdlib/hash"
import { PrivateLog } from "@aztec-labs/stdlib/logs"
import { L1Actor, L1ToL2Message, L2Actor } from "@aztec-labs/stdlib/messaging"
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees"
import {
	BlockHeader,
	computeTxEffectMembershipWitness,
	GlobalVariables,
	PartialStateReference,
	StateReference,
	TxEffect,
	TxStatus,
} from "@aztec-labs/stdlib/tx"
import {
	type LinkCore,
	linkHashV1,
	registerSecretHash,
	type ValidityV1,
	validityDigestV1,
	validityLogsV1,
	validitySiloedTagV1,
} from "@pp/bridge-spec/aztec"
import { publicInput } from "@pp/tee-policy/constrained"
import { verifyBlockHeaderInArchive } from "@pp/tee-policy/membership"
import { SettleRequestV2Schema } from "@pp/tee-policy/requests"
import { verifyAndDecodeArchivedTxEffects } from "@pp/tee-policy/verify-and-decode-tx-effects"
import {
	type Address,
	decodeFunctionData,
	encodeAbiParameters,
	encodeFunctionResult,
	type Hex,
	isAddressEqual,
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

/** A Merkle tree holding `leaves` at their indices; every other node reads as zero, which folds consistently. */
async function sparseTree(height: number, leaves: Map<bigint, Fr>) {
	const levels = [leaves]
	for (let k = 0; k < height; k++) {
		const up = new Map<bigint, Fr>()
		for (const i of levels[k]!.keys()) {
			const left = i & ~1n
			const node = (j: bigint) => levels[k]!.get(j) ?? Fr.ZERO
			if (!up.has(left >> 1n)) up.set(left >> 1n, await computeMerkleHash(node(left), node(left + 1n)))
		}
		levels.push(up)
	}
	const path = (i: bigint) => levels.slice(0, height).map((level, k) => level.get((i >> BigInt(k)) ^ 1n) ?? Fr.ZERO)
	return { root: levels[height]!.get(0n)!, path }
}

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

/** The `register_signer` message the registry sends for `SIGNER`, as the L1→L2 tree holds it at `index`. */
async function registrationLeaf(index: bigint): Promise<Fr> {
	const key = SIGNER.publicKey
	const selector = toFunctionSelector("register_signer(bytes32,bytes32)")
	const args = encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [`0x${key.slice(4, 68)}`, `0x${key.slice(68)}`])
	const content = sha256ToField([Buffer.from(`${selector}${args.slice(2)}`.slice(2), "hex")])
	const recipient = new L2Actor(AztecAddress.fromStringUnsafe(RECIPIENT), Number(CORE.rollupVersion))
	const message = new L1ToL2Message(
		new L1Actor(EthAddress.fromString(TEE), deployment.chainId),
		recipient,
		content,
		await registerSecretHash(),
		new Fr(index),
	)
	return message.hash()
}

type Change = {
	logs?: (s1: PrivateLog[]) => PrivateLog[]
	registered?: boolean
	inArchive?: (block: number) => boolean
	message?: Fr
	regIndex?: bigint
	/** The registration is on L1 but not in the archive's L1→L2 tree yet. */
	pending?: boolean
}

/**
 * One chain where every part folds to its root: a public exit's T is the second of three txs in block 3 and carries
 * an S1 anchored at block 2; the signer's registration is leaf 5 of block 4's L1→L2 tree; blocks 2–4 are the archive
 * of checkpoint 7, the proven one at `AT`.
 */
async function world(change: Change = {}) {
	const ticket: ExitTicket = {
		kind: "public",
		token: TOKEN,
		payee: "0x00000000000000000000000000000000000000Ee",
		amount: 25n,
		l2TxHash: "0x",
		messageIndexInTx: 1,
	}
	const [before, after, drawn] = await Promise.all([0, 1, 2].map(() => TxEffect.random({ maxEffects: 2, numPublicCallsPerTx: 0 })))
	const anchor = headerAt(2)
	const nullifiers = [Fr.random(), Fr.random()]
	const body = {
		linkHash: linkHashV1(CORE),
		anchorBlockHash: (await anchor.hash()).toString() as Hex,
		requiredNullifiers: nullifiers.map((n) => n.toString() as Hex),
		siloedNoteHashes: [],
		exitMessageHashes: [exitMessageHash(deployment, ticket).toString() as Hex],
	}
	const s1: ValidityV1 = {
		...body,
		signer: SIGNER.address,
		registrationLeafIndex: 5n,
		signature: await SIGNER.sign({ hash: validityDigestV1(body) }),
	}
	const message = change.message ?? exitMessageHash(deployment, ticket)
	const unrelated = log([BigInt(await validitySiloedTagV1(toHex(0x0de1n, { size: 32 }))), 1n, 2n])
	const logs = [unrelated, ...(change.logs ?? ((s) => s))(await s1Logs(s1))]
	const t = new TxEffect(
		drawn!.revertCode,
		drawn!.txHash,
		drawn!.transactionFee,
		drawn!.noteHashes,
		nullifiers,
		[Fr.random(), message],
		[],
		logs,
		[],
		[],
	)
	const effects = await computeTxEffectMembershipWitness([before!, t, after!], 1)
	const tBlock = headerAt(3, { txEffectsTreeRoot: effects.root })
	const messages = await sparseTree(L1_TO_L2_MSG_TREE_HEIGHT, new Map([[5n, await registrationLeaf(5n)]]))
	const tree = new AppendOnlyTreeSnapshot(messages.root, TreeLeafIndex(6))
	const last = headerAt(4, { state: new StateReference(tree, PartialStateReference.empty()) })
	const headers = [anchor, tBlock, last]
	const leaves = new Map<bigint, Fr>()
	for (const h of headers) leaves.set(BigInt(h.getBlockNumber()), new Fr((await h.hash()).toBuffer()))
	const archive = await sparseTree(ARCHIVE_HEIGHT, leaves)
	const byHash = async (hash: BlockHash) => {
		for (const h of headers) if ((await h.hash()).equals(hash)) return h
		return undefined
	}
	const node = {
		getTxReceipt: async (h: { toString(): string }) => ({
			status: TxStatus.PROPOSED,
			txHash: h,
			blockHash: await tBlock.hash(),
			blockNumber: BlockNumber(3),
			txEffect: t,
		}),
		getBlockData: async (q: { hash?: BlockHash; archive?: Fr }) => {
			const header = q.hash ? await byHash(q.hash) : q.archive?.equals(archive.root) ? last : undefined
			return header && { header }
		},
		getTxEffectMembershipWitness: async () => ({ ...effects, blockNumber: BlockNumber(3) }),
		getBlockHashMembershipWitnessAtArchive: async (q: { archive: Fr }, hash: BlockHash) => {
			const h = await byHash(hash)
			const n = h?.getBlockNumber()
			if (!h || !q.archive.equals(archive.root) || !(change.inArchive ?? (() => true))(n!)) return undefined
			return new MembershipWitness(ARCHIVE_HEIGHT, BigInt(n!), archive.path(BigInt(n!)) as never)
		},
		getL1ToL2MessageMembershipWitness: async (block: number, leaf: Fr) =>
			!change.pending && block === 4 && leaf.equals(await registrationLeaf(5n))
				? ([
						change.regIndex ?? 5n,
						new SiblingPath(
							L1_TO_L2_MSG_TREE_HEIGHT,
							messages.path(5n).map((f) => f.toBuffer()),
						),
					] as const)
				: undefined,
	}
	const results: Record<string, unknown> = {
		[`${deployment.portal}.TEE_REGISTRY`]: TEE,
		[`${deployment.portal}.ROLLUP`]: ROLLUP,
		[`${ROLLUP}.getProvenCheckpointNumber`]: 7n,
		[`${ROLLUP}.archiveAt`]: archive.root.toString(),
		[`${TEE}.L2_RECIPIENT`]: RECIPIENT,
		[`${TEE}.$registrationMessages`]:
			change.registered === false ? [toHex(0n, { size: 32 }), 0n] : [(await registrationLeaf(5n)).toString(), 5n],
	}
	const reader = {
		request: async ({ params }: { params: readonly unknown[] }) => {
			const [{ to, data }, at] = params as [{ to: Address; data: Hex }, { blockHash: Hex }]
			if (at.blockHash !== AT.hash) throw new Error("read at another block")
			const { functionName } = decodeFunctionData({ abi: READS, data })
			const key = Object.keys(results).find((k) => isAddressEqual(k.split(".")[0] as Address, to) && k.endsWith(`.${functionName}`))
			if (!key) throw new Error(`unexpected ${functionName}`)
			return encodeFunctionResult({ abi: READS, functionName, result: results[key] } as never)
		},
	}
	const c = { deployment, node: node as never, reader: reader as never }
	return {
		c,
		ticket: { ...ticket, l2TxHash: t.txHash.toString() as Hex },
		s1,
		archiveRoot: archive.root,
		key: await registrationLeaf(5n),
	}
}

const refusal = (code: SettleRequestFailure) => ({ name: "SettleRequestError", code })

describe("settle request", () => {
	it("builds a request whose every part folds to the proven archive it names, and that the policy's schema parses back", async () => {
		const { c, ticket, archiveRoot, key } = await world()
		const req = await settleRequestFor(c, ticket, AT)
		expect(req).toMatchObject({ core: CORE, checkpointNumber: 7n, archiveRoot: archiveRoot.toString(), indexInTx: 1 })
		const root = publicInput(archiveRoot, "the request's archive")
		const { txEffect } = await verifyAndDecodeArchivedTxEffects(req.tx, root)
		expect(txEffect.l2ToL1Msgs[1]).toEqual(exitMessageHash(deployment, ticket))
		for (const w of [req.anchor, req.reg.archive])
			await verifyBlockHeaderInArchive(
				w.header,
				new MembershipWitness(ARCHIVE_HEIGHT, BigInt(w.header.getBlockNumber()), w.siblingPath),
				root,
			)
		expect(req.anchor.header.getBlockNumber()).toBe(2)
		const leafRoot = await computeRootFromSiblingPath(
			key.toBuffer(),
			req.reg.leaf.siblingPath.map((f) => f.toBuffer()),
			Number(req.reg.leaf.leafIndex),
			async (l, r) => (await computeMerkleHash(Fr.fromBuffer(l), Fr.fromBuffer(r))).toBuffer(),
		)
		expect(Fr.fromBuffer(leafRoot)).toEqual(req.reg.archive.header.state.l1ToL2MessageTree.root)
		const parsed = await SettleRequestV2Schema.parseAsync(JSON.parse(jsonStringify(req)))
		expect(jsonStringify(parsed)).toBe(jsonStringify(await SettleRequestV2Schema.parseAsync(JSON.parse(jsonStringify(parsed)))))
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

	it("refuses with the code of the part that cannot be built", async () => {
		const cases: [Change, SettleRequestFailure][] = [
			[{ message: Fr.random() }, "MESSAGE_MISMATCH"],
			[{ inArchive: (n) => n !== 3 }, "NOT_IN_ARCHIVE"],
			[{ inArchive: (n) => n !== 2 }, "ANCHOR_NOT_IN_ARCHIVE"],
			[{ registered: false }, "SIGNER_UNREGISTERED"],
			[{ pending: true }, "REGISTRATION_NOT_IN_ARCHIVE"],
			[{ regIndex: 6n }, "NODE_INCONSISTENT"],
		]
		for (const [change, code] of cases) {
			const { c, ticket } = await world(change)
			await expect(settleRequestFor(c, ticket, AT)).rejects.toMatchObject(refusal(code))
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
