import { readFileSync } from "node:fs"
import { join } from "node:path"
import { type Hash, type Hex, keccak256, type TransactionReceipt } from "viem"
import { withFileLock } from "@pp/run-isolation/lock"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { GuardError } from "./errors"
import { anvilKey } from "./rehearse/local-chain"
import { appendRow, initLedger, openLedger, parseLedger } from "./sepolia-spend"
import { BASE_FEE_STOP_WEI, type KeyedTx, MAX_FEE_WEI, PENDING_BLOCKS, type SendIo, sendAll } from "./tee-send"
import { scratchHome } from "./test-support"

const account = privateKeyToAccount(anvilKey(0))
const TO = "0x00000000000000000000000000000000000000aa"
const txs: KeyedTx[] = [
	{ step: "one", to: TO, data: "0x01", gas: 100_000n },
	{ step: "two", to: TO, data: "0x02", gas: 200_000n },
]
const ETH = 10n ** 18n

type Chain = {
	block: bigint
	baseFee: bigint
	balance: bigint
	pending: number
	mines: boolean
	reverts: Set<string>
	simulateFails: boolean
	receipts: Map<string, TransactionReceipt>
	sent: Hex[]
}

/** An io over an in-memory chain whose block number moves on each read, so confirmations and timeouts pass at once. */
function fakeIo(over: Partial<Chain> = {}): { io: SendIo; chain: Chain; ledger: string } {
	const chain: Chain = {
		block: 100n,
		baseFee: 100_000_000n,
		balance: 2n * ETH,
		pending: 0,
		mines: true,
		reverts: new Set(),
		simulateFails: false,
		receipts: new Map(),
		sent: [],
		...over,
	}
	const ledger = join(scratchHome(), "spend.tsv")
	initLedger(ledger)
	const receipt = (hash: Hash, step: string): TransactionReceipt =>
		({
			transactionHash: hash,
			blockNumber: chain.block,
			gasUsed: 21_000n,
			effectiveGasPrice: 150_000_000n,
			status: chain.reverts.has(step) ? "reverted" : "success",
		}) as TransactionReceipt
	const l1 = {
		getBlock: async () => ({ number: chain.block, timestamp: 1_000n + chain.block, baseFeePerGas: chain.baseFee }),
		getBlockNumber: async () => chain.block++,
		getBalance: async () => chain.balance,
		getTransactionCount: async ({ blockTag }: { blockTag: string }) => chain.sent.length + (blockTag === "pending" ? chain.pending : 0),
		getTransactionReceipt: async ({ hash }: { hash: Hash }) => {
			const r = chain.receipts.get(hash)
			if (!r) throw new Error("not found")
			return r
		},
		call: async () => {
			if (chain.simulateFails) throw new Error("execution reverted")
			return { data: "0x" }
		},
	} as unknown as SendIo["l1"]
	const io: SendIo = {
		l1,
		broadcast: async (signed) => {
			const hash = keccak256(signed)
			const rows = parseLedger(readFileSync(ledger, "utf8"), ledger)
			expect(rows.at(-1), "the reserve row precedes the broadcast").toMatchObject({ kind: "reserve", tx: hash })
			chain.sent.push(signed)
			const step = txs[chain.sent.length - 1]?.step ?? ""
			if (chain.mines) chain.receipts.set(hash, receipt(hash, step))
			return hash
		},
		account,
		chainId: 11155111,
		ledger,
		run: "n3-test",
		pollMs: 0,
		log: () => {},
	}
	return { io, chain, ledger }
}

const rowsOf = (ledger: string) => parseLedger(readFileSync(ledger, "utf8"), ledger).map((r) => `${r.step}:${r.kind}`)

describe("the keyed send loop", () => {
	it("reserves each transaction at its ceiling before broadcasting it, and records its receipt before the next", async () => {
		const { io, ledger } = fakeIo()
		const receipts = await sendAll(io, txs)
		expect(receipts.map((r) => r.status)).toEqual(["success", "success"])
		const rows = parseLedger(readFileSync(ledger, "utf8"), ledger)
		expect(rows.map((r) => `${r.step}:${r.kind}:${r.wei}`)).toEqual([
			`one:reserve:${100_000n * MAX_FEE_WEI}`,
			`one:receipt:${21_000n * 150_000_000n}`,
			`two:reserve:${200_000n * MAX_FEE_WEI}`,
			`two:receipt:${21_000n * 150_000_000n}`,
		])
	})

	it.each([
		["fees", { baseFee: BASE_FEE_STOP_WEI + 1n }],
		["simulate", { simulateFails: true }],
		["gas", { pending: 1 }],
		["spend", { balance: ETH + 100_000n * MAX_FEE_WEI }],
	] as const)("refuses %s before signing anything", async (guard, over) => {
		const { io, chain, ledger } = fakeIo(over)
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard })
		expect([chain.sent.length, rowsOf(ledger)]).toEqual([0, []])
	})

	it("ends the run on a revert with its receipt recorded, and sends nothing after it", async () => {
		const { io, chain, ledger } = fakeIo({ reverts: new Set(["one"]) })
		await expect(sendAll(io, txs)).rejects.toThrow(/one reverted/)
		expect([chain.sent.length, rowsOf(ledger)]).toEqual([1, ["one:reserve", "one:receipt"]])
	})

	it("stops on a send unmined after the pending window, which refuses the next run until it mines", async () => {
		const { io, chain, ledger } = fakeIo({ mines: false })
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "gas" })
		expect(chain.block).toBeGreaterThanOrEqual(100n + PENDING_BLOCKS)
		const err = await sendAll(io, txs).catch((e: unknown) => e)
		expect([err instanceof GuardError && err.guard, chain.sent.length, rowsOf(ledger)]).toEqual(["ledger", 1, ["one:reserve"]])
		const hash = keccak256(chain.sent[0] as Hex)
		chain.receipts.set(hash, {
			transactionHash: hash,
			blockNumber: chain.block,
			gasUsed: 1n,
			effectiveGasPrice: 1n,
		} as TransactionReceipt)
		chain.mines = true
		chain.sent.length = 0
		await sendAll(io, [txs[1] as KeyedTx])
		expect(rowsOf(ledger)).toEqual(["one:reserve", "reconcile:receipt", "two:reserve", "two:receipt"])
	})

	it("refuses while another run holds the ledger's lock, sending nothing", async () => {
		const { io, chain, ledger } = fakeIo()
		const inner = await withFileLock(`${ledger}.lock`, { staleMs: 60_000, waitMs: 1_000 }, () =>
			sendAll(io, txs).catch((e: unknown) => e),
		)
		expect([inner?.value, chain.sent.length, rowsOf(ledger)]).toEqual([expect.objectContaining({ guard: "ledger" }), 0, []])
	})

	it("counts a reserve another run left against the cap, at its full ceiling", async () => {
		const { io, ledger } = fakeIo({ balance: 100n * ETH })
		const { fd } = openLedger(ledger)
		const open = `0x${"ee".repeat(32)}` as Hash
		appendRow(fd, { utc: "2026-12-20T14:00:00Z", run: "other", step: "big", kind: "reserve", tx: open, wei: 799_990_000_000_000_000n })
		appendRow(fd, { utc: "2026-12-20T14:00:01Z", run: "other", step: "big", kind: "receipt", tx: open, wei: 799_990_000_000_000_000n })
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "spend" })
	})
})
