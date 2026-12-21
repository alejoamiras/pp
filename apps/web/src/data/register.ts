/**
 * The owner's keystore registration, one call at a time. The session names the next call from chain
 * state; the owner's wallet sends it behind a handoff bound to the context the user confirmed in and
 * to the open session; the next step is read no earlier than that call's receipt block. Nothing is
 * resent on its own: a step the chain still needs once its call mined stops the run.
 */
import { type Address, type Hash, isAddressEqual } from "viem"
import { codeOf, isWalletRefusal, type UiCode } from "./errors"
import type { Session } from "./ports"
import { bindOwnerSend, type SendContext } from "./sends"
import type { RegistrationCall, RegistrationStep } from "./stack-types"

/**
 * `done`: a call of this run that mined and set its key before the run stopped; `earlier`: the last call of this run
 * that mined, when the stop names it neither as its own transaction nor as `done`; `block`: the receipt block of the
 * call an unread stop names, below which no read can settle it; `at`: the block a no-ETH refusal read none at.
 */
export type RegisterResult =
	| { ok: true }
	| { ok: false; code: UiCode; txHash?: Hash; done?: Hash; earlier?: Hash; block?: bigint; at?: bigint }

export interface RegisterDeps {
	session: Pick<Session, "owner" | "registrationStep" | "sendRegistration" | "registrationReceipt" | "ethBalance">
	/** `owner` is the signed-in owner, `null` once its session closes. */
	live: () => SendContext & { readonly owner: Address | null }
	chainId: number
	/** A previous stop's `block`: the run's first read goes no earlier. */
	after?: bigint
}

type Mined = { fn: RegistrationCall["function"]; hash: Hash; reverted: boolean; replaced: boolean; block: bigint }

type Failed = Extract<RegisterResult, { ok: false }>

/** Each call sets one of the owner's two keys, so a third means the chain is not moving. */
const MAX_CALLS = 2

/** A failed send: the guard's refusal and the wallet's no sent nothing; anything else past the handoff may have. */
function sendFailure(err: unknown, refused: boolean, handedOff: boolean): UiCode {
	if (refused) return "CONTEXT_CHANGED"
	if (isWalletRefusal(err)) return "WALLET_REJECTED"
	if (handedOff) return "UNCERTAIN"
	return codeOf(err) ?? "RPC_FAILED"
}

type Bound = ReturnType<typeof bindOwnerSend>

async function sendOne(d: RegisterDeps, call: RegistrationCall, bound: Bound): Promise<Mined | Failed> {
	let handedOff = false
	let hash: Hash
	try {
		hash = await d.session.sendRegistration(call, () => {
			bound.handoff()
			handedOff = true
		})
	} catch (err) {
		return { ok: false, code: sendFailure(err, bound.refused(), handedOff) }
	}
	const receipt = await d.session.registrationReceipt(hash).catch(() => null)
	if (receipt === null) return { ok: false, code: "TX_UNCONFIRMED", txHash: hash }
	const replaced = receipt.hash.toLowerCase() !== hash.toLowerCase()
	return { fn: call.function, hash: receipt.hash, reverted: receipt.status !== "success", replaced, block: receipt.blockNumber }
}

/**
 * Registers the session owner from the selected account, which must be the owner on the deployment's
 * chain. A reverted or replaced call is followed by a fresh step, since another tab may have sent the
 * same call first; the run stops when the chain still asks for the call that just mined.
 */
export async function registerOwner(d: RegisterDeps): Promise<RegisterResult> {
	const now = d.live()
	const refused = precheck(d, now)
	if (refused) return refused
	const bound = bindOwnerSend(d.live, d.session.owner, d.chainId, now.demo ?? false)
	const run = progress()
	let last: Mined | undefined
	for (let calls = 0; ; calls++) {
		const step = await readStep(d, last, d.after)
		if ("ok" in step) return run.failed(step)
		if (step.status === "registered") return { ok: true }
		const stop = stopBefore(step.call, last, calls)
		if (stop) return run.failed(stop)
		run.movedPast(last)
		// Only a read of exactly none refuses: a failed read leaves the send, and the wallet, to decide.
		const eth = await d.session.ethBalance(last?.block).catch(() => null)
		if (eth?.wei === 0n) return run.failed({ ok: false, code: "REGISTER_NO_ETH", at: eth.at })
		const mined = await sendOne(d, step.call, bound)
		if ("ok" in mined) return run.failed(mined)
		run.mined(mined)
		last = mined
	}
}

/**
 * The run's first call that mined while its key got set: at its own successful receipt, or, for a
 * replacement, once the chain moved past its step (the key is then set, if not necessarily by it).
 */
function progress() {
	let done: Hash | undefined
	let latest: Hash | undefined
	return {
		mined(m: Mined) {
			latest = m.hash
			if (!m.reverted && !m.replaced) done ??= m.hash
		},
		// What a replacement under another hash did shows only once the next step has moved on.
		movedPast(last: Mined | undefined) {
			if (last && !last.reverted) done ??= last.hash
		},
		failed(f: Failed): Failed {
			const named = { ...f, ...(done && done !== f.txHash ? { done } : {}) }
			return latest && latest !== f.txHash && latest !== done ? { ...named, earlier: latest } : named
		},
	}
}

function precheck(d: RegisterDeps, now: SendContext): Failed | null {
	if (now.account === null || !isAddressEqual(now.account, d.session.owner)) return { ok: false, code: "REGISTER_FROM_OWNER" }
	if (now.chainId !== d.chainId) return { ok: false, code: "CHAIN_MISMATCH" }
	return null
}

/** The codes of a step read that failed, as opposed to the chain's refusal of the owner. */
const READ_FAILED: ReadonlySet<UiCode> = new Set(["RPC_FAILED", "RPC_INCONSISTENT"])

/** This run's own call went through as sent: neither reverted nor replaced. */
const succeeded = (m: Mined | undefined): m is Mined => m !== undefined && !m.reverted && !m.replaced

/** A stop naming `last` as unread: no read at or past its block has settled what it did. */
const unread = (last: Mined, code: UiCode): Failed => ({ ok: false, code, txHash: last.hash, block: last.block })

/**
 * The next step, read no earlier than `last`'s block, or than `floor` before any call; a read that fails once a call of
 * this run mined names that call as unread.
 */
async function readStep(d: RegisterDeps, last: Mined | undefined, floor: bigint | undefined): Promise<RegistrationStep | Failed> {
	try {
		return await d.session.registrationStep(last?.block ?? floor)
	} catch (err) {
		const code = codeOf(err)
		if ((code === null || READ_FAILED.has(code)) && last) return unread(last, succeeded(last) ? "MINED_UNREAD" : "REGISTRATION_UNREAD")
		return { ok: false, code: code ?? "RPC_FAILED" }
	}
}

/**
 * The chain asking again for the call that just mined, or for a third call, stops the run. Either needs a call
 * of this run to have mined, so the stop always names one.
 */
function stopBefore(next: RegistrationCall, last: Mined | undefined, calls: number): Failed | null {
	if (!last || (last.fn !== next.function && calls < MAX_CALLS)) return null
	if (last.fn === next.function && last.replaced) return { ok: false, code: "REGISTRATION_REPLACED", txHash: last.hash }
	if (last.fn === next.function && last.reverted) return { ok: false, code: "REVERTED", txHash: last.hash }
	// The chain still asks after this run's own call succeeded: what is missing is the read, not the send. After a revert
	// or a replacement it asks for a third call, which the run never sends.
	return unread(last, succeeded(last) ? "MINED_UNREAD" : "REGISTRATION_STALLED")
}
