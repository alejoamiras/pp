import { type BatchRun, type BridgeMachine, claimOut, type Failure, type Offer, readyChunk, reselects } from "./bridge-machine"
import { SPONSORED_CALLS_PER_TX } from "./chunks"
import { pickActions, unattributed } from "./model"
import type { SignerVerdict } from "./signer-verdict"

/** A button the bridge screen may offer. */
export type ScreenAction =
	| "submit"
	| "check"
	| "send-again"
	| "prove-again"
	| "try-again"
	| "switch-chain"
	| "start-again"
	| "claim"
	| "send-rest"
	| "retry"

/** A frozen screen's view: Submit reading its notes, a proof, a sent bridge, a stop before any send, or a batch. */
export type FrozenView = "picking" | "proving" | "flight" | "failure" | "batch"

export type Screen =
	| { mode: "live"; actions: readonly ScreenAction[] }
	| { mode: "frozen"; view: FrozenView; actions: readonly ScreenAction[] }

const LIVE: Screen = { mode: "live", actions: ["submit"] }

const frozen = (view: FrozenView, actions: readonly ScreenAction[] = []): Screen => ({ mode: "frozen", view, actions })

const PROVING = new Set(["starting", "preflight", "proving"])

const OFFER_ACTIONS: Record<Offer, readonly ScreenAction[]> = {
	"send-again": ["check", "send-again"],
	"prove-again": ["prove-again"],
	"prepare-again": ["start-again"],
	"switch-chain": ["try-again"],
	"switch-account": ["try-again"],
	claim: ["claim"],
	check: ["check"],
	none: [],
}

/** Before the send, the form above the stop carries the network switch. */
const failureActions = (f: Failure): readonly ScreenAction[] =>
	f.offer === "switch-chain" && f.during !== "preparing" ? ["switch-chain", "try-again"] : OFFER_ACTIONS[f.offer]

/** A settled batch's actions on its picks. Reading again goes at any time; no send starts while a run or a claim is out. */
function batchActions(b: BatchRun, stop: Failure | null): readonly ScreenAction[] {
	const withheld = unattributed(b.picks, stop)
	const has = (a: "send-rest" | "check" | "retry") => b.picks.some((p) => pickActions(p, withheld).includes(a))
	const sends = !b.running && !claimOut(b)
	const actions: ScreenAction[] = []
	if (!b.running && readyChunk(b.picks, SPONSORED_CALLS_PER_TX).length > 0) actions.push("claim")
	if (sends && has("send-rest")) actions.push("send-rest")
	if (has("check")) actions.push("check")
	if (sends && has("retry")) actions.push("retry")
	return actions
}

/**
 * A stop's live actions when nothing of it is frozen, else `null`: a main-form stop before the handoff
 * that `reselects`, or a recipient check that failed before any Submit. Start again acts on nothing
 * frozen either: it checks the connected account again and sends nothing.
 */
function liveAfter(m: BridgeMachine, f: Failure, subject: { readonly main?: true } | null): readonly ScreenAction[] | null {
	const check = f.offer === "prepare-again"
	if (!(subject?.main && reselects(m)) && !(check && m.attempt === null && f.during === "preparing")) return null
	return check ? ["start-again", "submit"] : ["submit"]
}

/** The actions that send nothing: every other one sends or claims, so a new action counts as a send until listed here. */
const READS: ReadonlySet<ScreenAction> = new Set(["check", "switch-chain", "start-again"])

/**
 * The one place the bridge screen's mode is decided: it is wholly live or wholly frozen, never mixed.
 * - Live: no run and no frozen offer. The form reads live inputs (the note query, the typed amount,
 *   the connected account), and its one sending action is Submit, which picks again under the
 *   `SELECTION_CHANGED` guard. A stop is live when `liveAfter` finds nothing of it frozen.
 * - Frozen: from Submit on (`picking`: the main form's Submit reading its notes; then proving, a sent
 *   bridge, a batch), and on every other stop. The screen renders only what Submit froze (the
 *   subject's amount, picks, notes and recipient) and only the actions that act on it.
 * A per-note form has no selection to repeat, so each of its stops after Submit is frozen.
 * While the page's `verdict` on the enclave signer stands, or where the build refuses the claim (`buildRefused`), the
 * screen offers nothing that sends or claims: the check before it would refuse. Reading, Start again and the network
 * switch stay; after a verdict, the stop's own offer returns with a pass.
 */
export function screenMode(
	m: BridgeMachine,
	subject: { readonly main?: true } | null,
	picking: boolean,
	verdict: SignerVerdict | null,
	buildRefused = false,
): Screen {
	const screen = modeOf(m, subject, picking)
	return verdict === null && !buildRefused ? screen : { ...screen, actions: screen.actions.filter((a) => READS.has(a)) }
}

function modeOf(m: BridgeMachine, subject: { readonly main?: true } | null, picking: boolean): Screen {
	if (m.batch !== null) return frozen("batch", batchActions(m.batch, m.failure))
	if (picking) return frozen("picking")
	const f = m.failure
	if (f) {
		const live = liveAfter(m, f, subject)
		return live ? { mode: "live", actions: live } : frozen(f.during === "preparing" ? "failure" : "flight", failureActions(f))
	}
	if (m.step === "preparing") return m.attempt !== null && PROVING.has(m.phase) ? frozen("proving") : LIVE
	return frozen("flight", m.step === "claimable" && m.phase === "ready" ? ["claim"] : [])
}
