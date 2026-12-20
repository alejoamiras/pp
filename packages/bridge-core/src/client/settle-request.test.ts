import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { flipSignature } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness, SiblingPath } from "@aztec-labs/foundation/trees"
import type { BlockHash } from "@aztec-labs/stdlib/block"
import { TxEffect, type TxHash, TxStatus } from "@aztec-labs/stdlib/tx"
import type { LinkCore } from "@pp/bridge-spec/aztec"
import { publicInput } from "@pp/tee-policy/constrained"
import { EXIT, REGISTERED_SIGNER, type SettleWorld, seededSigner, settleWorld, type WorldChange } from "@pp/tee-policy/fixtures/synthetic"
import { SettleRequestV2Schema } from "@pp/tee-policy/requests"
import { checkSettle } from "@pp/tee-policy/settle"
import { verifyAndDecodeArchivedTxEffects } from "@pp/tee-policy/verify-and-decode-tx-effects"
import { type Address, decodeFunctionData, encodeFunctionResult, type Hex, parseAbi, toHex } from "viem"
import { describe, expect, it } from "vitest"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { DEPLOYMENT } from "../test/client-fakes"
import type { ClientDeployment } from "./deployment"
import { exitMessageHash } from "./exits-chain"
import { type SettleRequestFailure, settlePublicParts, settleRequestFor } from "./settle-request"
import type { ExitTicket } from "./types"

const TOKEN: Hex = toHex(0x70c3n, { size: 32 })
const TEE: Address = "0x7e00000000000000000000000000000000000007"
const ROLLUP: Address = "0x00000000000000000000000000000000000000a1"
const RECIPIENT: Hex = toHex(0x7ee2n, { size: 32 })
const AT = { number: 50n, hash: toHex(0x50n, { size: 32 }) }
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

/** `path` with its first sibling changed, so it folds to another root. */
const off = (path: readonly Fr[]): Fr[] => [path[0]!.add(Fr.ONE), ...path.slice(1)]

/** How the node and the L1 reader answer about the one chain; the chain itself changes through `WorldChange`. */
type NodeChange = {
	registered?: boolean
	inArchive?: (block: number) => boolean
	regIndex?: bigint
	/** The registration is on L1 but not in the archive's L1→L2 tree yet. */
	pending?: boolean
	/** One witness the node gives is off by a sibling, or the block it names for the archive is not its tip. */
	bad?: "effect" | "archive" | "leaf" | "tip"
	/** The receipt comes without its effect. */
	unmined?: boolean
	/** The receipt's effect carries other messages than the ones T's leaf commits to. */
	forged?: boolean
	/** The node answers T's block hash with another block's header. */
	swapped?: boolean
	/** The node has no block for S1's anchor. */
	anchorUnknown?: boolean
}
type Change = NodeChange & { chain?: WorldChange }

/** A node that answers from `w` as an Aztec node does, bent by `change`. */
function nodeOf(w: SettleWorld, change: NodeChange) {
	const byHash = async (hash: BlockHash) => {
		for (const h of [w.anchor, w.tBlock, w.tip]) if ((await h.hash()).equals(hash)) return h
		return undefined
	}
	const blockByHash = async (hash: BlockHash) => {
		if (change.swapped && hash.equals(await w.tBlock.hash())) return { header: w.anchor }
		if (change.anchorUnknown && hash.equals(await w.anchor.hash())) return undefined
		const header = await byHash(hash)
		return header && { header }
	}
	const t = w.t
	const forged = new TxEffect(
		t.revertCode,
		t.txHash,
		t.transactionFee,
		t.noteHashes,
		t.nullifiers,
		[Fr.random(), Fr.random()],
		[],
		t.privateLogs,
		[],
		[],
	)
	const path = (fields: readonly Fr[], height: number) =>
		new SiblingPath(
			height,
			fields.map((f) => f.toBuffer()),
		)
	return {
		getTxReceipt: async (h: TxHash) => ({
			status: TxStatus.PROPOSED,
			txHash: h,
			blockHash: await w.tBlock.hash(),
			blockNumber: BlockNumber(3),
			...(change.unmined ? {} : { txEffect: change.forged ? forged : t }),
		}),
		getBlockData: async (q: { hash?: BlockHash; archive?: Fr }) => {
			if (!q.archive) return blockByHash(q.hash!)
			return q.archive.equals(w.archive.root) ? { header: change.bad === "tip" ? w.tBlock : w.tip } : undefined
		},
		getTxEffectMembershipWitness: async (h: TxHash) => {
			if (!h.equals(t.txHash)) throw new Error("asked for another transaction's witness")
			const fields = w.effects.siblingPath.toFields()
			const siblingPath = path(change.bad === "effect" ? off(fields) : fields, fields.length)
			return { ...w.effects, blockNumber: BlockNumber(3), siblingPath }
		},
		getBlockHashMembershipWitnessAtArchive: async (q: { archive: Fr }, hash: BlockHash) => {
			const n = (await byHash(hash))?.getBlockNumber()
			if (n === undefined || !q.archive.equals(w.archive.root) || !(change.inArchive ?? (() => true))(n)) return undefined
			const p = w.archive.path(BigInt(n))
			return new MembershipWitness(ARCHIVE_HEIGHT, BigInt(n), (change.bad === "archive" && n === 3 ? off(p) : p) as never)
		},
		getL1ToL2MessageMembershipWitness: async (q: { hash: BlockHash }, leaf: Fr) => {
			if (!q.hash?.equals(await w.tip.hash())) throw new Error("the L1→L2 witness must be asked at the tip's hash")
			if (change.pending || !leaf.equals(w.key)) return undefined
			const p = w.l1ToL2.path(5n)
			return [change.regIndex ?? 5n, path(change.bad === "leaf" ? off(p) : p, L1_TO_L2_MSG_TREE_HEIGHT)] as const
		},
	}
}

/** An L1 reader pinned at `AT`, keyed by each call and its arguments, so a read with the wrong ones finds nothing. */
function readerOf(w: SettleWorld, change: NodeChange) {
	const signer = seededSigner(REGISTERED_SIGNER).address
	const results: Record<string, unknown> = {
		[`${deployment.portal}.TEE_REGISTRY()`]: TEE,
		[`${deployment.portal}.ROLLUP()`]: ROLLUP,
		[`${ROLLUP}.getProvenCheckpointNumber()`]: 7n,
		[`${ROLLUP}.archiveAt(7)`]: w.archive.root.toString(),
		[`${TEE}.L2_RECIPIENT()`]: RECIPIENT,
		[`${TEE}.$registrationMessages(${signer})`]: change.registered === false ? [ZERO_WORD, 0n] : [w.key.toString(), 5n],
	}
	return {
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
}

/** The shared synthetic chain over the test deployment's link, with a node and reader that answer from it. */
async function world(change: Change = {}) {
	const w = await settleWorld(CORE, change.chain)
	const ticket: ExitTicket = {
		kind: "public",
		token: TOKEN,
		...EXIT,
		messageIndexInTx: EXIT.indexInTx,
		l2TxHash: w.t.txHash.toString() as Hex,
	}
	const c = { deployment, node: nodeOf(w, change) as never, reader: readerOf(w, change) as never }
	return { w, c, ticket }
}

const refusal = (code: SettleRequestFailure) => ({ name: "SettleRequestError", code })

/** `req` as the policy parses it, written back canonically. */
const canonical = async (req: unknown) => jsonStringify(await SettleRequestV2Schema.parseAsync(JSON.parse(jsonStringify(req))))

describe("settle request", () => {
	it("builds from the node the request the chain makes, which the policy co-signs for the ticket's message", async () => {
		const { w, c, ticket } = await world()
		expect(exitMessageHash(deployment, ticket)).toEqual(w.exit)
		const req = await settleRequestFor(c, ticket, AT)
		expect(await canonical(req)).toBe(await canonical(w.request))
		expect(await checkSettle(req)).toMatchObject({ teeRegistry: TEE, messageHash: w.exit.toString() })
	})

	it("refuses with the code of the part that cannot be built, or that the node's witnesses do not prove", async () => {
		const cases: [Change, SettleRequestFailure][] = [
			[{ unmined: true }, "TX_NOT_FOUND"],
			[{ chain: { messages: () => [Fr.random(), Fr.random()] } }, "MESSAGE_MISMATCH"],
			[{ swapped: true }, "NODE_INCONSISTENT"],
			[{ inArchive: (n) => n !== 3 }, "NOT_IN_ARCHIVE"],
			[{ bad: "archive" }, "NODE_INCONSISTENT"],
			[{ bad: "effect" }, "NODE_INCONSISTENT"],
			[{ forged: true }, "NODE_INCONSISTENT"],
			[{ chain: { logs: (l) => [...l, ...l] } }, "S1_MANY"],
			[{ chain: { logs: (l) => [...l, l[0]!] } }, "S1_MALFORMED"],
			[{ chain: { signature: () => `0x${"00".repeat(64)}1b` } }, "S1_INVALID"],
			// The malleated twin (s → n − s, v flipped) verifies under the same key but breaks s ≤ n/2; the 0/1 parity form
			// breaks v's range.
			[{ chain: { signature: (h) => flipSignature(Signature.fromString(h)).toString() as Hex } }, "S1_INVALID"],
			[{ chain: { signature: (h) => `${h.slice(0, 130)}0${Number.parseInt(h.slice(130), 16) - 27}` as Hex } }, "S1_INVALID"],
			// A stranger signs and S1 publishes the registered key: the client never looks up a key S1 does not carry.
			[
				{ chain: { signer: "pp.fixture.settle.stranger.v1", signerKeyField: seededSigner(REGISTERED_SIGNER).publicKey } },
				"S1_INVALID",
			],
			// The registered key signs and S1 publishes another: the client takes no key S1 does not carry.
			[{ chain: { signerKeyField: seededSigner("pp.fixture.settle.stranger.v1").publicKey } }, "S1_INVALID"],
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
			const label = `${[...Object.keys(change), ...Object.keys(change.chain ?? {})]} → ${code}`
			await expect(settleRequestFor(c, ticket, AT), label).rejects.toMatchObject(refusal(code))
		}
	})

	it("builds the public parts of a transaction that carries no S1, and refuses the request for its missing S1", async () => {
		const { w, c, ticket } = await world({ chain: { logs: () => [] } })
		const parts = await settlePublicParts(c, ticket, AT)
		expect(parts).toMatchObject({ core: CORE, checkpointNumber: 7n, indexInTx: 1 })
		await verifyAndDecodeArchivedTxEffects(parts.tx, publicInput(w.archive.root, "the request's archive"))
		await expect(settleRequestFor(c, ticket, AT)).rejects.toMatchObject(refusal("S1_MISSING"))
	})
})
