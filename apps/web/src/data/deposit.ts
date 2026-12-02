/**
 * A deposit from the signed-in owner: proved first, which needs no wallet, then each step of the intent
 * in order, every one behind a handoff bound to the context the user confirmed in and to the open
 * session. The run stops at the first step that does not end done, and nothing is ever resent on its
 * own: a step that may have gone out stops it as uncertain.
 */
import { type Address, type Hash, isAddressEqual } from "viem"
import { codeOf, isWalletRefusal, type UiCode } from "./errors"
import type { DepositIntent, DepositPort, DepositQuote } from "./ports"
import { bindOwnerSend, type SendContext } from "./sends"

export interface DepositDeps {
	port: Pick<DepositPort, "prepare" | "run">
	owner: Address
	/** `owner` is the signed-in owner, `null` once its session closes. */
	live: () => SendContext & { readonly owner: Address | null }
	chainId: number
	/** Whether the run may still ask the wallet; once false, the next handoff refuses. */
	current?: () => boolean
}

export type DepositEvent =
	| { kind: "prepared"; intent: DepositIntent }
	/** Step `index` passed its handoff: the wallet is being asked, so the step may go out from here on. */
	| { kind: "asked"; index: number }
	| { kind: "done"; index: number; txHash: Hash }

/** `at`: the step it stopped at, absent when proving refused; `uncertain`: that step may have gone out. */
export type DepositResult = { ok: true; txHash: Hash } | { ok: false; code: UiCode; at?: number; txHash?: Hash; uncertain?: true }

type Failed = Extract<DepositResult, { ok: false }>

function precheck(d: DepositDeps, now: SendContext): Failed | null {
	if (now.account === null || !isAddressEqual(now.account, d.owner)) return { ok: false, code: "DEPOSIT_FROM_OWNER" }
	if (now.chainId !== d.chainId) return { ok: false, code: "CHAIN_MISMATCH" }
	return null
}

/** A refusal `run` threw: the handoff's own, the wallet's no, or a coded one; nothing was sent for any. */
function refusalCode(err: unknown, refused: boolean): UiCode {
	if (refused) return "CONTEXT_CHANGED"
	if (isWalletRefusal(err)) return "WALLET_REJECTED"
	return codeOf(err) ?? "NOT_SENT"
}

/** The owner's bound handoff, which also refuses once the run is no longer `current`. */
function stoppable(d: DepositDeps, demo: boolean): ReturnType<typeof bindOwnerSend> {
	const bound = bindOwnerSend(d.live, d.owner, d.chainId, demo)
	let stopped = false
	return {
		handoff() {
			stopped = d.current?.() === false
			if (stopped) throw new Error("the deposit was stopped")
			bound.handoff()
		},
		refused: () => stopped || bound.refused(),
	}
}

/** Whether the intent takes and mints what the user reviewed: a fee or balance moved since leaves either changed. */
function asReviewed(intent: DepositIntent, reviewed: Pick<DepositQuote, "debit" | "shortfall">): boolean {
	const minted = intent.steps.find((s) => s.kind === "mint")?.amount ?? 0n
	return intent.debit === reviewed.debit && minted === reviewed.shortfall
}

/** Proves the reviewed deposit, then sends its steps one at a time, reporting each through `on`. */
export async function runDeposit(
	d: DepositDeps,
	reviewed: Pick<DepositQuote, "value" | "debit" | "shortfall">,
	on: (e: DepositEvent) => void,
): Promise<DepositResult> {
	const now = d.live()
	const refused = precheck(d, now)
	if (refused) return refused
	let intent: DepositIntent
	try {
		intent = await d.port.prepare(reviewed.value)
	} catch (err) {
		return { ok: false, code: codeOf(err) ?? "PROVE_FAILED" }
	}
	if (!asReviewed(intent, reviewed)) return { ok: false, code: "DEPOSIT_QUOTE_CHANGED" }
	on({ kind: "prepared", intent })
	const bound = stoppable(d, now.demo ?? false)
	let last: Hash | undefined
	for (const [index, step] of intent.steps.entries()) {
		const handoff = () => {
			bound.handoff()
			on({ kind: "asked", index })
		}
		const out = await d.port.run(intent.id, step.id, handoff).catch((err: unknown) => refusalCode(err, bound.refused()))
		if (typeof out === "string") return { ok: false, code: out, at: index }
		if (out.status === "uncertain") return { ok: false, code: "DEPOSIT_UNCERTAIN", at: index, uncertain: true, ...txOf(out) }
		if (out.status === "failed") return { ok: false, code: out.code, at: index, txHash: out.txHash }
		last = out.txHash
		on({ kind: "done", index, txHash: out.txHash })
	}
	return last === undefined ? { ok: false, code: "DEPOSIT_CHECK_FAILED" } : { ok: true, txHash: last }
}

const txOf = (o: { txHash?: Hash }) => (o.txHash ? { txHash: o.txHash } : {})
