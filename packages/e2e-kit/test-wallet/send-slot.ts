/**
 * The wallet's one send slot, on a policy generation. Every `sendTx` holds it from its entry until its node transport
 * call returns or fails, so the proof that reaches the node is always the holder's own: the wallet has no per-call
 * async context, and the slot is what binds a submission to the invocation that checked its payload.
 */
import type { SpendSendMessage } from "@pp/bridge-core/wallet-schema"
import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import type { KeptSpend } from "./seal-spend"

/** A protected send once its payload passed: the entry it took, the S1 its capsule carries, and whether the node was called. */
export type ProtectedSend = { entry: KeptSpend; capsuleS1: ValidityV1; broadcastStarted: boolean }

/**
 * One invocation's hold on the slot, created when it takes the slot. `dead` once its deadline passed, which no later
 * event undoes; `protected` once it passed as a protected send.
 */
export type Holder = { dead: boolean; protected: ProtectedSend | null }

/** A send the wallet refuses; `sendTx`'s edge turns it into the fixed message `code`, and no other error becomes one. */
export class SendRefusal extends Error {
	constructor(readonly code: SpendSendMessage) {
		super(`test wallet: the send is refused (${code})`)
	}
}

/** How many sends may wait for the slot; one more is refused. */
export const SEND_WAITING = 8
/** How long one holder keeps the slot before it is dead. */
export const SEND_DEADLINE_MS = 10 * 60_000

/** The deadline's timer: the wallet's own, or one a test drives. */
export type DeadlineTimer = { set(fire: () => void, ms: number): unknown; clear(handle: unknown): void }

const ownTimer: DeadlineTimer = {
	set: (fire, ms) => setTimeout(fire, ms),
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

type Waiter = { take(h: Holder): void; refuse(e: SendRefusal): void }

export class SendSlot {
	#holder: Holder | null = null
	#deadline: unknown
	readonly #waiting: Waiter[] = []

	constructor(private readonly timer: DeadlineTimer = ownTimer) {}

	/**
	 * A new holder, once the slot is free, in arrival order.
	 * @throws SendRefusal `SPEND_WALLET_STUCK` while a dead holder keeps the slot, and for every send waiting when the
	 *   holder dies; `SPEND_SEND_REFUSED` when `SEND_WAITING` sends already wait
	 */
	acquire(): Promise<Holder> {
		if (this.#holder?.dead) return Promise.reject(new SendRefusal("SPEND_WALLET_STUCK"))
		if (!this.#holder) return Promise.resolve(this.#hold())
		if (this.#waiting.length >= SEND_WAITING) return Promise.reject(new SendRefusal("SPEND_SEND_REFUSED"))
		return new Promise((take, refuse) => this.#waiting.push({ take, refuse }))
	}

	/**
	 * The slot's holder, which must be live.
	 * @throws SendRefusal `SPEND_SEND_REFUSED` when no holder is, or it is dead
	 */
	live(): Holder {
		const h = this.#holder
		if (!h || h.dead) throw new SendRefusal("SPEND_SEND_REFUSED")
		return h
	}

	/**
	 * Passes only while `h` holds the slot and is live.
	 * @throws SendRefusal `SPEND_SEND_REFUSED` otherwise
	 */
	check(h: Holder): void {
		if (this.live() !== h) throw new SendRefusal("SPEND_SEND_REFUSED")
	}

	/** Frees the slot and clears its deadline when `h` still holds it; the first waiter then takes it. */
	release(h: Holder): void {
		if (this.#holder !== h) return
		this.timer.clear(this.#deadline)
		this.#holder = null
		this.#waiting.shift()?.take(this.#hold())
	}

	#hold(): Holder {
		const h: Holder = { dead: false, protected: null }
		this.#holder = h
		this.#deadline = this.timer.set(() => this.#expire(h), SEND_DEADLINE_MS)
		return h
	}

	/** While `h` holds the slot, it keeps it until its send settles, and every send already waiting is refused now. */
	#expire(h: Holder): void {
		if (this.#holder !== h) return
		h.dead = true
		for (const w of this.#waiting.splice(0)) w.refuse(new SendRefusal("SPEND_WALLET_STUCK"))
	}
}
