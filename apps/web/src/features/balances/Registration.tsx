/**
 * The pool's keystore step after sign-in. Until the keystore holds both of the owner's keys, it stands
 * in for the note list: senders cannot encrypt to the owner, or its spends have no keystore leaf.
 * Notes this client already found under its own viewing key still count in the total above it.
 */
import { onlineManager, useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query"
import { type ReactNode, useCallback, useSyncExternalStore } from "react"
import { isAddressEqual } from "viem"
import { useApp, usePageMessage } from "../../app/context"
import { useLive } from "../../app/live"
import { REGISTRATION_KEY } from "../../app/queries"
import { BridgeFailure, codeOf, messageOf, NothingSent, type UiCode } from "../../data/errors"
import type { Session } from "../../data/ports"
import { type RegisterDeps, type RegisterResult, type RunTx, registerOwner } from "../../data/register"
import type { RegistrationCall, RegistrationStep } from "../../data/stack-types"
import { ActionButton, Callout, shortHex } from "../../ui"
import { SwitchNetwork } from "../connect/SwitchNetwork"

type Failed = Extract<RegisterResult, { ok: false }>

const CHECK_FIRST = "Check again before registering again: a repeated first step fails on Ethereum and still costs gas."

/** Where the page's sentence for a code speaks of a bridge, registration says what it means for the keystore. */
export const REGISTER_MESSAGES: Partial<Record<UiCode, string>> = {
	UNCERTAIN: `This page could not confirm whether your wallet sent the registration. ${CHECK_FIRST}`,
	TX_UNCONFIRMED: `Your wallet sent the registration, but the page could not read whether it landed. ${CHECK_FIRST}`,
	REVERTED: "The registration reverted on Ethereum and set nothing. Check again: another tab may have registered this account first.",
	MINED_UNREAD: "The registration mined, but the page's next read of the keystore did not show it. Wait a moment, then check again.",
	// These name the call they refused, not the run, which may have sent an earlier one.
	WALLET_REJECTED: "Your wallet declined this registration call, so it was not sent.",
	CONTEXT_CHANGED: "Your wallet changed before this registration call, so it was not sent.",
	KEYSTORE_MISMATCH:
		"The pool on chain reads another keystore than this app's deployment, so the page sent no further registration call. Reload the page.",
}

/**
 * The gate's sentences for a read of the step that failed or that the keystore refused, where the page's own would say
 * this step sent nothing: a read knows nothing of what any run sent, and one may be out beside it.
 */
export const READ_SENTENCES: Partial<Record<UiCode, string>> = {
	KEYSTORE_MISMATCH: "The pool on chain reads another keystore than this app's deployment. Reload the page.",
	RPC_FAILED: "A network request failed.",
	RPC_INCONSISTENT: "The network gave inconsistent answers. Wait a moment, then reload.",
	DEPLOYMENT_MISMATCH: "The bridge on chain does not match this app's deployment. Reload the page.",
}

/** The refusals of a read that stand over any step read before them. */
const REFUSALS: ReadonlySet<UiCode> = new Set(["KEYSTORE_MISMATCH", "KEYS_REGISTERED_ELSEWHERE"])

/** Why Register waits while the step on screen is one a later read failed to confirm. */
const READ_FIRST = "Check again first: the last read of your registration failed."

/** Why Register waits after a run stopped, until a read of the step started after it lands. */
const REREADING = "Reading your registration again first."

/** `REREADING` while that read waits for the browser to be online. */
const REREAD_OFFLINE = "You are offline. The page reads your registration again once you are back online."

const UNCONFIRMED: ReadonlySet<UiCode> = new Set([
	"UNCERTAIN",
	"TX_UNCONFIRMED",
	"MINED_UNREAD",
	"REGISTRATION_UNREAD",
	"REGISTRATION_STALLED",
	"RPC_INCONSISTENT",
	"REVERTED",
])

const replacedLine = (hash: RunTx["hash"]): string =>
	`Your wallet replaced an earlier call of this registration with a transaction that mined on Ethereum: ${shortHex(hash)}.`

const earlierLine = (e: RunTx): string =>
	e.replaced ? replacedLine(e.hash) : `An earlier call of this registration mined on Ethereum: ${shortHex(e.hash)}.`

/** A replacement only mined; the later read found the key set, by it or by another transaction. */
const doneLine = (d: RunTx): string =>
	d.replaced
		? `${replacedLine(d.hash)} A later read found that call's key set.`
		: `An earlier transaction of this registration mined, and its key was set: ${shortHex(d.hash)}.`

/**
 * `quiet` leaves out the code's sentence, for a refusal something current on screen already answers; `checks` offers
 * Check again, which reads the step and sends nothing; `later`, a later run's stop that sent nothing.
 */
function RegisterFailed({
	failed,
	quiet,
	checks,
	later,
	onCheck,
}: {
	failed: Failed
	quiet: boolean
	checks: boolean
	later?: Failed | undefined
	onCheck(): void
}) {
	const say = usePageMessage()
	return (
		<div className="mt-2 grid gap-1" role="alert" data-testid="register-failed" data-code={failed.code}>
			{quiet ? null : <p>{REGISTER_MESSAGES[failed.code] ?? say(failed.code)}</p>}
			{later ? (
				<p>Registering again sent nothing. {READ_SENTENCES[later.code] ?? REGISTER_MESSAGES[later.code] ?? say(later.code)}</p>
			) : null}
			{failed.done ? (
				<p className="text-xs" title={failed.done.hash}>
					{doneLine(failed.done)}
				</p>
			) : null}
			{failed.earlier ? (
				<p className="text-xs" title={failed.earlier.hash}>
					{earlierLine(failed.earlier)}
				</p>
			) : null}
			{failed.txHash ? (
				<p className="font-mono text-xs" title={failed.txHash}>
					Transaction {shortHex(failed.txHash)}
				</p>
			) : null}
			{checks ? (
				<div>
					<ActionButton onClick={onCheck}>Check again</ActionButton>
				</div>
			) : null}
		</div>
	)
}

/**
 * The owner's ETH as last read at a block no earlier than `after`: `wei`, `undefined` until such a read stands, which a
 * failed read clears, leaving the send to decide; `read`, whether such a read stood, which answers a refusal for no ETH
 * at `after` for good. A read of none is read again at the app's poll, so funding the owner opens Register without a
 * reload.
 */
function useEthBalance(session: Session, after: bigint | undefined): { wei: bigint | undefined; read: boolean } {
	const poll = useQueryClient().getDefaultOptions().queries?.refetchInterval
	const eth = useQuery({
		queryKey: [REGISTRATION_KEY, "eth", session.owner, after?.toString() ?? null],
		queryFn: async () => (await session.ethBalance(after)).wei,
		refetchInterval: (q) => (typeof poll === "number" && q.state.data === 0n ? poll : false),
	})
	return { wei: eth.isSuccess ? eth.data : undefined, read: eth.data !== undefined }
}

/** Why the owner cannot register from here now, or `undefined`. */
function useRegisterBlock(session: Session, busy: boolean, eth: bigint | undefined): string | undefined {
	const { source, live } = useApp()
	const { account, chainId } = useLive(live)
	if (busy) return "A registration is under way; your Ethereum wallet asks before each transaction."
	if (account === null || !isAddressEqual(account, session.owner)) return messageOf("REGISTER_FROM_OWNER")
	if (chainId !== source.deployment.chainId) return messageOf("CHAIN_MISMATCH")
	if (eth === 0n) return messageOf("REGISTER_NO_ETH")
	return undefined
}

const runKey = (session: Session) => [REGISTRATION_KEY, "run", session.owner]
const stepKey = (session: Session) => [REGISTRATION_KEY, session.owner]

/**
 * Filled in as the run goes: `decided`, the start number of its last read of the step, the one behind its answer;
 * `after`, the last read of the step started by its settle.
 */
type RunReads = { decided?: number; after?: number }

/** Numbers each read of the step as it starts, the page's and its runs' alike, so answers can be ordered by it. */
let readsStarted = 0

/**
 * The session, with each of the run's reads of the step numbered as it starts. At the wallet handoff, a refusal from a
 * gate read started after the run's own stops the call, which may set a key another client registered, and the call
 * ends as `NothingSent` over that refusal; the chain can still change after this check. `gate` is the page's cached
 * answer, which the page keeps while the gate is mounted and for five minutes after, so a run that outlives both
 * goes on its own reads.
 */
function numbered(session: Session, reads: RunReads, gate: () => Read | undefined): RegisterDeps["session"] {
	return {
		owner: session.owner,
		registrationStep: (after) => {
			reads.decided = ++readsStarted
			return session.registrationStep(after)
		},
		sendRegistration: (call, handoff) => {
			// The wallet layer reports any throw from the handoff as the wallet's no, so the refusal is kept here.
			let refused: UiCode | null = null
			return session
				.sendRegistration(call, () => {
					const newer = gate()
					if (newer?.status === "refused" && newer.seq > (reads.decided ?? 0)) {
						refused = newer.code
						throw new BridgeFailure(newer.code)
					}
					handoff()
				})
				.catch((err: unknown) => {
					throw refused !== null ? new NothingSent(new BridgeFailure(refused)) : err
				})
		},
		registrationReceipt: (hash) => session.registrationReceipt(hash),
		ethBalance: (after) => session.ethBalance(after),
	}
}

/** A stop as it stands: `later`, the stop of a later run that sent nothing and named no transaction. */
type Stop = Failed & { later?: Failed }

/** Whether a stop says a call of its run went out or may have: one the page could not confirm, or one it names. */
const namesSend = (f: Failed): boolean => f.code === "UNCERTAIN" || f.txHash !== undefined || namesTx(f)

/**
 * The stops about a call of their run that is still unresolved: it may be out, or its effect went unread. Each speaks of
 * that call and offers Check again first; none is a refusal a later read answers (no ETH, the keystore's), nor a revert
 * or a replacement whose next read already asked for the call again.
 */
const UNRESOLVED: ReadonlySet<UiCode> = new Set([
	"UNCERTAIN",
	"TX_UNCONFIRMED",
	"MINED_UNREAD",
	"REGISTRATION_UNREAD",
	"REGISTRATION_STALLED",
])

type RunState = { status: string; data?: unknown; error?: unknown }

/**
 * The page's runs as their stops stand, oldest first, `undefined` while the last one runs. As exits' `afterRetry`
 * folds retries: a run whose stop sent nothing and names no transaction leaves standing an earlier stop about a call
 * still unresolved (`UNRESOLVED`), its own stop beside it; a run that threw says nothing of what it sent, so it stands
 * alone.
 */
function standing(runs: readonly RunState[]): { ok: true } | Stop | undefined {
	const last = runs.at(-1)?.status
	if (last !== "success" && last !== "error") return undefined
	let kept: { ok: true } | Stop | undefined
	for (const m of runs) {
		if (m.status !== "success" && m.status !== "error") continue
		const r: RegisterResult = m.status === "success" ? (m.data as RegisterResult) : { ok: false, code: codeOf(m.error) ?? "UNKNOWN" }
		const sentNothing = m.status === "success" && !r.ok && !namesSend(r)
		kept = kept && !kept.ok && UNRESOLVED.has(kept.code) && sentNothing && !r.ok ? { ...kept, later: r } : r
	}
	return kept
}

/** The page's registration outcome as it stands, kept in the mutation cache until a reload. */
function useLastRun(session: Session): { ok: true } | Stop | undefined {
	return standing(useMutationState({ filters: { mutationKey: runKey(session) }, select: (m) => m.state }))
}

/** Whether this page registered the owner since it loaded. */
export function useRegisteredHere(session: Session): boolean {
	return useLastRun(session)?.ok === true
}

/** A run's conclusive answer, which the gate shows until a read after it answers otherwise. */
function answerOf(result: RegisterResult | undefined): Answer | null {
	if (result?.ok) return { status: "registered" }
	return result && REFUSALS.has(result.code) ? { status: "refused", code: result.code } : null
}

/** The page's last run's conclusive answer, numbered as the run's read behind it started. */
function useRunAnswer(session: Session): Read | undefined {
	const last = useMutationState({ filters: { mutationKey: runKey(session) }, select: (m) => m.state }).at(-1)
	const answer = last?.status === "success" ? answerOf(last.data as RegisterResult) : null
	const decided = (last?.variables as RunReads | undefined)?.decided
	return answer && decided !== undefined ? { ...answer, seq: decided } : undefined
}

/**
 * The run lives in the page's mutation cache, not in this step: leaving Balances while the wallet holds
 * a call keeps Register blocked when it shows again, and keeps the run's outcome. `read`: the start number of the
 * read behind the step on screen.
 */
function useRegisterRun(session: Session, read: number) {
	const { source, live, refreshAfterTx } = useApp()
	const client = useQueryClient()
	const mutationKey = runKey(session)
	const run = useMutation({
		mutationKey,
		// Starts at once, never on the browser's online flag: a run paused offline would leave Register blocked on a
		// wallet never asked, then open the wallet by itself once the network returns. Offline, its first read fails.
		networkMode: "always",
		mutationFn: (reads: RunReads) =>
			registerOwner({
				session: numbered(session, reads, () => client.getQueryData<Read>(stepKey(session))),
				live: live.walletContext,
				chainId: source.deployment.chainId,
			}),
		onSettled: (_data, _error, reads) => {
			reads.after = readsStarted
			// Drops every read of the step still out, one left behind on another page included, so the refresh reads anew:
			// a refetch would join a first read still out, and an inactive query's read lands on its own.
			void client.cancelQueries({ queryKey: stepKey(session) })
			refreshAfterTx()
		},
		// The outcome outlives every observer until a reload: once registered, the step that observed it is gone.
		gcTime: Number.POSITIVE_INFINITY,
	})
	const busy = useIsMutating({ mutationKey }) > 0
	const runs = useMutationState({ filters: { mutationKey }, select: (m) => m.state })
	const latest = runs.at(-1)
	const result = standing(runs)
	const failed: Stop | undefined = result?.ok === false ? result : undefined
	const after = (latest?.variables as RunReads | undefined)?.after
	// A settled run leaves the step on screen from before it until a read started after it lands.
	const rereading = !busy && after !== undefined && read <= after
	const register = () => {
		// A second click can land before the page renders the first run as busy.
		if (client.isMutating({ mutationKey }) === 0) run.mutate({})
	}
	return { register, busy, failed, rereading }
}

/** Whether a stop names an earlier transaction of its run, which no later read accounts for. */
const namesTx = (f: Failed): boolean => f.done !== undefined || f.earlier !== undefined

/** Whether a later read answered a refusal: for no ETH, a balance read from its block on; for the keystore, a step read started after the run. */
const answeredBy = (f: Failed, read: { eth: boolean; step: boolean }): boolean =>
	(f.code === "REGISTER_NO_ETH" && read.eth) || (REFUSALS.has(f.code) && read.step)

/**
 * The calls the step on screen sends; an unconfirmed step is only the last one read, so it names no count. The viewing
 * key can already be set while the authorisation key is not, so the first step may need only one.
 */
const callsOf = (next: RegistrationCall["function"], unconfirmed: boolean): string =>
	unconfirmed
		? "the Ethereum transactions it still needs"
		: next === "setAuthPolicy"
			? "up to two Ethereum transactions"
			: "one more Ethereum transaction"

function KeystoreLine({ owner, next, unconfirmed }: { owner: Session["owner"]; next: RegistrationCall["function"]; unconfirmed: boolean }) {
	return (
		<p>
			{unconfirmed ? "When last read, the pool's keystore did not hold" : "The pool's keystore does not hold"} both of{" "}
			{shortHex(owner)}'s keys yet: the key that authorises your spends, and the key senders encrypt your notes to. Registering sends{" "}
			{callsOf(next, unconfirmed)} from that account, paid in its ETH.
		</p>
	)
}

/**
 * A failed re-read of the step; `checks` when a stop on screen already offers Check again, `same` when that stop
 * already says this code's sentence.
 */
function ReadFailed({ code, checks, same, onCheck }: { code: UiCode; checks: boolean; same: boolean; onCheck(): void }) {
	const say = usePageMessage()
	return (
		<div className="grid gap-1 text-xs" role="status" data-testid="register-read-failed">
			<p>
				{same
					? "Reading your registration again failed too."
					: `Reading your registration again failed. ${READ_SENTENCES[code] ?? say(code)}`}
			</p>
			{checks ? null : (
				<div>
					<ActionButton onClick={onCheck}>Check again</ActionButton>
				</div>
			)}
		</div>
	)
}

/**
 * `readFailed`: the code of a read of the step that failed after an earlier one stood; the step shown is that earlier
 * one. `read`: the start number of the read behind `next`.
 */
/**
 * The run's stop as the step shows it. A later read answers a refusal, which then leaves only the transactions it
 * names: for no ETH, a balance read from its block on (`read.eth`); for the keystore, a step read started after the run
 * (`read.step`).
 */
function stopView(f: Stop | undefined, busy: boolean, read: { eth: boolean; step: boolean }, readFailed: UiCode | null) {
	const quiet = f !== undefined && answeredBy(f, read)
	const shown = f && !busy && !(quiet && !namesTx(f)) ? f : undefined
	const later = shown?.later && !answeredBy(shown.later, read) ? shown.later : undefined
	const checks = shown !== undefined && (UNCONFIRMED.has(shown.code) || readFailed !== null)
	return { quiet, shown, later, checks }
}

/** Why Register waits for a read of the step: `offline`, that read is paused with the browser offline. */
const readBlock = (readFailed: UiCode | null, rereading: boolean, offline: boolean): string | undefined =>
	readFailed ? READ_FIRST : rereading ? (offline ? REREAD_OFFLINE : REREADING) : undefined

function RegisterStep({
	session,
	next,
	read,
	readFailed,
	paused,
	onCheck,
}: {
	session: Session
	next: RegistrationCall["function"]
	read: number
	readFailed: UiCode | null
	paused: boolean
	onCheck(): void
}) {
	const { register, busy, failed, rereading } = useRegisterRun(session, read)
	// A read also pauses its retry while the tab is hidden, online: only the online flag says offline.
	const online = useSyncExternalStore(onlineManager.subscribe.bind(onlineManager), () => onlineManager.isOnline())
	// The no-ETH refusal is the latest run's, whether its stop stands alone or beside an earlier one.
	const own = failed?.later ?? failed
	const refusedAt = own?.code === "REGISTER_NO_ETH" ? own.at : undefined
	// After a refusal for no ETH, only a read from its block on speaks for the balance; an older one may predate it.
	const eth = useEthBalance(session, refusedAt)
	// No send rests on a step that a later read failed, or has yet, to confirm.
	const block = useRegisterBlock(session, busy, eth.wei) ?? readBlock(readFailed, rereading, paused && !online)
	const unconfirmed = readFailed !== null || rereading
	const answered = { eth: refusedAt !== undefined && eth.read, step: !rereading }
	const { quiet, shown, later, checks } = stopView(failed, busy, answered, readFailed)
	return (
		<Callout tone="attn" title="Register with the pool" role="status">
			<div data-testid="register-step" data-next={next} className="grid gap-2">
				<KeystoreLine owner={session.owner} next={next} unconfirmed={unconfirmed} />
				<div className="flex flex-wrap items-start gap-2">
					<ActionButton variant="primary" disabledReason={block} onClick={register}>
						Register
					</ActionButton>
					<SwitchNetwork variant="secondary" />
				</div>
				{shown ? <RegisterFailed failed={shown} quiet={quiet} checks={checks} later={later} onCheck={onCheck} /> : null}
				{readFailed ? (
					<ReadFailed
						code={readFailed}
						checks={checks}
						same={(!quiet && shown?.code === readFailed) || later?.code === readFailed}
						onCheck={onCheck}
					/>
				) : null}
			</div>
		</Callout>
	)
}

/** The step, or a refusal, which stands as an answer until a later read answers otherwise. */
type Answer = RegistrationStep | { status: "refused"; code: UiCode }

/** An answer numbered as its read started, a run's own answer as the run's read behind it started. */
type Read = Answer & { seq: number }

/** The start number of each failed read of the step, by its error. */
const failedAt = new WeakMap<object, number>()

/** The gate's query of the step. */
const stepQuery = (session: Session) => ({
	queryKey: stepKey(session),
	queryFn: (): Promise<Read> => {
		const seq = ++readsStarted
		return session.registrationStep().then(
			(answer) => ({ ...answer, seq }),
			(err: unknown) => {
				const code = codeOf(err)
				if (code !== null && REFUSALS.has(code)) return { status: "refused", code, seq }
				if (typeof err === "object" && err !== null) failedAt.set(err, seq)
				throw err
			},
		)
	},
})

/** `children` once the owner is registered; until then, the step that registers it. */
export function RegistrationGate({ session, children }: { session: Session; children: ReactNode }) {
	const step = useQuery(stepQuery(session))
	const run = useRunAnswer(session)
	const check = useCallback(() => void step.refetch(), [step.refetch])
	if (step.isPending) return <Callout tone="wait" busy role="status" title="Checking your pool registration…" />
	const error = step.isError ? (codeOf(step.error) ?? "RPC_FAILED") : null
	if (step.data === undefined)
		return <Unread session={session} code={error ?? "RPC_FAILED"} refused={false} again={null} onCheck={check} />
	// Weighed only against a read that landed: every read since a sign-out started after a run's read from before it.
	const answer = run && run.seq > step.data.seq ? run : step.data
	// A failed read keeps the answer that stood beside it, and is said only when it started after that answer's read.
	const failed = typeof step.error === "object" && step.error !== null ? failedAt.get(step.error) : undefined
	const readFailed = error !== null && (failed ?? Number.POSITIVE_INFINITY) > answer.seq ? error : null
	if (answer.status === "refused") return <Unread session={session} code={answer.code} refused again={readFailed} onCheck={check} />
	if (answer.status === "registered") return children
	return (
		<RegisterStep
			session={session}
			next={answer.call.function}
			read={answer.seq}
			readFailed={readFailed}
			paused={step.fetchStatus === "paused"}
			onCheck={check}
		/>
	)
}

/**
 * No step stands to show: the failed read, or the keystore's refusal (`refused`), `again` a later read's failure, and
 * the page's runs' stop when it may have sent something. A read's sentence is `READ_SENTENCES`' where the code's own
 * would say this step sent nothing, since an earlier run, or one still with the wallet, may have sent.
 */
function Unread({
	session,
	code,
	refused,
	again,
	onCheck,
}: {
	session: Session
	code: UiCode
	refused: boolean
	again: UiCode | null
	onCheck(): void
}) {
	const say = usePageMessage()
	const last = useLastRun(session)
	const stop = last && !last.ok && namesSend(last) ? last : undefined
	// The later run's refusal gives way to a later read as on the step: a balance read from its block on, or this read.
	const refusedAt = stop?.later?.code === "REGISTER_NO_ETH" ? stop.later.at : undefined
	const eth = useEthBalance(session, refusedAt)
	const answered = { eth: refusedAt !== undefined && eth.read, step: refused }
	const later = stop?.later && stop.later.code !== code && !answeredBy(stop.later, answered) ? stop.later : undefined
	const title = refused ? "This account cannot register from this page" : "We could not read your pool registration"
	return (
		<Callout tone="bad" title={title} role="alert">
			<p>{READ_SENTENCES[code] ?? say(code)}</p>
			{stop ? <RegisterFailed failed={stop} quiet={stop.code === code} checks={false} later={later} onCheck={onCheck} /> : null}
			{again ? (
				<p className="text-xs">
					{stop?.code === again || stop?.later?.code === again
						? "Reading your registration again failed too."
						: `Reading your registration again failed. ${READ_SENTENCES[again] ?? say(again)}`}
				</p>
			) : null}
			<div className="mt-2">
				{/* The stops name Check again; with none shown, the read is just tried again. */}
				<ActionButton onClick={onCheck}>{stop ? "Check again" : "Try again"}</ActionButton>
			</div>
		</Callout>
	)
}
