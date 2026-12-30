import type { BridgePick } from "@pp/bridge-core/batch"
import type { Hash } from "viem"
import { type RefObject, useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react"
import type { AztecAddress, BridgeRecordView, PoolNoteView } from "../data/stack-types"
import type { Refusal } from "../data/actions"
import {
	type Bridgeable,
	type BridgeDriver,
	createBridgeDriver,
	createOutstanding,
	type CheckInput,
	type Dispatch,
	type ShownContext,
	sendsFrom,
	shownOf,
} from "../data/bridge-driver"
import type { ClaimSet } from "../data/bridge-group"
import {
	type BatchPick,
	type BridgedPick,
	type BridgeEvent,
	type BridgeMachine,
	bridgeReducer,
	type Failure,
	initialBridge,
	offerFor,
	provesBridge,
	verifiedOf,
} from "../data/bridge-machine"
import { buildRefusal } from "../data/capabilities"
import { BridgeFailure, type UiCode } from "../data/errors"
import { pickActions } from "../data/model"
import type { Session } from "../data/ports"
import { type BridgeKey, bridgeKey } from "../data/receipt"
import type { SendLock } from "../data/send-lock"
import { screenMode } from "../data/screen"
import type { SignerVerdict } from "../data/signer-verdict"
import type { DataSource } from "../data/source"
import { type LiveStore, useLive } from "./live"
import { useWatchedSigner } from "./useSigner"

/**
 * What the bridge view is about: a note to bridge, the main form's amount, or a bridge read back after
 * a reload. From Submit on it is the snapshot a frozen screen renders, and nothing else.
 */
export interface BridgeSubject {
	/**
	 * The note; for a bridge read back, the spent note it came from, when the session still lists it;
	 * for the main form, the one note its selection picked, once its run has started.
	 */
	note: PoolNoteView | null
	/** Fixed at Submit, or the read-back record's amount. */
	amount: bigint | null
	/** Fixed at Submit, or the read-back record's; a resend keeps it, as the journal's intent must match. */
	recipient: string | null
	/**
	 * The Ethereum side the screen shows and its frozen sends bind, from the store the driver reads. A
	 * Submit takes it in the same task as the driver's own capture, before either awaits, so it is what
	 * the attempt freezes; a bridge read back takes it as it opens. Absent before any Submit.
	 */
	shown?: ShownContext
	/** The main form, where the page picks the notes. */
	main?: true
	/** The notes the main form's Submit picked, for their labels and a single resend. */
	picked?: readonly PoolNoteView[]
	/** The picks the main form's Submit showed, each from one of `picked`. */
	picks?: readonly BridgePick[]
}

/** What the main form showed before Submit: the selection's picks and the notes they came from. */
export interface Preview {
	picks: readonly BridgePick[]
	notes: readonly PoolNoteView[]
}

interface Deps {
	source: DataSource
	live: LiveStore
	session: Session | null
	claimRefusal(): Refusal | null
	/** The page's Aztec send lock, which its token sends take too. */
	sendLock: SendLock
	/** Why a claim into `recipient` waits for the page's other Aztec sends (`useTx`'s `claimBlocked`). */
	sendRefusal(recipient: AztecAddress): UiCode | null
	frame(): Promise<void>
	/** After a send or a claim settles, so the reads catch up. */
	settled(): void
}

/**
 * One driver per open session, all sharing the page's outstanding wallet requests, which outlive the
 * session that issued them. `claimRefusal` and `sendRefusal` are read at each check, so a new grant or
 * hold applies at once.
 */
function useDriver({ source, live, session, claimRefusal, sendLock, sendRefusal, frame }: Omit<Deps, "settled">) {
	const refused = useRef(claimRefusal)
	refused.current = claimRefusal
	const waits = useRef(sendRefusal)
	waits.current = sendRefusal
	const [outstanding] = useState(() => createOutstanding(sendLock))
	return useMemo(
		() =>
			session
				? createBridgeDriver({
						outstanding,
						session,
						deployment: source.deployment,
						timer: source.timer,
						frame,
						context: live.context,
						claimRefusal: () => refused.current(),
						sendRefusal: (recipient) => waits.current(recipient),
					})
				: null,
		[outstanding, session, source, live, frame],
	)
}

/**
 * The recipient check, remembering whom the run's latest one was asked for: that outlives the form,
 * which unmounts on Balances, and stops counting once a fresh run aborts the signal it was asked under.
 */
function usePreflight(driver: BridgeDriver | null, dispatch: Dispatch, run: RefObject<AbortController>) {
	const checked = useRef<{ recipient: string; signal: AbortSignal } | null>(null)
	const preflight = useCallback(
		(recipient: string) => {
			const { signal } = run.current
			checked.current = { recipient, signal }
			void driver?.preflight(recipient, dispatch, signal)
		},
		[driver, dispatch, run],
	)
	const checkedFor = useCallback(() => (checked.current && !checked.current.signal.aborted ? checked.current.recipient : null), [])
	return { preflight, checkedFor }
}

interface CheckDeps {
	driver: BridgeDriver | null
	dispatch: Dispatch
	settled(): void
	fresh(): AbortSignal
	run: RefObject<AbortController>
	subject: BridgeSubject | null
	/** The screen, for the bridge it holds verified, which only a reading of its fate moves (`CheckInput`). */
	machine: BridgeMachine
	setSubject(s: BridgeSubject): void
	shownNow(): ShownContext
}

/**
 * The stop of a note the pool shows unconfirmed, put on a fresh screen before its Check again or Send again runs,
 * so a refusal before that run starts lands as a notice beside it.
 */
const UNSEEN_STOP: BridgeEvent = {
	type: "failed",
	failure: { code: "UNCERTAIN", during: "preparing", offer: offerFor("UNCERTAIN", "preparing") },
}

/** Check again, which reads the journal and the chain and never proves or sends. */
function useCheck({ driver, dispatch, settled, fresh, run, subject, machine, setSubject, shownNow }: CheckDeps) {
	const look = useCallback(
		async (input: CheckInput, signal: AbortSignal) => {
			if (!driver) return
			const record = await driver.check(input, dispatch, signal)
			settled()
			if (record && !signal.aborted) await driver.follow(record, dispatch, signal)
		},
		[driver, dispatch, settled],
	)
	return {
		/** On the bridge on screen: its note, and the bridge it holds verified, or that bridge alone. */
		check: useCallback(async () => {
			const shown = machine.record ? (verifiedOf(machine, machine.record.id) ?? undefined) : undefined
			const signal = run.current.signal
			// With no record left, `recover` looks in the earlier attempt's account, which may not be the form's.
			const recipient = machine.failure?.intent?.recipient ?? subject?.recipient
			if (subject?.note && recipient !== null && recipient !== undefined)
				return look({ note: subject.note, recipient, ...(shown ? { shown } : {}) }, signal)
			if (shown) await look({ note: null, recipient: shown.recipient, shown }, signal)
		}, [machine, subject, look, run]),
		/** On a note the pool shows unconfirmed whose bridge the screen does not hold: opens it as the pool showed it, then reads. */
		recheck: useCallback(
			async (note: PoolNoteView, record: BridgeRecordView) => {
				const signal = fresh()
				setSubject({ note, amount: record.amount, recipient: record.recipient, shown: shownNow() })
				dispatch(UNSEEN_STOP)
				await look({ note, recipient: record.recipient }, signal)
			},
			[fresh, setSubject, dispatch, look, shownNow],
		),
	}
}

type Send = (
	note: PoolNoteView,
	amount: bigint,
	recipient: string,
	acceptUncertain: boolean,
	signal: AbortSignal,
	shown?: ShownContext,
	intent?: Failure["intent"],
) => Promise<void>

/** One note's Submit through the driver, then the reads catch up and the record is followed; `shown` binds a frozen screen's context. */
function useSend(driver: BridgeDriver | null, dispatch: Dispatch, settled: () => void): Send {
	return useCallback(
		async (note, amount, recipient, acceptUncertain, signal, shown, intent) => {
			if (!driver) return
			const record = await driver.submit({ note, amount, recipient }, dispatch, signal, {
				...(acceptUncertain ? { acceptUncertain: true } : {}),
				...(shown ? { shown } : {}),
				...(intent ? { intent } : {}),
			})
			settled()
			if (record && !signal.aborted) await driver.follow(record, dispatch, signal)
		},
		[driver, dispatch, settled],
	)
}

interface BatchDeps {
	driver: BridgeDriver | null
	dispatch: Dispatch
	machine: BridgeMachine
	subject: BridgeSubject | null
	setSubject(s: BridgeSubject): void
	run: RefObject<AbortController>
	fresh(): AbortSignal
	send: Send
	settled(): void
	/** Each pick's latest claim wait in this run, by note; `fresh` clears it, and Check again takes its pick out. */
	following: RefObject<Map<bigint, FollowWait>>
	setPicking(picking: boolean): void
	/** The context the driver would freeze now, from the store it reads. */
	shownNow(): ShownContext
}

/**
 * The main form's Submit, which freezes the subject first. The screen stays `picking` from the click
 * until the driver's first answer (a run's start, a refusal or a stop); the note joins the subject only
 * as a one-note run starts, so a refusal leaves none behind for a later Submit's picks to contradict.
 */
function useSubmitMain({ driver, dispatch, setSubject, run, settled, setPicking, shownNow }: BatchDeps) {
	return useCallback(
		async (amount: bigint, recipient: string, preview: Preview) => {
			const picked = preview.picks.flatMap((p) => preview.notes.filter((n) => n.commitment === p.note))
			const single = preview.picks.length === 1 ? (picked[0] ?? null) : null
			const subject: BridgeSubject = { note: null, amount, recipient, shown: shownNow(), main: true, picked, picks: preview.picks }
			setSubject(subject)
			const { signal } = run.current
			if (!driver) return
			setPicking(true)
			const started: Dispatch = (e) => {
				setPicking(false)
				if (single && e.type === "submit" && e.attempt.note === single.commitment) setSubject({ ...subject, note: single })
				dispatch(e)
			}
			const records = await driver.submitBatch({ amount, recipient, shown: preview.picks }, started, signal).finally(() => {
				if (!signal.aborted) setPicking(false)
			})
			settled()
			const [record] = records
			if (single && record && !signal.aborted) await driver.follow(record, dispatch, signal)
		},
		[driver, dispatch, run, setSubject, settled, setPicking, shownNow],
	)
}

/** One claim wait of a pick, for the bridge and receipt it showed; the object tells it from a later wait for the same. */
export interface FollowWait {
	readonly key: BridgeKey
}

/**
 * Waits on each pick a batch bridged once its run settles, and again whenever it shows a bridge and receipt other
 * than its latest wait's. A wait's answers reach a pick only while that wait is its latest and the pick still shows
 * what it waited on.
 */
export function useFollowBatch({
	driver,
	dispatch,
	machine,
	run,
	following,
}: Pick<BatchDeps, "driver" | "dispatch" | "machine" | "run" | "following">) {
	const batch = machine.batch
	const latest = useRef(batch)
	latest.current = batch
	useEffect(() => {
		if (!driver || !batch || batch.running) return
		const waiting = batch.picks.filter(
			(p): p is BridgedPick =>
				p.state === "bridged" &&
				p.claim === "waiting" &&
				p.record !== undefined &&
				following.current.get(p.note)?.key !== bridgeKey(p.record),
		)
		if (waiting.length === 0) return
		const waits = new Map(waiting.map((p): [bigint, FollowWait] => [p.note, { key: bridgeKey(p.record) }]))
		for (const [note, wait] of waits) following.current.set(note, wait)
		const stands = (note: bigint) => {
			const wait = waits.get(note)
			const now = latest.current?.picks.find((p) => p.note === note)?.record
			return wait !== undefined && following.current.get(note) === wait && now !== undefined && bridgeKey(now) === wait.key
		}
		const answers: Dispatch = (e) => {
			if (e.type !== "picks") return dispatch(e)
			const picks = e.picks.filter((u) => stands(u.note))
			if (picks.length > 0) dispatch({ ...e, picks })
		}
		void driver.followBatch(waiting, answers, run.current.signal, batch.readBack === true)
	}, [driver, dispatch, batch, run, following])
}

/** The main form's bridge and the actions on a batch's picks, each on the run that is current. */
function useBatch(deps: BatchDeps) {
	const { driver, dispatch, machine, subject, setSubject, run, fresh, send, settled, following } = deps
	const shown = subject?.shown
	useFollowBatch(deps)
	const batch = machine.batch
	const submitMain = useSubmitMain(deps)
	/** After `act` ends, the reads catch up; a pick it bridged is followed by `useFollowBatch`. */
	const onBatch = useCallback(
		async (act: (d: BridgeDriver, b: NonNullable<BridgeMachine["batch"]>, signal: AbortSignal) => Promise<unknown>) => {
			if (!driver || !batch) return
			await act(driver, batch, run.current.signal)
			settled()
		},
		[driver, batch, run, settled],
	)
	return {
		openMain: useCallback(() => {
			fresh()
			setSubject({ note: null, amount: null, recipient: null, main: true })
		}, [fresh, setSubject]),
		bridgeable: useCallback(
			(): Promise<Bridgeable> => driver?.bridgeable() ?? Promise.reject(new BridgeFailure("BRIDGE_UNAVAILABLE")),
			[driver],
		),
		submitMain,
		/** Send the rest: the settled batch's open picks, at their amounts, from the context the batch screen shows. */
		sendRest: useCallback(() => onBatch((d, b, signal) => d.sendRest(b, dispatch, signal, shown)), [onBatch, dispatch, shown]),
		/** Check again for one unconfirmed pick, or one whose wait failed, which `useFollowBatch` then waits on again; reads only. */
		checkPick: useCallback(
			(pick: BatchPick) => {
				following.current.delete(pick.note)
				return onBatch((d, b, signal) => d.checkPick(pick, pick.record?.recipient ?? b.recipient, dispatch, signal))
			},
			[onBatch, dispatch, following],
		),
		/** The next chunk of ready picks, in one Aztec transaction. */
		claimMain: useCallback(() => onBatch((d, b, signal) => d.claimBatch(b.picks, dispatch, signal)), [onBatch, dispatch]),
		/**
		 * Send again for one unconfirmed pick: today's single retry, with `acceptUncertain`, on its own
		 * screen, from the context the batch screen showed. It repeats the pick's record, at its own amount
		 * and Aztec account, as bridge-core repeats an uncertain attempt at no other; a pick with none, the run's.
		 * Nothing happens while a claim chunk is out, as its own screen would drop the claim's answer.
		 */
		retryPick: useCallback(
			async (pick: BatchPick) => {
				const note = subject?.picked?.find((n) => n.commitment === pick.note)
				if (!driver || !batch || !note || driver.claiming()) return
				const { amount, recipient } = pick.record ?? { amount: pick.amount, recipient: batch.recipient }
				const signal = fresh()
				setSubject({ note, amount, recipient, ...(shown ? { shown } : {}) })
				dispatch(UNSEEN_STOP)
				await send(note, amount, recipient, true, signal, shown)
			},
			[driver, batch, subject, fresh, setSubject, dispatch, send, shown],
		),
	}
}

interface HeldDeps {
	machine: BridgeMachine
	subject: BridgeSubject | null
	picking: boolean
	verdict: SignerVerdict | null
	/** Where its build refuses the claim, whatever the wallet, the screen offers nothing that sends. */
	source: DataSource
	/** The screen's own Check again. */
	check(): Promise<unknown>
	/** Opens a note as the pool showed it, then reads (`useCheck`'s `recheck`). */
	openAndCheck(note: PoolNoteView, record: BridgeRecordView): Promise<unknown>
	checkPick(pick: BatchPick): Promise<unknown>
}

/** The screen's mode, and what the pool's rows may do to a note whose bridge the screen holds verified (`verifiedOf`). */
function useHeld({ machine, subject, picking, verdict, source, check, openAndCheck, checkPick }: HeldDeps) {
	const buildRefused = buildRefusal("claim", source.deployment) !== undefined
	const screen = useMemo(
		() => screenMode(machine, subject, picking, verdict, buildRefused),
		[machine, subject, picking, verdict, buildRefused],
	)
	return {
		screen,
		/**
		 * Balances' Check again on a note the pool shows unconfirmed. A bridge the screen holds verified for it keeps
		 * that screen, a claim out on it included: the screen's own Check again runs where the screen offers one, and
		 * nothing else, so no read offers Claim before it decides. Any other note opens as the pool showed it.
		 */
		recheck: useCallback(
			async (note: PoolNoteView, record: BridgeRecordView) => {
				const held = verifiedOf(machine, record.id)
				if (held === null) return openAndCheck(note, record)
				if (held === machine.record) return screen.actions.includes("check") ? check() : undefined
				const pick = machine.batch?.picks.find((p) => provesBridge(p) && p.record.id === record.id)
				return pick && pickActions(pick).includes("check") ? checkPick(pick) : undefined
			},
			[machine, screen, openAndCheck, check, checkPick],
		),
		/**
		 * Whether the screen holds verified a bridge of the note whose nullifier is `nullifier` (`PoolState.nullifiers`):
		 * the single screen's record, with or without its note on screen, or a batch pick that proves it. While it does,
		 * nothing read of the note alone starts another bridge of it.
		 */
		holds: useCallback(
			(nullifier: bigint | undefined) =>
				nullifier !== undefined &&
				((machine.record?.nullifier === nullifier && verifiedOf(machine, machine.record.id) !== null) ||
					machine.batch?.picks.some((p) => provesBridge(p) && p.record.nullifier === nullifier) === true),
			[machine],
		),
	}
}

interface SingleDeps {
	dispatch: Dispatch
	/** Its stop's earlier attempt (`Failure.intent`), whose own amount and account a Send again repeats. */
	machine: BridgeMachine
	subject: BridgeSubject | null
	setSubject(s: BridgeSubject): void
	run: RefObject<AbortController>
	fresh(): AbortSignal
	send: Send
	shownNow(): ShownContext
	/** Whether the page sends from a context its screen showed. */
	bound(shown: ShownContext): boolean
}

/** One note's sends: a live Submit and a pool Send again take the context at the click; a frozen resend binds the subject's. */
function useSingle({ dispatch, machine, subject, setSubject, run, fresh, send, shownNow, bound }: SingleDeps) {
	const intent = machine.failure?.intent
	return {
		/** The live per-note form's Submit: the context is taken at the click, as the driver freezes it. */
		submit: useCallback(
			async (amount: bigint, recipient: string) => {
				const note = subject?.note
				if (!note) return
				setSubject({ note, amount, recipient, shown: shownNow() })
				await send(note, amount, recipient, false, run.current.signal)
			},
			[subject, setSubject, send, run, shownNow],
		),
		/**
		 * A frozen stop's Send again, Prove again or Try again: the subject's note, amount and recipient, or, for a Send
		 * again of a stop naming an earlier attempt, that attempt's amount and recipient, which bridge-core repeats at no
		 * other; the subject keeps what the form froze. It binds the context the screen shows, which stays as it was. A
		 * screen opened from a context the page refused (the wrong network, the owner's account, none) binds nothing:
		 * following its notice is not a wallet change, so the press takes the wallet as it stands.
		 */
		resend: useCallback(
			async (acceptUncertain: boolean) => {
				const s = subject
				if (!s?.note || s.amount === null || s.recipient === null) return
				const shown = s.shown && !bound(s.shown) ? shownNow() : s.shown
				const repeats = acceptUncertain ? intent : undefined
				const { amount, recipient } = repeats ?? { amount: s.amount, recipient: s.recipient }
				if (shown !== s.shown) setSubject({ ...s, shown })
				await send(s.note, amount, recipient, acceptUncertain, run.current.signal, shown, repeats)
			},
			[subject, setSubject, send, run, shownNow, bound, intent],
		),
		/** Sends a bridge the page could not confirm again, with `acceptUncertain`. */
		retry: useCallback(
			async (note: PoolNoteView, record: BridgeRecordView) => {
				const signal = fresh()
				setSubject({ note, amount: record.amount, recipient: record.recipient, shown: shownNow() })
				dispatch(UNSEEN_STOP)
				await send(note, record.amount, record.recipient, true, signal)
			},
			[fresh, setSubject, dispatch, send, shownNow],
		),
	}
}

/**
 * One bridge on screen at a time: the pure machine in a reducer and one driver per open session. A
 * new session, a new subject or an unmount aborts what is running; the driver's own checks decide
 * whether anything is sent.
 */
export function useBridgeFlow({ settled, ...deps }: Deps) {
	const [machine, dispatch] = useReducer(bridgeReducer, initialBridge)
	const [subject, setSubject] = useState<BridgeSubject | null>(null)
	const [picking, setPicking] = useState(false)
	const run = useRef(new AbortController())
	const following = useRef(new Map<bigint, FollowWait>())
	const driver = useDriver(deps)
	const { preflight, checkedFor } = usePreflight(driver, dispatch, run)
	// The driver's `context` is this same `live.context` (`useDriver`).
	const { live, sendLock, source } = deps
	const { verdict } = useWatchedSigner(source.signer)
	const shownNow = useCallback(() => shownOf(live.context()), [live])
	const bound = useCallback((shown: ShownContext) => sendsFrom(shown, source.deployment.chainId), [source])
	// Re-renders on a wallet change, so a stop that binds nothing shows the wallet its next press takes.
	useLive(live)
	const holder = useSyncExternalStore(sendLock.subscribe, sendLock.holder)
	const fresh = useCallback(() => {
		run.current.abort()
		run.current = new AbortController()
		following.current.clear()
		setPicking(false)
		dispatch({ type: "reset" })
		return run.current.signal
	}, [])

	// biome-ignore lint/correctness/useExhaustiveDependencies: a new driver means a new session, which ends the flow.
	useEffect(() => {
		fresh()
		setSubject(null)
		return () => run.current.abort()
	}, [driver, fresh])

	const open = useCallback(
		(note: PoolNoteView) => {
			fresh()
			setSubject({ note, amount: null, recipient: null })
		},
		[fresh],
	)

	/**
	 * `claimSet`'s bridges on a fresh screen as one batch, whose claim chunks carry them together. Ignored
	 * while a claim chunk of the page is out, read now, as the screen that would hold its answer can lag it.
	 */
	const readBack = useCallback(
		(set: ClaimSet) => {
			if (driver?.claiming()) return
			fresh()
			dispatch({ type: "read-back", recipient: set.recipient, picks: set.picks })
			setSubject({ note: null, amount: null, recipient: set.recipient, shown: shownNow(), main: true, picked: set.notes })
		},
		[driver, fresh, shownNow],
	)

	const resume = useCallback(
		(record: BridgeRecordView, note: PoolNoteView | null) => {
			const signal = fresh()
			dispatch({ type: "record", record })
			setSubject({ note, amount: record.amount, recipient: record.recipient, shown: shownNow() })
			void driver?.follow(record, dispatch, signal)
		},
		[driver, fresh, shownNow],
	)

	const send = useSend(driver, dispatch, settled)
	const { submit, resend, retry } = useSingle({ dispatch, machine, subject, setSubject, run, fresh, send, shownNow, bound })
	const { check, recheck: openAndCheck } = useCheck({ driver, dispatch, settled, fresh, run, subject, machine, setSubject, shownNow })
	const batch = useBatch({ driver, dispatch, machine, subject, setSubject, run, fresh, send, settled, following, setPicking, shownNow })
	const held = useHeld({ machine, subject, picking, verdict, source, check, openAndCheck, checkPick: batch.checkPick })

	const claim = useCallback(async () => {
		if (!driver || !machine.record) return
		await driver.claim(machine.record, dispatch, run.current.signal)
		settled()
	}, [driver, machine.record, settled])

	return {
		...batch,
		machine,
		/** As screens show it: a stop opened from a context the page refused shows the wallet as it stands. */
		subject: subject?.shown && !bound(subject.shown) ? { ...subject, shown: shownNow() } : subject,
		...held,
		/** The main form's Submit is reading the notes to pick, while the machine still reads idle. */
		picking,
		/** A claim of this page holds its Aztec send, even one whose screen a sign-out closed. */
		claimHeld: holder === "claim",
		open,
		resume,
		readBack,
		submit,
		resend,
		retry,
		check,
		claim,
		preflight,
		checkedFor,
		invalidate: useCallback(() => dispatch({ type: "invalidate" }), []),
		/** Back to a fresh form for the same note. */
		restart: useCallback(() => void fresh(), [fresh]),
		close: useCallback(() => {
			fresh()
			setSubject(null)
		}, [fresh]),
		hold: useCallback((...held: Parameters<BridgeDriver["hold"]>) => driver?.hold(...held), [driver]),
		submitting: useCallback((): ReadonlySet<bigint> => driver?.submitting() ?? new Set(), [driver]),
		wentThrough: useCallback((): ReadonlyMap<bigint, Hash | undefined> => driver?.wentThrough() ?? new Map(), [driver]),
	}
}

export type BridgeFlow = ReturnType<typeof useBridgeFlow>
