import { readFileSync } from "node:fs"
import { join } from "node:path"
import { withFileLock } from "@pp/run-isolation/lock"
import {
	type Address,
	getContractAddress,
	type Hash,
	type Hex,
	InvalidInputRpcError,
	keccak256,
	parseTransaction,
	RpcRequestError,
	type TransactionReceipt,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { GuardError } from "./errors"
import { withDeployAdmit } from "./tee-deploy"
import { anvilKey } from "./rehearse/local-chain"
import { appendRow, initLedger, openLedger, parseLedger } from "./sepolia-spend"
import {
	BASE_FEE_STOP_WEI,
	CONFIRMATIONS,
	type KeyedTx,
	LAG_POLLS,
	MAX_FEE_WEI,
	PENDING_BLOCKS,
	reconcileOnly,
	SETTLE_POLLS,
	type SendIo,
	sendAll,
	TIP_WEI,
	TX_GAS_CAP,
} from "./tee-send"
import { scratchHome } from "./test-support"

const account = privateKeyToAccount(anvilKey(0))
const TO = "0x00000000000000000000000000000000000000aa"
const txs: KeyedTx[] = [
	{ step: "one", to: TO, data: "0x01", gas: 100_000n },
	{ step: "two", to: TO, data: "0x02", gas: 200_000n },
]
const ETH = 10n ** 18n
const BASE_FEE = 100_000_000n
/** What a block at the fake chain's base fee charges the fee policy's transactions. */
const PRICE = BASE_FEE + TIP_WEI
const blockHash = (n: bigint, fork = 0) => keccak256(`0x${n.toString(16).padStart(8, "0")}${fork.toString(16).padStart(2, "0")}`)

type Chain = {
	block: bigint
	baseFee: bigint
	balance: bigint
	pending: number
	mines: boolean
	reverts: Set<string>
	simulateFails: boolean
	receipts: Map<string, TransactionReceipt>
	/** Heights whose canonical block is another than the one a receipt names. */
	orphaned: Set<bigint>
	sent: Hex[]
	keyReads: number
	/** The latest block's gas limit, which bounds a creation's. */
	gasLimit: bigint
	/** What a simulation returns: a creation's runtime code. */
	callData: Hex
	/** The send endpoint's error for every broadcast, when set. */
	broadcastError?: Error
	/** Every broadcast asked of the endpoint, answered or not. */
	attempts: Hex[]
	/** The block the last mined send landed in. */
	lastMined?: bigint
	/**
	 * While the chain is below this block, a tip backend on another fork serves the headers above the last mined block:
	 * they descend from another block at its height than the one the receipt names.
	 */
	split?: bigint
	/** Reads a backend behind the last mined block answers, each counted down as it is read. */
	lag: { head: number; nonce: number; pending: number; tip: number }
	/** Headers read by number name no parent, while the latest one names the last mined block. */
	noParents?: boolean
	/** The balance a backend on a stale fork answers by number, missing a charge. */
	staleBalance?: bigint
	/** The base fee of a stale head. */
	staleBaseFee?: bigint
	/** How far ahead a backend on another fork counts the sender's nonce by number, holding a send this chain lacks. */
	staleNonceAhead?: number
	/** A transaction's sender other than the deployer, by hash. */
	foreign?: Map<string, Address>
	/** Blocks, by hash, whose balance holds a credit a short reorganization takes back, and its size. */
	credited?: Set<string>
	credit?: bigint
	/** Latest heads a backend serves at the last mined block itself, each counted down as it is read. */
	shallow?: number
	/**
	 * Latest heads a backend on another fork serves, each counted down as it is read: that fork holds the last mined send
	 * a block later, so its block at the send's height lacks it and its balance there is `preCharge` higher; its head's is
	 * `credit` higher.
	 */
	forked?: { reads: number; preCharge: bigint; credit: bigint }
	/** The height of every balance read by hash. */
	balanceReads: bigint[]
	/** Pending-count reads a backend answers with a missing header, each counted down as it is read. */
	pendingMisses?: number
}

const receiptAt = (hash: Hash, block: bigint, status: "success" | "reverted" = "success", fork = 0): TransactionReceipt =>
	({
		transactionHash: hash,
		blockNumber: block,
		blockHash: blockHash(block, fork),
		gasUsed: 21_000n,
		effectiveGasPrice: PRICE,
		status,
	}) as TransactionReceipt

/**
 * The fake chain's blocks: the latest head (behind the last mined block while `lag.head` lasts), headers by number
 * (another fork's above the last mined block while `split` holds), and their parents by hash.
 */
function chainBlocks(chain: Chain) {
	const fork = (h: bigint) => (chain.orphaned.has(h) ? 1 : 0)
	const header = (h: bigint, other: boolean) => ({
		number: h,
		hash: blockHash(h, other ? 2 : fork(h)),
		parentHash: blockHash(h - 1n, other ? 2 : fork(h - 1n)),
		baseFeePerGas: BASE_FEE,
	})
	const byHash = new Map<string, ReturnType<typeof header>>()
	/** The height of each head served, for the reads pinned to its hash. */
	const heights = new Map<string, bigint>()
	/** The latest head's height: one below the last mined block while `lag.head` lasts, at it while `shallow` does. */
	const headHeight = (): { number: bigint; stale: boolean } => {
		const mined = chain.lastMined
		if (mined === undefined) return { number: chain.block, stale: false }
		if (chain.lag.head > 0) {
			chain.lag.head--
			return { number: mined - 1n, stale: true }
		}
		if ((chain.shallow ?? 0) <= 0) return { number: chain.block, stale: false }
		chain.shallow = (chain.shallow ?? 0) - 1
		return { number: mined, stale: false }
	}
	const latest = () => {
		const { number, stale } = headHeight()
		for (let k = 1n; k <= CONFIRMATIONS; k++) byHash.set(header(number - k, false).hash, header(number - k, false))
		const named = chain.noParents && chain.lastMined !== undefined ? blockHash(chain.lastMined) : header(number, false).parentHash
		const parent = { parentHash: named }
		const baseFeePerGas = stale ? (chain.staleBaseFee ?? chain.baseFee) : chain.baseFee
		const hash = blockHash(number, fork(number))
		heights.set(hash, number)
		return { number, hash, timestamp: 1_000n + number, baseFeePerGas, gasLimit: chain.gasLimit, ...parent }
	}
	const byNumber = (h: bigint) => {
		const other = chain.split !== undefined && chain.block < chain.split && chain.lastMined !== undefined && h > chain.lastMined
		for (let k = 0n; k <= CONFIRMATIONS; k++) byHash.set(header(h - k, other).hash, header(h - k, other))
		const { parentHash: _parent, ...orphan } = header(h, other)
		return chain.noParents ? orphan : header(h, other)
	}
	/** Hashes of the other fork's blocks, and of its block at the last mined height, which lacks that send. */
	const onFork = new Set<string>()
	const lacking = new Set<string>()
	const forkHead = () => {
		const mined = chain.lastMined
		if (!chain.forked || chain.forked.reads <= 0 || mined === undefined) return undefined
		chain.forked.reads--
		const at = (n: bigint, parentHash: Hash) => ({ number: n, hash: blockHash(n, 5), parentHash, baseFeePerGas: BASE_FEE })
		const base = at(mined, blockHash(mined - 1n, fork(mined - 1n)))
		const next = at(mined + 1n, base.hash)
		const top = at(mined + 2n, next.hash)
		for (const b of [base, next, top]) byHash.set(b.hash, b) && onFork.add(b.hash)
		lacking.add(base.hash)
		return { ...top, timestamp: 1_000n + top.number, gasLimit: chain.gasLimit }
	}
	const getBlock = async (q: { blockNumber?: bigint; blockHash?: Hash }) => {
		if (q.blockHash === undefined) return q.blockNumber === undefined ? (forkHead() ?? latest()) : byNumber(q.blockNumber)
		const known = byHash.get(q.blockHash)
		if (!known) throw new Error(`block ${q.blockHash} not found`)
		return known
	}
	return {
		getBlock,
		heightOf: (hash: Hash) => heights.get(hash) ?? byHash.get(hash)?.number,
		onFork: (hash: Hash) => onFork.has(hash),
		lacking: (hash: Hash) => lacking.has(hash),
	}
}

/** The sender's count: a backend behind the last mined block, while `lag` lasts or at an earlier block, counts without it. */
function countOf(
	chain: Chain,
	q: { blockTag?: string; blockNumber?: bigint; blockHash?: Hash },
	heightOf: (h: Hash) => bigint | undefined,
): number {
	const behind = chain.sent.length - (chain.lastMined === undefined ? 0 : 1)
	if (q.blockTag === "pending" && (chain.pendingMisses ?? 0) > 0) {
		chain.pendingMisses = (chain.pendingMisses ?? 0) - 1
		throw new Error("header not found")
	}
	if (q.blockTag === "pending") return chain.lag.pending-- > 0 ? behind : chain.sent.length + chain.pending
	if (chain.lag.nonce-- > 0) return behind
	const at = q.blockHash === undefined ? q.blockNumber : heightOf(q.blockHash)
	const earlier = at !== undefined && chain.lastMined !== undefined && at < chain.lastMined
	const fork = q.blockHash === undefined ? (chain.staleNonceAhead ?? 0) : 0
	return (earlier ? behind : chain.sent.length) + fork
}

/** An io over an in-memory chain whose block number moves on each read, so confirmations and timeouts pass at once. */
function fakeIo(over: Partial<Chain> = {}, signerOf = () => account): { io: SendIo; chain: Chain; ledger: string } {
	const chain: Chain = {
		block: 100n,
		baseFee: BASE_FEE,
		balance: 2n * ETH,
		pending: 0,
		mines: true,
		reverts: new Set(),
		simulateFails: false,
		receipts: new Map(),
		orphaned: new Set(),
		sent: [],
		keyReads: 0,
		gasLimit: 60_000_000n,
		callData: "0x",
		attempts: [],
		lag: { head: 0, nonce: 0, pending: 0, tip: 0 },
		balanceReads: [],
		...over,
	}
	const ledger = join(scratchHome(), "spend.tsv")
	initLedger(ledger)
	const blocks = chainBlocks(chain)
	const l1 = {
		getBlock: blocks.getBlock,
		getBlockNumber: async () => (chain.lag.tip-- > 0 ? chain.block++ - 50n : chain.block++),
		getBalance: async (q: { blockNumber?: bigint; blockHash?: Hash }) => {
			if (q.blockHash === undefined) return chain.staleBalance ?? chain.balance
			chain.balanceReads.push(blocks.heightOf(q.blockHash) ?? -1n)
			const f = chain.forked
			if (f && blocks.onFork(q.blockHash)) return chain.balance + (blocks.lacking(q.blockHash) ? f.preCharge : f.credit)
			return chain.balance + (chain.credited?.has(q.blockHash) ? (chain.credit ?? 0n) : 0n)
		},
		getTransaction: async ({ hash }: { hash: Hash }) => {
			const signed = chain.sent.find((s) => keccak256(s) === hash)
			const foreign = chain.foreign?.get(hash)
			if (!signed && !foreign && !chain.receipts.has(hash)) throw new Error("transaction not found")
			// A receipt the fake never broadcast stands for a send before its count began.
			return { hash, from: foreign ?? account.address, nonce: signed ? parseTransaction(signed).nonce : -1 }
		},
		getTransactionCount: async (q: { blockTag?: string; blockNumber?: bigint; blockHash?: Hash }) =>
			q.blockHash !== undefined && blocks.lacking(q.blockHash) ? chain.sent.length - 1 : countOf(chain, q, blocks.heightOf),
		getTransactionReceipt: async ({ hash }: { hash: Hash }) => {
			const r = chain.receipts.get(hash)
			if (!r) throw new Error("not found")
			return r
		},
		call: async () => {
			if (chain.simulateFails) throw new Error("execution reverted\nat some depth")
			return { data: chain.callData }
		},
	} as unknown as SendIo["l1"]
	const io: SendIo = {
		l1,
		broadcast: async (signed) => {
			const hash = keccak256(signed)
			const rows = parseLedger(readFileSync(ledger, "utf8"), ledger)
			expect(rows.at(-1), "the reserve row precedes the broadcast").toMatchObject({ kind: "reserve", tx: hash })
			chain.attempts.push(signed)
			if (chain.broadcastError) throw chain.broadcastError
			chain.sent.push(signed)
			const step = txs[chain.sent.length - 1]?.step ?? ""
			const p = parseTransaction(signed)
			const created = p.to ? {} : { contractAddress: getContractAddress({ from: account.address, nonce: BigInt(p.nonce ?? 0) }) }
			const mined = { ...receiptAt(hash, chain.block, chain.reverts.has(step) ? "reverted" : "success"), ...created }
			if (chain.mines) chain.receipts.set(hash, mined)
			if (chain.mines) chain.lastMined = chain.block
			return hash
		},
		from: account.address,
		signer: () => {
			chain.keyReads++
			return signerOf()
		},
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
	it("reserves each transaction at its ceiling before broadcasting it, and records its confirmed receipt before the next", async () => {
		const { io, chain, ledger } = fakeIo()
		const receipts = await sendAll(io, txs)
		expect([receipts.map((r) => r.status), chain.keyReads]).toEqual([["success", "success"], 1])
		const rows = parseLedger(readFileSync(ledger, "utf8"), ledger)
		expect(rows.map((r) => `${r.step}:${r.kind}:${r.wei}`)).toEqual([
			`one:reserve:${100_000n * MAX_FEE_WEI}`,
			`one:receipt:${21_000n * PRICE}`,
			`two:reserve:${200_000n * MAX_FEE_WEI}`,
			`two:receipt:${21_000n * PRICE}`,
		])
	})

	it.each([
		["fees", { baseFee: BASE_FEE_STOP_WEI + 1n }],
		["simulate", { simulateFails: true }],
		["gas", { pending: 1 }],
		["spend", { balance: ETH + 100_000n * MAX_FEE_WEI }],
	] as const)("refuses %s before reading the key or signing anything", async (guard, over) => {
		const { io, chain, ledger } = fakeIo(over)
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard })
		expect([chain.keyReads, chain.sent.length, rowsOf(ledger)]).toEqual([0, 0, []])
	})

	it("refuses a key for another account than the file's, before signing", async () => {
		const { io, chain } = fakeIo({}, () => privateKeyToAccount(anvilKey(1)))
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "account" })
		expect([chain.keyReads, chain.sent.length]).toEqual([1, 0])
	})

	it("refuses while another run holds the ledger's lock, reading no key", async () => {
		const { io, chain, ledger } = fakeIo()
		const inner = await withFileLock(`${ledger}.lock`, { staleMs: 60_000, waitMs: 1_000 }, () =>
			sendAll(io, txs).catch((e: unknown) => e),
		)
		expect([inner?.value, chain.keyReads, chain.sent.length]).toEqual([expect.objectContaining({ guard: "ledger" }), 0, 0])
	})

	it("ends the run on a revert with its receipt recorded, and sends nothing after it", async () => {
		const { io, chain, ledger } = fakeIo({ reverts: new Set(["one"]) })
		await expect(sendAll(io, txs)).rejects.toThrow(/one reverted/)
		expect([chain.sent.length, rowsOf(ledger)]).toEqual([1, ["one:reserve", "one:receipt"]])
	})

	it("counts no receipt whose block a reorganization replaced, and waits for the canonical one", async () => {
		const { io, chain, ledger } = fakeIo({ mines: false })
		const broadcast = io.broadcast
		io.broadcast = async (signed) => {
			const hash = await broadcast(signed)
			const first = receiptAt(hash, chain.block)
			chain.receipts.set(hash, { ...first, gasUsed: 1n })
			chain.orphaned.add(first.blockNumber)
			// The reorganized chain carries it two blocks later, at another gas figure.
			setTimeout(() => chain.receipts.set(hash, receiptAt(hash, first.blockNumber + 2n)), 5)
			return hash
		}
		const [receipt] = await sendAll(io, [txs[0] as KeyedTx])
		expect(receipt?.gasUsed).toBe(21_000n)
		expect(parseLedger(readFileSync(ledger, "utf8"), ledger).map((r) => r.wei)).toEqual([100_000n * MAX_FEE_WEI, 21_000n * PRICE])
	})

	it("counts a receipt that stays off the canonical chain as none, and stops at the pending window with the lock released", async () => {
		const { io, chain, ledger } = fakeIo({ mines: false })
		const broadcast = io.broadcast
		io.broadcast = async (signed) => {
			const hash = await broadcast(signed)
			chain.receipts.set(hash, receiptAt(hash, chain.block))
			chain.orphaned.add(chain.block)
			return hash
		}
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "gas" })
		expect(chain.block, "stopped LAG_POLLS misses past the pending window, not at the poll bound").toBeLessThanOrEqual(
			100n + PENDING_BLOCKS + BigInt(LAG_POLLS) + 2n,
		)
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "gas", message: expect.stringMatching(/no canonical receipt/) })
		expect([chain.sent.length, rowsOf(ledger)]).toEqual([1, ["one:reserve"]])
	})

	it("refuses a receipt from a block whose base fee is above the fee cap, which could not include it", async () => {
		const { io, chain, ledger } = fakeIo({ mines: false })
		const broadcast = io.broadcast
		io.broadcast = async (signed) => {
			const hash = await broadcast(signed)
			chain.receipts.set(hash, { ...receiptAt(hash, chain.block), effectiveGasPrice: MAX_FEE_WEI })
			return hash
		}
		const getBlock = io.l1.getBlock
		io.l1.getBlock = (async (q: { blockNumber?: bigint }) => {
			const block = await getBlock(q as never)
			return q.blockNumber === undefined ? block : { ...block, baseFeePerGas: MAX_FEE_WEI + 1n }
		}) as typeof getBlock
		await expect(sendAll(io, txs)).rejects.toThrow(/rule out/)
		expect(rowsOf(ledger)).toEqual(["one:reserve"])
	})

	it("counts a receipt naming no block, whose block the endpoint cannot find, as none", async () => {
		const { io, chain, ledger } = fakeIo({ mines: false })
		const broadcast = io.broadcast
		io.broadcast = async (signed) => {
			const hash = await broadcast(signed)
			chain.receipts.set(hash, { ...receiptAt(hash, chain.block), blockHash: undefined } as unknown as TransactionReceipt)
			return hash
		}
		const getBlock = io.l1.getBlock
		io.l1.getBlock = (async (q: { blockNumber?: bigint }) => {
			if (q.blockNumber !== undefined) throw new Error("block not found")
			return getBlock(q as never)
		}) as typeof getBlock
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "gas" })
		expect(rowsOf(ledger)).toEqual(["one:reserve"])
	})

	it("stops after its poll bound when the read endpoint's head stalls", async () => {
		const { io, chain, ledger } = fakeIo()
		let reads = 0
		io.l1.getBlockNumber = async () => {
			reads++
			return chain.block
		}
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "gas" })
		expect([reads, rowsOf(ledger)]).toEqual([SETTLE_POLLS + 1, ["one:reserve"]])
	})

	it.each([
		["another transaction's receipt", { transactionHash: `0x${"ab".repeat(32)}` as Hash }, /answered 0xabab.*'s receipt for/],
		["a receipt using more gas than the signed limit", { gasUsed: 100_001n }, /100001 gas at .* rule out/],
		["a receipt using less than the intrinsic gas", { gasUsed: 0n }, /0 gas at .* rule out/],
		["a receipt charging no price", { effectiveGasPrice: 0n }, /at 0 wei, .* rule out/],
		["a receipt charging other than its block's base fee and the tip", { effectiveGasPrice: PRICE + 1n }, /rule out/],
	] as const)("refuses %s, leaving the send an obligation", async (_, wrong, why) => {
		const { io, chain, ledger } = fakeIo({ mines: false })
		const broadcast = io.broadcast
		io.broadcast = async (signed) => {
			const hash = await broadcast(signed)
			chain.receipts.set(hash, { ...receiptAt(hash, chain.block), ...wrong })
			return hash
		}
		await expect(sendAll(io, txs)).rejects.toThrow(why)
		expect(rowsOf(ledger)).toEqual(["one:reserve"])
	})

	it("settles an earlier run's open reserve for a command that sends nothing, and refuses one still unmined", async () => {
		const { io, chain, ledger } = fakeIo()
		const { fd } = openLedger(ledger)
		const open = `0x${"ee".repeat(32)}` as Hash
		appendRow(fd, { utc: "2026-12-20T14:00:00Z", run: "other", step: "one", kind: "reserve", tx: open, wei: 100_000n * MAX_FEE_WEI })
		await expect(reconcileOnly(io)).rejects.toMatchObject({ guard: "ledger" })
		chain.receipts.set(open, receiptAt(open, chain.block))
		await reconcileOnly(io)
		expect([chain.keyReads, rowsOf(ledger)]).toEqual([0, ["one:reserve", "reconcile:receipt"]])
	})

	it("stops on a send unmined after the pending window, which refuses the next run until it mines and confirms", async () => {
		const { io, chain, ledger } = fakeIo({ mines: false })
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "gas" })
		expect(chain.block).toBeGreaterThanOrEqual(100n + PENDING_BLOCKS)
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "ledger" })
		expect([chain.keyReads, chain.sent.length, rowsOf(ledger)]).toEqual([1, 1, ["one:reserve"]])
		const hash = keccak256(chain.sent[0] as Hex)
		chain.receipts.set(hash, receiptAt(hash, chain.block + CONFIRMATIONS))
		chain.mines = true
		chain.sent.length = 0
		await sendAll(io, [txs[1] as KeyedTx])
		expect(rowsOf(ledger)).toEqual(["one:reserve", "reconcile:receipt", "two:reserve", "two:receipt"])
	})

	it("counts a reserve another run left against the cap, at its full ceiling", async () => {
		const { io, ledger, chain } = fakeIo({ balance: 100n * ETH })
		const { fd } = openLedger(ledger)
		const open = `0x${"ee".repeat(32)}` as Hash
		// A receipt row is a send two confirmations deep.
		chain.receipts.set(open, receiptAt(open, chain.block - CONFIRMATIONS))
		appendRow(fd, { utc: "2026-12-20T14:00:00Z", run: "other", step: "big", kind: "reserve", tx: open, wei: 799_990_000_000_000_000n })
		appendRow(fd, { utc: "2026-12-20T14:00:01Z", run: "other", step: "big", kind: "receipt", tx: open, wei: 799_990_000_000_000_000n })
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "spend" })
	})
})

describe("creations in the keyed send loop", () => {
	const RUNTIME: Hex = "0x6001600055"
	const creation = (gas: bigint, nonce = 0n): KeyedTx => ({
		step: "create",
		to: null,
		data: "0x6080",
		gas,
		creates: getContractAddress({ from: account.address, nonce }),
		check: (code) => (code === RUNTIME ? undefined : `returns ${code}, not the pinned runtime`),
	})

	it("signs a creation with no recipient and gas above 2^24, which EIP-8037's state reservoir pays for", async () => {
		const { io, chain } = fakeIo({ callData: RUNTIME })
		const gas = TX_GAS_CAP + 1n
		expect((await sendAll(io, [creation(gas)])).map((r) => r.status)).toEqual(["success"])
		const signed = parseTransaction(chain.sent[0] as Hex)
		expect([signed.to, signed.gas, signed.data]).toEqual([undefined, gas, "0x6080"])
	})

	it.each([
		["gas", "a creation above the latest block's gas limit", creation(60_000_001n), {}],
		["gas", "a creation whose nonce no longer puts it at its planned address", creation(1_000_000n, 1n), {}],
		["simulate", "a creation whose simulation returns other code than its pin", creation(1_000_000n), { callData: "0x00" as Hex }],
	] as const)("refuses %s for %s, before reading the key", async (guard, _case, tx, over) => {
		const { io, chain, ledger } = fakeIo({ callData: RUNTIME, ...over })
		await expect(sendAll(io, [tx])).rejects.toMatchObject({ guard })
		expect([chain.keyReads, chain.sent.length, rowsOf(ledger)]).toEqual([0, 0, []])
	})

	it("keeps a call within 2^24", async () => {
		const { io, chain } = fakeIo()
		await expect(sendAll(io, [{ step: "big", to: TO, data: "0x01", gas: TX_GAS_CAP + 1n }])).rejects.toThrow(/outside \(0, 2\^24\]/)
		expect(chain.keyReads).toBe(0)
	})

	it("stops when the send endpoint refuses the gas limit, never retrying with less; the reserve stays an obligation", async () => {
		// The error as viem's client raises geth's -32000 answer.
		const refusal = new InvalidInputRpcError(
			new RpcRequestError({
				body: { method: "eth_sendRawTransaction" },
				error: { code: -32000, message: "transaction gas limit too high (cap: 16777216, tx: 16777217)" },
				url: "http://127.0.0.1:1",
			}),
		)
		const { io, chain, ledger } = fakeIo({ callData: RUNTIME, broadcastError: refusal })
		await expect(sendAll(io, [creation(TX_GAS_CAP + 1n)])).rejects.toMatchObject({
			guard: "gas",
			message: expect.stringMatching(/refused .*gas limit.*not retried/),
		})
		expect([chain.attempts.length, chain.sent.length, rowsOf(ledger)]).toEqual([1, 0, ["create:reserve"]])
		chain.broadcastError = undefined
		await expect(sendAll(io, [creation(TX_GAS_CAP + 1n)])).rejects.toMatchObject({ guard: "ledger" })
	})

	it("refuses what the caller admits no more once the lock is held, reserving and signing nothing", async () => {
		const { io, chain, ledger } = fakeIo({ callData: RUNTIME })
		const earlier = (rows: readonly { run: string }[]) => rows.some((r) => r.run.startsWith("deploy-tee-registry-"))
		expect(earlier(openLedger(ledger).rows), "the caller's check before the lock passes").toBe(false)
		// Another deploy's rows land between that check and the lock.
		const { fd } = openLedger(ledger)
		const tx = `0x${"dd".repeat(32)}` as Hash
		appendRow(fd, { utc: "2026-12-20T14:00:00Z", run: "deploy-tee-registry-x", step: "create", kind: "reserve", tx, wei: 1n })
		appendRow(fd, { utc: "2026-12-20T14:00:01Z", run: "deploy-tee-registry-x", step: "create", kind: "receipt", tx, wei: 1n })
		const admit = (rows: readonly { run: string }[]) => {
			if (earlier(rows)) throw new GuardError("journal", "another deploy holds the ledger")
		}
		await expect(sendAll({ ...io, admit }, [creation(1_000_000n)])).rejects.toMatchObject({ guard: "journal" })
		expect([chain.keyReads, chain.attempts.length, rowsOf(ledger)]).toEqual([0, 0, ["create:reserve", "create:receipt"]])
	})

	it("lets a deploy settle another command's mined reserve and go on, and refuses one after an earlier deploy's reserve", async () => {
		const { io, chain, ledger } = fakeIo({ callData: RUNTIME })
		const { fd } = openLedger(ledger)
		const open = `0x${"ee".repeat(32)}` as Hash
		appendRow(fd, {
			utc: "2026-12-20T14:00:00Z",
			run: "tee-register-x",
			step: "one",
			kind: "reserve",
			tx: open,
			wei: 100_000n * MAX_FEE_WEI,
		})
		chain.receipts.set(open, receiptAt(open, chain.block))
		// Reconciling that reserve writes its receipt under the deploy's own run name, which is no deploy.
		const deploy = withDeployAdmit({ ...io, run: "deploy-tee-registry-test" })
		expect((await sendAll(deploy, [creation(1_000_000n)])).map((r) => r.status)).toEqual(["success"])
		expect(rowsOf(ledger)).toEqual(["one:reserve", "reconcile:receipt", "create:reserve", "create:receipt"])
		const later = withDeployAdmit({ ...io, run: "deploy-tee-registry-later" })
		await expect(sendAll(later, [creation(1_000_000n, 1n)])).rejects.toMatchObject({ guard: "journal" })
		expect([chain.keyReads, chain.attempts.length]).toEqual([1, 1])
	})

	it.each([
		["a creation", () => creation(1_000_000n)],
		["a call, as tee-register's and cosign-settle's", () => txs[0] as KeyedTx],
	] as const)("never counts %s's confirmations across forks: a tip off the receipt's fork is waited out", async (_kind, tx) => {
		const { io, chain, ledger } = fakeIo({ callData: RUNTIME, split: 1_000_000n })
		const step = tx().step
		await expect(sendAll(io, [tx()])).rejects.toMatchObject({ guard: "gas", message: expect.stringMatching(/no canonical receipt/) })
		expect([chain.attempts.length, rowsOf(ledger)], "never resent; the reserve stays").toEqual([1, [`${step}:reserve`]])
		const converging = fakeIo({ callData: RUNTIME, split: 120n })
		expect((await sendAll(converging.io, [tx()])).map((r) => r.status)).toEqual(["success"])
		expect(converging.chain.block, "it waited for the views to meet").toBeGreaterThanOrEqual(120n)
		expect([converging.chain.attempts.length, rowsOf(converging.ledger)]).toEqual([1, [`${step}:reserve`, `${step}:receipt`]])
	})

	/** `io` whose endpoint falls behind as `lag` says once the first send is out. */
	const lagging = (io: SendIo, chain: Chain, lag: Chain["lag"]) => {
		const broadcast = io.broadcast
		io.broadcast = async (signed) => {
			const hash = await broadcast(signed)
			if (chain.sent.length === 1) chain.lag = lag
			return hash
		}
	}

	it("waits for a head past a send it reconciled before reading the nonce, never signing at that send's nonce", async () => {
		const { io, chain, ledger } = fakeIo({ lag: { head: 3, nonce: 0, pending: 6, tip: 0 } })
		const { fd } = openLedger(ledger)
		const earlier = `0x${"ee".repeat(32)}` as Hash
		appendRow(fd, { utc: "2026-12-20T14:00:00Z", run: "other", step: "one", kind: "reserve", tx: earlier, wei: 100_000n * MAX_FEE_WEI })
		chain.receipts.set(earlier, receiptAt(earlier, chain.block))
		chain.sent.push("0x00")
		chain.lastMined = chain.block
		await sendAll(io, [txs[0] as KeyedTx])
		expect(parseTransaction(chain.sent[1] as Hex).nonce).toBe(1)
	})

	it("waits out a nonce read behind the last confirmed send rather than sign the next send at its nonce", async () => {
		const { io, chain } = fakeIo()
		lagging(io, chain, { head: 0, nonce: 2, pending: 2, tip: 0 })
		await sendAll(io, txs)
		expect(chain.sent.map((s) => parseTransaction(s).nonce)).toEqual([0, 1])
	})

	it("waits out a backend behind the first creation before the second, orphaning nothing", async () => {
		const { io, chain } = fakeIo({ callData: RUNTIME })
		lagging(io, chain, { head: 2, nonce: 0, pending: 2, tip: 0 })
		const receipts = await sendAll(io, [creation(1_000_000n, 0n), creation(1_000_000n, 1n)])
		expect([receipts.map((r) => r.status), chain.sent.map((s) => parseTransaction(s).nonce)]).toEqual([
			["success", "success"],
			[0, 1],
		])
	})

	it("refuses, before any reserve, an endpoint that stays behind the last confirmed send", async () => {
		const { io, chain, ledger } = fakeIo()
		lagging(io, chain, { head: 1_000, nonce: 0, pending: 0, tip: 0 })
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "gas", message: expect.stringMatching(/behind/) })
		expect([chain.attempts.length, rowsOf(ledger)]).toEqual([1, ["one:reserve", "one:receipt"]])
	})

	it("never links through a header that names no parent, which would read the latest block instead", async () => {
		const { io, ledger } = fakeIo({ noParents: true })
		await expect(sendAll(io, [txs[0] as KeyedTx])).rejects.toMatchObject({ guard: "gas" })
		expect(rowsOf(ledger)).toEqual(["one:reserve"])
	})

	it("starts the pending window at the checked head, not at a tip a lagging backend reads low", async () => {
		const { io, chain, ledger } = fakeIo({ mines: false, lag: { head: 0, nonce: 0, pending: 0, tip: 1 } })
		const landing = chain.block + 5n
		const receipt = io.l1.getTransactionReceipt
		io.l1 = {
			...io.l1,
			getTransactionReceipt: async (q: { hash: Hash }) => {
				if (chain.block >= landing && !chain.receipts.has(q.hash)) chain.receipts.set(q.hash, receiptAt(q.hash, landing))
				return receipt(q)
			},
		} as SendIo["l1"]
		await sendAll(io, [txs[0] as KeyedTx])
		expect(rowsOf(ledger)).toEqual(["one:reserve", "one:receipt"])
	})

	it("carries the floor across runs from the ledger: a later run waits out a backend behind the last one's send", async () => {
		const { io, chain } = fakeIo()
		await sendAll(io, [txs[0] as KeyedTx])
		chain.lag = { head: 3, nonce: 3, pending: 3, tip: 0 }
		await sendAll({ ...io, run: "n3-test-later" }, [txs[1] as KeyedTx])
		expect(chain.sent.map((s) => parseTransaction(s).nonce)).toEqual([0, 1])
	})

	it("refuses a ledger whose last send is not the deployer's, before reading the key", async () => {
		const { io, chain, ledger } = fakeIo()
		const { fd } = openLedger(ledger)
		const other = `0x${"cc".repeat(32)}` as Hash
		appendRow(fd, { utc: "2026-12-20T14:00:00Z", run: "other", step: "one", kind: "reserve", tx: other, wei: 1n })
		appendRow(fd, { utc: "2026-12-20T14:00:01Z", run: "other", step: "one", kind: "receipt", tx: other, wei: 1n })
		chain.receipts.set(other, receiptAt(other, chain.block))
		chain.foreign = new Map([[other, "0x00000000000000000000000000000000000000f0"]])
		await expect(sendAll(io, [txs[0] as KeyedTx])).rejects.toMatchObject({
			guard: "ledger",
			message: expect.stringMatching(/not the deployer/),
		})
		expect(chain.keyReads).toBe(0)
	})

	it("reconcileOnly gives the floor the ledger's last send sets", async () => {
		const { io, chain } = fakeIo()
		await sendAll(io, [txs[0] as KeyedTx])
		expect(await reconcileOnly(io)).toEqual({ block: chain.lastMined, nonce: 1, exact: false })
	})

	it("holds the floor to the balance at the checked head's hash, never a stale fork's answer missing a charge", async () => {
		const { io, chain } = fakeIo({ balance: ETH, staleBalance: 2n * ETH })
		await expect(sendAll(io, [txs[0] as KeyedTx])).rejects.toMatchObject({ guard: "spend" })
		expect(chain.keyReads).toBe(0)
	})

	it("reads the nonce at the checked head's hash, never another fork's count by number", async () => {
		const { io, chain } = fakeIo({ staleNonceAhead: 1 })
		await sendAll(io, txs)
		expect(chain.sent.map((s) => parseTransaction(s).nonce)).toEqual([0, 1])
	})

	it("holds the balance floor to the block two below the head, never a credit a short reorganization can take back", async () => {
		const { io, chain } = fakeIo({ balance: ETH, credit: ETH / 10n, credited: new Set([blockHash(100n), blockHash(99n)]) })
		await expect(sendAll(io, [txs[0] as KeyedTx])).rejects.toMatchObject({ guard: "spend" })
		expect([chain.keyReads, chain.balanceReads]).toEqual([0, [100n, 98n]])
	})

	it("reads the balance floor only at a block two below a head that holds the ledger's last send", async () => {
		const { io, chain } = fakeIo()
		const broadcast = io.broadcast
		io.broadcast = async (signed) => {
			const hash = await broadcast(signed)
			if (chain.sent.length === 1) Object.assign(chain, { shallow: 3, balanceReads: [] })
			return hash
		}
		await sendAll(io, txs)
		const first = chain.receipts.get(keccak256(chain.sent[0] as Hex))?.blockNumber as bigint
		expect(chain.balanceReads.length).toBe(2)
		expect(chain.balanceReads.every((h) => h >= first)).toBe(true)
	})

	it("takes no balance at a block two below the head that lacks the ledger's last send, as on a fork holding it a block later", async () => {
		const { io, chain } = fakeIo()
		const broadcast = io.broadcast
		io.broadcast = async (signed) => {
			const hash = await broadcast(signed)
			const left = ETH + 200_000n * MAX_FEE_WEI - 1n
			if (chain.sent.length === 1)
				Object.assign(chain, { balance: left, forked: { reads: 3, preCharge: ETH / 100n, credit: ETH / 100n } })
			return hash
		}
		await expect(sendAll(io, txs)).rejects.toMatchObject({ guard: "spend" })
		expect([chain.sent.length, chain.forked?.reads]).toEqual([1, 0])
	})

	it("waits out a pending count a backend answers with a missing header, as it does the nonce", async () => {
		const { io, chain } = fakeIo({ pendingMisses: 2 })
		expect((await sendAll(io, txs)).map((r) => r.status)).toEqual(["success", "success"])
		expect(chain.pendingMisses).toBe(0)
	})

	it("applies the fee stop to the fresh head only, not to a stale one it waits out", async () => {
		const { io, chain } = fakeIo({ staleBaseFee: 200_000_000n })
		lagging(io, chain, { head: 2, nonce: 0, pending: 0, tip: 0 })
		expect((await sendAll(io, txs)).map((r) => r.status)).toEqual(["success", "success"])
	})

	it("holds the fee stop after signing to a head at or past the checked one, never a stale one", async () => {
		let chain: Chain | undefined
		const signer = () =>
			({
				...account,
				signTransaction: async (tx: Parameters<typeof account.signTransaction>[0]) => {
					const raw = await account.signTransaction(tx)
					if (chain) chain.lag.head = 1
					return raw
				},
			}) as typeof account
		const made = fakeIo({ staleBaseFee: 200_000_000n }, signer)
		chain = made.chain
		expect((await sendAll(made.io, txs)).map((r) => r.status)).toEqual(["success", "success"])
	})

	it("waits for a head at or past the block the caller planned at, before reading the key", async () => {
		const { io, chain } = fakeIo()
		await expect(sendAll(io, txs, { block: chain.block + 1_000n })).rejects.toMatchObject({
			guard: "gas",
			message: expect.stringMatching(/stays behind/),
		})
		expect([chain.keyReads, chain.sent.length]).toEqual([0, 0])
	})

	it("stops on a missing receipt only after LAG_POLLS misses past the pending window, not on one lagging poll", async () => {
		const { io, chain, ledger } = fakeIo({ mines: false })
		const landing = chain.block + PENDING_BLOCKS + 4n
		const receipt = io.l1.getTransactionReceipt
		io.l1 = {
			...io.l1,
			getTransactionReceipt: async (q: { hash: Hash }) => {
				if (chain.block >= landing && !chain.receipts.has(q.hash)) chain.receipts.set(q.hash, receiptAt(q.hash, landing))
				return receipt(q)
			},
		} as SendIo["l1"]
		await sendAll(io, [txs[0] as KeyedTx])
		expect(rowsOf(ledger)).toEqual(["one:reserve", "one:receipt"])
	})

	it("logs each creation's address as soon as its receipt confirms", async () => {
		const { io } = fakeIo({ callData: RUNTIME })
		const lines: string[] = []
		await sendAll({ ...io, log: (l) => lines.push(l) }, [creation(1_000_000n)])
		expect(lines.some((l) => l.includes(`created ${getContractAddress({ from: account.address, nonce: 0n })}`))).toBe(true)
	})

	/** `l1` with `hash` forgotten, as an endpoint that keeps only recent history. */
	const forgetting = (l1: SendIo["l1"], hash: Hash): SendIo["l1"] =>
		({
			...l1,
			getTransaction: async (q: { hash: Hash }) => {
				if (q.hash === hash) throw new Error("transaction not found")
				return l1.getTransaction(q)
			},
			getTransactionReceipt: async (q: { hash: Hash }) => {
				if (q.hash === hash) throw new Error("not found")
				return l1.getTransactionReceipt(q)
			},
		}) as SendIo["l1"]

	it("reads the ledger's last send from the read pool once the read endpoint has forgotten it, and keeps its floor", async () => {
		const { io, chain } = fakeIo()
		const [first] = await sendAll(io, [txs[0] as KeyedTx])
		const old = (first as TransactionReceipt).transactionHash
		chain.lag = { head: 3, nonce: 3, pending: 3, tip: 0 }
		await sendAll({ ...io, run: "n3-test-later", l1: forgetting(io.l1, old), history: io.l1 }, [txs[1] as KeyedTx])
		expect(chain.sent.map((s) => parseTransaction(s).nonce)).toEqual([0, 1])
	})

	it("refuses a ledger whose last send neither the read endpoint nor the read pool serves, before the key", async () => {
		const { io, chain } = fakeIo()
		const [first] = await sendAll(io, [txs[0] as KeyedTx])
		const old = (first as TransactionReceipt).transactionHash
		const later = { ...io, run: "n3-test-later", l1: forgetting(io.l1, old), history: forgetting(io.l1, old) }
		await expect(sendAll(later, [txs[1] as KeyedTx])).rejects.toMatchObject({ guard: "ledger" })
		expect([chain.keyReads, chain.sent.length]).toEqual([1, 1])
	})

	it("refuses a ledger lookup answered with another send's transaction or receipt, before the key", async () => {
		const { io, chain } = fakeIo()
		const [first, last] = (await sendAll(io, txs)) as TransactionReceipt[]
		const asked = (last as TransactionReceipt).transactionHash
		const earlier = (first as TransactionReceipt).transactionHash
		const swapped = {
			...io.l1,
			getTransaction: async (q: { hash: Hash }) => io.l1.getTransaction({ hash: q.hash === asked ? earlier : q.hash }),
			getTransactionReceipt: async (q: { hash: Hash }) => io.l1.getTransactionReceipt({ hash: q.hash === asked ? earlier : q.hash }),
		} as SendIo["l1"]
		const later = { ...io, run: "n3-test-later", l1: swapped }
		await expect(sendAll(later, [txs[0] as KeyedTx])).rejects.toMatchObject({
			guard: "ledger",
			message: expect.stringMatching(/answered/),
		})
		expect([chain.keyReads, chain.sent.length]).toEqual([1, 2])
	})
})
