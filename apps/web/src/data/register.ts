/**
 * The owner's keystore registration, one call at a time. The session names the next call from chain
 * state; the owner's wallet sends it behind a handoff bound to the context the user confirmed in and
 * to the open session; the next step is read no earlier than that call's receipt block. Nothing is
 * resent on its own: a step the chain still needs once its call mined stops the run.
 */
import { type Address, type Hash, isAddressEqual } from "viem"
import { codeOf, isWalletRefusal, NothingSent, type UiCode } from "./errors"
import type { Session } from "./ports"
import { bindOwnerSend, type SendContext } from "./sends"
import type { RegistrationCall, RegistrationStep } from "./stack-types"

/**
 * A transaction of the run that mined: `replaced` when the wallet sent it in place of the call, which then says
 * nothing of what that transaction did.
 */
export type RunTx = { hash: Hash; replaced: boolean }

/**
 * `done`: the run's first call whose key a later read found set, under its own hash or a replacement's; `earlier`: the
 * last transaction of this run that mined, when the stop names it neither as its own nor as `done`; `at`: the block a
 * no-ETH refusal read none at.
 */
export type RegisterResult =
	| { ok: true }
	| {
			ok: false
			code: UiCode
			txHash?: Hash
			done?: RunTx
			earlier?: RunTx
			at?: bigint
	  }

export interface RegisterDeps {
	session: Pick<Session, "owner" | "registrationStep" | "sendRegistration" | "registrationReceipt" | "ethBalance">
	/** `owner` is the signed-in owner, `null` once its session closes. */
	live: () => SendContext & { readonly owner: Address | null }
	chainId: number
}

type Mined = { fn: RegistrationCall["function"]; hash: Hash; reverted: boolean; replaced: boolean; block: bigint }

type Failed = Extract<RegisterResult, { ok: false }>

/** Each call sets one of the owner's two keys, so a third means the chain is not moving. */
const MAX_CALLS = 2

/**
 * A failed send: the guard's refusal, a `NothingSent` and the wallet's no sent nothing; anything else past the handoff
 * may have. A wallet method retried after the first handoff can still end as `NothingSent`.
 */
function sendFailure(err: unknown, refused: boolean, handedOff: boolean): UiCode {
	if (refused) return "CONTEXT_CHANGED"
	if (err instanceof NothingSent) return codeOf(err.failure) ?? "RPC_FAILED"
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
		const step = await readStep(d, last)
		if ("ok" in step) return run.failed(step)
		if (step.status === "registered") return { ok: true }
		const stop = stopBefore(step.call, last, calls)
		if (stop) return run.failed(stop)
		run.movedPast(last, step.call)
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
 * replacement, once a read asks for the viewing key after it replaced the authorisation call (that key is then set,
 * if not necessarily by it). A read asking for the authorisation key says nothing of the viewing key.
 */
function progress() {
	let done: RunTx | undefined
	let latest: Mined | undefined
	return {
		mined(m: Mined) {
			latest = m
			if (!m.reverted && !m.replaced) done ??= { hash: m.hash, replaced: false }
		},
		// What a replacement under another hash did shows only once the next step has moved on.
		movedPast(last: Mined | undefined, next: RegistrationCall) {
			if (last && !last.reverted && last.fn === "setAuthPolicy" && next.function === "setViewingKey")
				done ??= { hash: last.hash, replaced: last.replaced }
		},
		failed(f: Failed): Failed {
			const named = { ...f, ...(done && done.hash !== f.txHash ? { done } : {}) }
			if (!latest || latest.hash === f.txHash || latest.hash === done?.hash) return named
			return { ...named, earlier: { hash: latest.hash, replaced: latest.replaced } }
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

/** The next step, read no earlier than `last`'s block; a read that fails once a call of this run mined names that call as unread. */
async function readStep(d: RegisterDeps, last: Mined | undefined): Promise<RegistrationStep | Failed> {
	try {
		return await d.session.registrationStep(last?.block)
	} catch (err) {
		const code = codeOf(err)
		if ((code === null || READ_FAILED.has(code)) && last)
			return { ok: false, code: succeeded(last) ? "MINED_UNREAD" : "REGISTRATION_UNREAD", txHash: last.hash }
		return { ok: false, code: code ?? "RPC_FAILED" }
	}
}

/**
 * A third call asked for, whichever, or the chain asking again for the call that just mined, stops the run. Either
 * needs a call of this run to have mined, so the stop always names one.
 */
function stopBefore(next: RegistrationCall, last: Mined | undefined, calls: number): Failed | null {
	if (!last) return null
	if (calls >= MAX_CALLS) return { ok: false, code: "REGISTRATION_STALLED", txHash: last.hash }
	if (last.fn !== next.function) return null
	if (last.replaced) return { ok: false, code: "REGISTRATION_REPLACED", txHash: last.hash }
	if (last.reverted) return { ok: false, code: "REVERTED", txHash: last.hash }
	// The chain asks again for the call that just succeeded: what is missing is the read, not the send.
	return { ok: false, code: "MINED_UNREAD", txHash: last.hash }
}
