import { useRef, useState } from "react"
import type { Hex } from "viem"
import { useApp } from "../../app/context"
import type { UiCode } from "../../data/errors"
import type { Stage } from "../../data/pending"
import type { Sent } from "../../data/ports"
import type { AztecAddress } from "../../data/stack-types"
import type { TxAction } from "../../data/tx"
import type { Fact } from "../../ui"
import type { SeriesStep, StepResult } from "./series"
import { detailOf, type Guard, guarded } from "./shared"
import { useDialogLife } from "./useDialogLife"

/** A send as fixed at the click: its transactions, to whom on Aztec if anyone, and what the dialog shows while it is out. */
export interface Series {
	steps: readonly SeriesStep[]
	recipient?: AztecAddress
	summary: readonly Fact[]
}

/** The actions a series runs: a send, or a one-amount unshield or private exit. */
export type SeriesAction = Extract<TxAction, "transferPrivate" | "unshield" | "exitPrivate">

/** `since`: when the current step started, for its elapsed time. */
export type SeriesState =
	| { kind: "idle" }
	| { kind: "sending"; series: Series; results: readonly StepResult[]; stage: Stage; since: number; waiting?: true }
	| { kind: "ended"; series: Series; results: readonly StepResult[] }

type Call = (step: SeriesStep, guard: Guard) => Promise<Sent>

/** `s` before its handoff, waiting for the page's next allow-list load or not. */
function waitingIn(s: Extract<SeriesState, { kind: "sending" }>, listLoad: boolean): SeriesState {
	const { waiting: _, ...rest } = s
	return listLoad ? { ...rest, stage: "preparing", waiting: true } : { ...rest, stage: "preparing" }
}

/** A series that ended on a step whose transaction the page may still land: `txHash` is that step's. */
type Unsettled = { series: Series; results: readonly StepResult[]; txHash: Hex }

/**
 * `s`, unless `u`'s step has landed since, on a Refresh or after its revert: then `u`'s series, ended with that step
 * landed, whatever start, stop or earlier reset came after it, as none of those could send while that step might land.
 */
function shown(s: SeriesState, u: Unsettled | null, landedLater: ReadonlyMap<Hex, boolean>): SeriesState {
	const read = s.kind === "sending" || u === null ? undefined : landedLater.get(u.txHash)
	if (u === null || read === undefined) return s
	const results = u.results.map(
		(r): StepResult => (r.kind === "failed" && r.txHash === u.txHash ? { kind: "landed", read, txHash: u.txHash } : r),
	)
	return { kind: "ended", series: u.series, results }
}

/**
 * Runs a series' transactions one at a time through the page's send lock, each as its own `run` of `action`,
 * and starts the next only after the last landed and its balances were read. Stop, before the wallet holds
 * the current one, ends the series there; closing the dialog stops it before the next wallet ask, while
 * one the wallet already holds goes on as any send does.
 */
export function useSendSeries(from: AztecAddress, action: SeriesAction = "transferPrivate") {
	const { tx } = useApp()
	const latest = useRef(tx)
	latest.current = tx
	const [state, setState] = useState<SeriesState>({ kind: "idle" })
	const { mounted, attempt, stopper, unwatch } = useDialogLife()
	// A Stop clicked before the render that shows the handoff still sees "preparing": these say whether the
	// wallet already holds the current step.
	const stepNo = useRef(0)
	const held = useRef(0)
	const unsettled = useRef<Unsettled | null>(null)
	const live = (n: number) => mounted.current && attempt.current === n

	async function step(n: number, series: Series, step: SeriesStep, signal: AbortSignal, call: Call): Promise<StepResult> {
		let txHash: Hex | undefined
		const id = ++stepNo.current
		const outcome = await latest.current.run(
			action,
			from,
			async (hooks) => {
				const sent = await call(step, (on) =>
					guarded(
						on,
						() => attempt.current === n,
						hooks,
						() => {
							held.current = id
						},
						{
							signal,
							waiting: (listLoad) => {
								// A wait comes before a handoff: the wallet holds nothing of this step, as after a retry, so Stop can end it.
								if (listLoad) held.current = 0
								if (live(n)) setState((s) => (s.kind === "sending" ? waitingIn(s, listLoad) : s))
							},
						},
					),
				)
				txHash = sent.txHash
				return sent
			},
			{
				amount: step.amount,
				changes: step.changes,
				signal,
				...(series.recipient ? { recipient: series.recipient } : {}),
				onStage: (stage) => live(n) && setState((s) => (s.kind === "sending" ? { ...s, stage } : s)),
			},
		)
		if (outcome.ok) return { kind: "landed", read: outcome.read, ...(txHash ? { txHash } : {}) }
		const hash = outcome.txHash ?? txHash
		return { kind: "failed", code: outcome.code, ...detailOf(outcome), ...(hash ? { txHash: hash } : {}) }
	}

	return {
		state: shown(state, unsettled.current, tx.landedLater),
		async start(series: Series, call: Call): Promise<void> {
			const n = ++attempt.current
			stopper.current = new AbortController()
			const { signal } = stopper.current
			const results: StepResult[] = []
			for (const s of series.steps) {
				setState({ kind: "sending", series, results: [...results], stage: "preparing", since: Date.now() })
				const r = await step(n, series, s, signal, call)
				if (!live(n)) return
				results.push(r)
				if (r.kind !== "landed" || !r.read) break
			}
			const last = results.at(-1)
			// A hash the page already landed is no later landing of this series.
			if (last?.kind === "failed" && last.txHash && latest.current.landedNow(last.txHash) === undefined) {
				unsettled.current = { series, results: [...results], txHash: last.txHash }
				unwatch.current?.()
				unwatch.current = latest.current.watchLanding(last.txHash)
			}
			setState({ kind: "ended", series, results })
		},
		/** The click could not bind the send to the connection: nothing was asked. */
		fail: (series: Series, code: UiCode) => setState({ kind: "ended", series, results: [{ kind: "failed", code }] }),
		/** Ends the send before the wallet holds its current transaction; with none landed, the form comes back. */
		stop() {
			if (state.kind !== "sending" || state.stage !== "preparing" || held.current === stepNo.current) return
			attempt.current++
			stopper.current?.abort()
			const { series, results } = state
			setState(results.length === 0 ? { kind: "idle" } : { kind: "ended", series, results: [...results, { kind: "stopped" }] })
		},
		reset() {
			// From the render the click saw: a reset over the landing it showed acts on that end, while one made
			// before it keeps the step, whose landing then replaces the amount taken into the form.
			if (unsettled.current && tx.landedLater.has(unsettled.current.txHash)) unsettled.current = null
			setState({ kind: "idle" })
		},
	}
}
