import { type Address, createPublicClient, createWalletClient, custom, keccak256, parseTransaction, toHex } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { sepolia } from "viem/chains"
import { describe, expect, it } from "vitest"
import { OPS_FEE_CAPS } from "./cli/wallet"
import { SEPOLIA } from "./network"
import { openFunded } from "./open"

const FACTORY = `0x${"fa".repeat(20)}` as Address
const FINAL_HASH = `0x${"cd".repeat(32)}`
/** The latest block is 16 and the finalized one 12. */
const block = (base: bigint, tag: string) => ({
	number: tag === "finalized" ? "0xc" : "0x10",
	hash: tag === "finalized" ? FINAL_HASH : `0x${"ab".repeat(32)}`,
	baseFeePerGas: toHex(base),
	timestamp: "0x1",
	transactions: [],
})
/** Twenty full blocks at 10,000-wei tips under `base`, while the endpoint suggests a 2-wei tip. */
const history = (base: bigint) => ({
	oldestBlock: "0x1",
	baseFeePerGas: Array(21).fill(toHex(base)),
	gasUsedRatio: Array(20).fill(1),
	reward: Array(20).fill([toHex(10_000)]),
})

type At = string | { blockHash: string; requireCanonical?: boolean }
const atName = (at: At) => (typeof at === "string" ? at : at.blockHash.slice(0, 6))

/**
 * One JSON-RPC endpoint's view of the guardian: its count at block 16, its pending count on each ask
 * (the last value repeats), so a count can move between the check and the signature, and its count at the
 * finalized block 12 by that block's hash; by the number 12 it answers `byNumber`, another fork's block there.
 * `base` is the next block's base fee.
 */
function endpoint(latest: number, pending: number[], base = 88_000n, final = latest, byNumber = final) {
	const asked: string[] = []
	const count = (at: At) => {
		if (at === "pending") return pending.length > 1 ? (pending.shift() as number) : pending[0]
		if (typeof at === "object") {
			if (at.blockHash !== FINAL_HASH || at.requireCanonical !== true) throw new Error(`no canonical block ${at.blockHash}`)
			return final
		}
		return at === "0xc" ? byNumber : latest
	}
	const request = async ({ method, params }: { method: string; params?: unknown[] }) => {
		const at = params?.[1] as At
		asked.push(method === "eth_getTransactionCount" ? `count@${atName(at)}` : method)
		if (method === "eth_getTransactionCount") return toHex(count(at))
		const answers: Record<string, unknown> = {
			eth_chainId: toHex(sepolia.id),
			eth_getBlockByNumber: block(base, String(params?.[0])),
			eth_getBalance: toHex(10n ** 19n),
			eth_estimateGas: toHex(60_000),
			eth_maxPriorityFeePerGas: "0x2",
			eth_feeHistory: history(base),
		}
		if (method in answers) return answers[method]
		throw new Error(`unexpected ${method}`)
	}
	return { asked, client: createPublicClient({ transport: custom({ request }) }), transport: custom({ request }) }
}

/**
 * The open signed through `openFunded` by a real wallet on the send endpoint, with a stand-in for
 * bridge-core's open: it prepares and signs as `signEntriesPaused` does, without `checkBeforeOpen`, which
 * no stub here can pass.
 */
async function run(read: ReturnType<typeof endpoint>, send: ReturnType<typeof endpoint>) {
	const guardian = createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain: sepolia, transport: send.transport })
	const signed: { nonce?: number; gas?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }[] = []
	const hash = await openFunded(
		{} as never,
		{ l1: read.client, send: send.client },
		guardian,
		FACTORY,
		OPS_FEE_CAPS[SEPOLIA],
		{},
		async (_c, g, o) => {
			const request = await g.prepareTransactionRequest({
				account: g.account,
				chain: g.chain,
				to: FACTORY,
				data: "0x",
				...(o?.nonce === undefined ? {} : { nonce: o.nonce }),
				...o?.caps,
				type: "eip1559",
			} as never)
			const raw = await g.signTransaction(request as never)
			signed.push(parseTransaction(raw))
			return keccak256(raw)
		},
	).catch((e: Error) => e)
	return { hash, signed }
}

describe("openFunded", () => {
	it("signs at the nonce read at the checked block, though the wallet's own count moved by then", async () => {
		const [read, send] = [endpoint(4, [4]), endpoint(4, [4, 5])]
		const { hash, signed } = await run(read, send)
		expect(hash).not.toBeInstanceOf(Error)
		// The finalized count is read at that block's hash, canonical only, not at the tag or its number.
		expect(read.asked.filter((m) => m.startsWith("count@0x"))).toEqual(["count@0x10", "count@0xcdcd"])
		// Priced from the blocks' tips, floored at 1,000,000 wei, not the endpoint's 2 wei, under twice the base fee.
		expect(signed.map((t) => [t.nonce, t.gas, t.maxFeePerGas, t.maxPriorityFeePerGas])).toEqual([
			[4, 60_000n, 2n * 88_000n + 1_000_000n, 1_000_000n],
		])
	})

	it("signs nothing while twice the next base fee plus the tip passes the operational cap", async () => {
		const half = 500_000_000n
		const { hash, signed } = await run(endpoint(4, [4], half), endpoint(4, [4], half))
		expect([String(hash), signed]).toEqual([
			expect.stringMatching(/gas: a send now takes a max fee of 1001000000 wei .* above its cap of 1000000000 wei; .*run open again/),
			[],
		])
	})

	it("signs nothing while a transaction of the guardian's below the nonce it would sign is not final", async () => {
		// Signed above it, the open could outlive a reorg that drops it, and a later pause could take its nonce.
		const { hash, signed } = await run(endpoint(5, [5], 88_000n, 4), endpoint(5, [5]))
		expect([String(hash), signed]).toEqual([
			expect.stringMatching(/gas: the guardian's transactions from nonce 4 are not final at block 12; run open again once they are$/),
			[],
		])
	})

	it("signs nothing when the read endpoint's finalized count is past its count at the checked block", async () => {
		const { hash, signed } = await run(endpoint(4, [4], 88_000n, 5), endpoint(4, [4]))
		expect([String(hash), signed]).toEqual([
			expect.stringMatching(
				/gas: the read endpoint has the guardian at nonce 4 at block 16, 5 at finalized block 12; they must agree, run open again$/,
			),
			[],
		])
	})

	it("signs at the count the finalized block's hash names, where its number names another fork's block", async () => {
		const { hash, signed } = await run(endpoint(4, [4], 88_000n, 4, 3), endpoint(4, [4]))
		expect([hash instanceof Error ? hash.message : "signed", signed.map((t) => t.nonce)]).toEqual(["signed", [4]])
	})

	it("signs nothing when the read endpoint counts the guardian past the send endpoint's pending count", async () => {
		// Signed there, the open would wait in the send endpoint's queue and could land after a later pause.
		const { hash, signed } = await run(endpoint(5, [5]), endpoint(4, [4]))
		expect([String(hash), signed]).toEqual([expect.stringMatching(/gas: .*nonce 5 at block 16.* 4 pending.*run open again/), []])
	})
})
