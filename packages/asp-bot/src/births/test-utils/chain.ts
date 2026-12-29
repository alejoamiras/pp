import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { requestLabel, requestSecret } from "@pp/bridge-spec/birth"
import type { BirthAnnouncement, PaidLog, Receipt, RequestPaid, ShieldDebited } from "../check"
import type { BirthPin, BirthSource, PaymentWindow } from "../source"
import type { ReferenceSource } from "./reference"

/** A transaction of one token: its effect, and the events the intake's PXE decrypts from it. */
export type ModelTx = {
	hash: string
	token: AztecAddress
	success: boolean
	nullifiers: bigint[]
	paid: PaidLog[]
	debits: ShieldDebited[]
	births: BirthAnnouncement[]
}

/** The label the model's intake derives from `ephX`: the ECDH stands in as the identity, which the TXE suite covers. */
export const labelOf = (token: AztecAddress, ephX: bigint): bigint => requestLabel({ token, birthSecret: requestSecret({ shared: ephX }) })

export type ModelBlock = { number: number; hash: string; parent: ModelBlock | null; txs: ModelTx[] }

/**
 * A block tree with one canonical tip; a reorg moves the tip, and the abandoned tips can come back. With `unique`,
 * a successful transaction that repeats a nullifier of the tip's chain is not mined, as the protocol refuses it.
 */
export class Chain {
	readonly genesis: ModelBlock = { number: 0, hash: "0x00", parent: null, txs: [] }
	readonly all: ModelBlock[] = [this.genesis]
	tip: ModelBlock = this.genesis
	private readonly abandoned: ModelBlock[] = []

	constructor(private readonly unique = false) {}

	mine(all: ModelTx[]): ModelBlock {
		const txs = this.unique ? this.fresh(all) : all
		const b = { number: this.tip.number + 1, hash: `0x${(this.all.length * 0x1000 + 0xb).toString(16)}`, parent: this.tip, txs }
		this.all.push(b)
		this.tip = b
		return b
	}

	private fresh(txs: ModelTx[]): ModelTx[] {
		const spent = new Set<bigint>()
		for (const b of this.blocks(this.tip, 1, this.tip.number))
			for (const t of b.txs) if (t.success) for (const n of t.nullifiers) spent.add(n)
		return txs.filter((t) => {
			if (!t.success) return true
			if (t.nullifiers.some((n) => spent.has(n))) return false
			for (const n of t.nullifiers) spent.add(n)
			return true
		})
	}

	/** Drops the top `depth` blocks and returns their transactions, newest block first. */
	prune(depth: number): ModelTx[] {
		const dropped: ModelTx[] = []
		let b = this.tip
		for (let i = 0; i < depth && b.parent; i++) {
			dropped.push(...b.txs)
			b = b.parent
		}
		this.abandoned.push(this.tip)
		this.tip = b
		return dropped
	}

	/** Makes the last abandoned tip canonical again, the way a chain goes A → B → A. */
	back(): boolean {
		const t = this.abandoned.pop()
		if (!t) return false
		this.abandoned.push(this.tip)
		this.tip = t
		return true
	}

	ancestor(top: ModelBlock, number: number): ModelBlock | undefined {
		let b: ModelBlock | null = top
		while (b && b.number > number) b = b.parent
		return b?.number === number ? b : undefined
	}

	canonical(number: number): ModelBlock | undefined {
		return this.ancestor(this.tip, number)
	}

	known(p: BirthPin): ModelBlock | undefined {
		const b = this.canonical(p.number)
		return b?.hash === p.hash ? b : undefined
	}

	/** The blocks of `top`'s chain numbered `[from, to]`, oldest first. */
	blocks(top: ModelBlock, from: number, to: number): ModelBlock[] {
		const out: ModelBlock[] = []
		for (let b: ModelBlock | null = top; b; b = b.parent) if (b.number >= from && b.number <= to) out.push(b)
		return out.reverse()
	}

	find(top: ModelBlock, txHash: string): ModelBlock | undefined {
		for (let b: ModelBlock | null = top; b; b = b.parent) if (b.txs.some((t) => t.hash === txHash)) return b
		return undefined
	}
}

export const pinOf = (b: ModelBlock): BirthPin => ({ number: b.number, hash: b.hash })

function events<E>(chain: Chain, top: ModelBlock, token: AztecAddress, toBlock: number, pick: (tx: ModelTx) => E[]) {
	const out: { event: E; txHash: string; at: { block: number; hash: string } }[] = []
	for (const b of chain.blocks(top, 1, toBlock)) {
		for (const tx of b.txs) {
			if (!tx.token.equals(token)) continue
			for (const event of pick(tx)) out.push({ event, txHash: tx.hash, at: { block: b.number, hash: b.hash } })
		}
	}
	return out
}

function paidEvents(chain: Chain, top: ModelBlock, token: AztecAddress, from: number, to: number): RequestPaid[] {
	const out: RequestPaid[] = []
	for (const b of chain.blocks(top, from, to)) {
		for (const tx of b.txs) if (tx.token.equals(token)) for (const p of tx.paid) out.push({ ...p, txHash: tx.hash, block: b.number })
	}
	return out
}

/** The receipt an honest node gives for `txHash` on `top`'s chain, anchored against `pin`, `top`'s ancestor or itself. */
function honestReceipt(chain: Chain, top: ModelBlock, token: AztecAddress, txHash: string, pin: BirthPin): Receipt {
	const b = chain.find(top, txHash)
	const tx = b?.txs.find((t) => t.hash === txHash)
	if (!b || !tx) {
		return {
			success: false,
			consistent: true,
			block: Number.POSITIVE_INFINITY,
			nullifiers: [],
			paid: [],
			debits: [],
			anchored: "not_ancestor",
		}
	}
	const own = tx.token.equals(token)
	return {
		success: tx.success,
		consistent: true,
		block: b.number,
		blockHash: b.hash,
		txIndex: b.txs.indexOf(tx),
		nullifiers: tx.nullifiers,
		paid: own ? tx.paid : [],
		debits: own ? tx.debits : [],
		anchored: b.number <= pin.number ? "ok" : "not_ancestor",
	}
}

/** A fault-free view of the chain ending at `top`, as the oracle reads it. */
export function referenceView(chain: Chain, top: ModelBlock): ReferenceSource {
	return {
		announcements: async (token, toBlock) => events(chain, top, token, toBlock, (tx) => tx.births),
		payments: async (token, toBlock) => paidEvents(chain, top, token, 1, toBlock),
		receipt: async (token, txHash, pin) => honestReceipt(chain, top, token, txHash, pin),
		requestLabel: async (token, ephX) => labelOf(token, ephX),
	}
}

/** Faults that throw, and so keep a tick from returning a set, or that only make an answer inconsistent. */
export type Fault =
	| "throw"
	| "behind"
	| "omit"
	| "move"
	| "late"
	| "split"
	| "above"
	| "not_ancestor"
	| "not_in_block"
	| "disagree"
	| "unplaced"
	| "no_witness"
	| "outside"

const THROWING: readonly Fault[] = ["throw", "behind"]

export type Mode = "throwing" | "inconsistent"

/**
 * The node and the intake's PXE over the canonical chain, as the reader sees them: each call reads the tip as it
 * is when called, after any chain change scheduled for that call, and may answer with a fault.
 */
export class ModelSource implements BirthSource {
	fired: Fault[] = []
	private calls = 0
	private rate = 0
	private receiptRate = 0
	private actions = new Map<number, () => void>()
	/** Transactions whose receipt the node answered without a fault since the last restart: `late` meets only the others. */
	private readonly answered = new Set<string>()
	/** The transactions `late` moved this tick, one per token at most, and those answered without a fault this tick. */
	private readonly moved = new Set<string>()
	private readonly answeredNow = new Set<string>()

	/** `window` is the most payments one window holds. */
	constructor(
		private readonly chain: Chain,
		private readonly mode: Mode,
		private readonly random: () => number,
		private readonly window = Number.POSITIVE_INFINITY,
	) {}

	/** Whether `late` moved an event this tick whose receipt no read answered without a fault this tick. */
	get misplacedUnread(): boolean {
		return [...this.moved].some((txHash) => !this.answeredNow.has(txHash))
	}

	/** The bot restarts: its reader judges every event again. */
	restart(): void {
		this.answered.clear()
	}

	/**
	 * Starts a tick: `rate` is each discovery call's chance of a fault and `receiptRate` each receipt read's;
	 * `actions` change the chain at a call's index.
	 */
	tick(rate: number, receiptRate: number, actions: Map<number, () => void>): void {
		this.fired = []
		this.moved.clear()
		this.answeredNow.clear()
		this.calls = 0
		this.rate = rate
		this.receiptRate = receiptRate
		this.actions = actions
	}

	private fault(kinds: readonly Fault[], rate = this.rate): Fault | null {
		this.calls++
		this.actions.get(this.calls)?.()
		if (this.random() >= rate) return null
		const allowed = this.mode === "throwing" ? kinds.filter((k) => THROWING.includes(k)) : kinds
		const kind = allowed[Math.floor(this.random() * allowed.length)]
		if (kind) this.fired.push(kind)
		if (kind === "throw") throw new Error("model: read failed")
		return kind ?? null
	}

	private pinned(pin: BirthPin, message: string): ModelBlock {
		const b = this.chain.known(pin)
		if (!b) throw new Error(message)
		return b
	}

	async syncedBlock(): Promise<number> {
		return this.fault(["throw", "behind"]) === "behind" ? 0 : this.chain.tip.number
	}

	async blockHash(number: number): Promise<string> {
		this.fault(["throw"])
		return this.chain.canonical(number)?.hash ?? "0x"
	}

	async announcements(token: AztecAddress, toBlock: number) {
		const f = this.fault(["throw", "omit", "move", "late", "split"])
		const found = events(this.chain, this.chain.tip, token, toBlock, (tx) => tx.births)
		return f === "late" ? this.late(found, toBlock) : this.distort(f, found)
	}

	/**
	 * The PXE places the oldest event whose receipt no read has answered yet in the block asked for, above the
	 * receipt that proves it. One it keeps placing high after an honest answer is a known limit, so not modelled.
	 */
	private late<T extends { txHash: string; at: { block: number; hash: string } }>(found: T[], toBlock: number): T[] {
		const top = this.chain.canonical(toBlock)
		const i = found.findIndex((e) => !this.answered.has(e.txHash) && e.at.block < toBlock)
		const hit = found[i]
		if (!top || !hit) return found
		this.moved.add(hit.txHash)
		return found.map((x, j) => (j === i ? { ...hit, at: { block: top.number, hash: top.hash } } : x))
	}

	/** The intake's PXE deriving a label, which can fail like a receipt read. */
	async requestLabel(token: AztecAddress, ephX: bigint): Promise<bigint> {
		this.fault(["throw"], this.receiptRate)
		return labelOf(token, ephX)
	}

	private distort<T extends { at: { block: number; hash: string } }>(f: Fault | null, found: T[]): T[] {
		const i = Math.floor(this.random() * found.length)
		const hit = found[i]
		if (!hit) return found
		if (f === "omit") return found.filter((_, j) => j !== i)
		const moved = { ...hit, at: { block: hit.at.block, hash: "0xbad" } }
		if (f === "move") return found.map((x, j) => (j === i ? moved : x))
		if (f === "split") return [...found, moved]
		return found
	}

	/**
	 * `outside` places a payment past the pin, which the page's range refutes. An omission or a move inside the range
	 * is trusted, so not modelled; a judged payment moved inside it has a deterministic test of its own.
	 */
	async payments(token: AztecAddress, fromBlock: number, pin: BirthPin): Promise<PaymentWindow> {
		const f = this.fault(["throw", "outside"])
		const top = this.pinned(pin, `Reference block ${pin.hash} not found in the node. This might indicate a reorg has occurred.`)
		const found = paidEvents(this.chain, top, token, fromBlock, pin.number)
		const [first] = found
		if (f === "outside" && first) return { payments: [{ ...first, block: pin.number + 1 }, ...found.slice(1)], through: pin.number }
		const open = found[this.window - 1]?.block
		if (open === undefined) return { payments: found, through: pin.number }
		// A full window ends at its last whole block; one block always fits whole, as on a real node.
		const end = found.some((p) => p.block < open) ? open - 1 : open
		return { payments: found.filter((p) => p.block <= end), through: end }
	}

	async receipt(token: AztecAddress, txHash: string, pin: BirthPin): Promise<Receipt> {
		const f = this.fault(["throw", "above", "not_ancestor", "not_in_block", "disagree", "unplaced"], this.receiptRate)
		this.pinned(pin, `node: no header for the pinned block ${pin.number}`)
		const r = honestReceipt(this.chain, this.chain.tip, token, txHash, pin)
		// The live anchorer refuses a block above the pin before it reads any witness.
		if (f === "above") return { ...r, block: pin.number + 1, blockHash: undefined, anchored: "not_ancestor" }
		if (f === "not_ancestor" || f === "not_in_block") return { ...r, anchored: f }
		if (f === "disagree") return { ...r, success: false, consistent: false }
		if (f === "unplaced") return { ...r, txIndex: undefined }
		this.answered.add(txHash)
		this.answeredNow.add(txHash)
		return r
	}

	async isAncestor(pin: BirthPin, block: BirthPin): Promise<boolean> {
		const f = this.fault(["throw", "no_witness"])
		const top = this.pinned(pin, `node: no header for the pinned block ${pin.number}`)
		if (f === "no_witness") {
			if (this.chain.canonical(block.number)?.hash === block.hash) throw new Error("node: no witness for a block it reports")
			return false
		}
		return this.chain.ancestor(top, block.number)?.hash === block.hash
	}
}
