import { BridgeFailure, ProviderError, type UiCode } from "../errors"
import type { Eip1193Provider } from "../wallet/guarded-provider"
import type { World } from "./world"

/**
 * One-shot faults a test arms through `__ppFixtures`. Each op names the call it hits:
 *
 * - `preflight`, `prove`, `submit`: throw the code before anything is sent (`submit` with `UNCERTAIN`
 *   also journals a record with no hash for the note, so later submits need `acceptUncertain`).
 * - `warmUp`: `hangNext` holds the proving files' first load forever, after the recipient check answered.
 * - `send`: at the Ethereum send, `REVERTED` (mined and reverted, note unspent), `REJECTED` (the
 *   wallet says no), `LOST` (the request fails with no code, so it may have gone out) or `PENDING` (a
 *   hash that is never mined); `hangNext("send")` is a wallet that never answers, leaving the journal
 *   record without a transaction hash. A batch takes them for all its notes at once (its `PENDING`
 *   settles each note uncertain with the hash), and also `COPIED`: its first spend lands alone under
 *   a copier's hash, and the batch reverts.
 * - `claim` and the token calls: `REJECTED` (the wallet says no), `REVERTED`, `DROPPED` or `UNCONFIRMED`
 *   (sent, with an outcome the page could not read); the token calls also take `PENDING` (sent, never in
 *   a block), and `hangNext` is a wallet that holds the request after the handoff and never answers.
 * - `open`, `settle`: throw the code; `hangNext("settle")` never answers after the handoff.
 * - `register`: the registration step throws the code; its calls take the `send` faults, `REVERTED`
 *   and `PENDING` at the receipt.
 * - A deposit's proof takes `prove` (throw the code before any step); each of its steps takes the `send`
 *   faults: `REJECTED`, `LOST` (uncertain, no hash), `PENDING` (uncertain, with a hash the Ethereum read
 *   endpoint holds pending until `dropPendingTxs`), `SPED_UP` (uncertain, with a hash the endpoint does not hold,
 *   while a replacement from the owner waits until `dropPendingTxs`), `UNCONFIRMED`
 *   (lands, and reads uncertain with its hash) and `REVERTED`; `holdDeposits` keeps each step's request with
 *   the wallet until `answerDeposits`, and `holdHandoffs` keeps each step before its handoff until
 *   `releaseHandoffs`. `landed`, its check for the note, takes the reads' faults, as does Start again's pinned read.
 * - The reads `balancesByLabel`, `notesByLabel`, `publicNotesByLabel`, `publicNoteValues`, `publicBalance`, `notes`
 *   (the pool's), `tickets`, `requestCodes` and `requestStatus` (`readGate`): throw the code; `hangNext` holds the next call
 *   forever, as a page still loading. `requestCodes` with `EVENTS_UNREADABLE` is a wallet whose answer
 *   aztec.js refuses.
 * - `openRequest`, `payRequest` and `unshieldPublicNotes` take the token calls' faults.
 */
export const FIXTURE_OPS = [
	"open",
	"preflight",
	"warmUp",
	"prove",
	"submit",
	"send",
	"claim",
	"transferPrivate",
	"unshield",
	"unshieldPublicNotes",
	"shield",
	"ragequit",
	"exitPublic",
	"exitPrivate",
	"openRequest",
	"payRequest",
	"settle",
	"register",
	"balancesByLabel",
	"notesByLabel",
	"publicNotesByLabel",
	"publicNoteValues",
	"publicBalance",
	"notes",
	"tickets",
	"requestCodes",
	"requestStatus",
	"landed",
] as const

export type FixtureOp = (typeof FIXTURE_OPS)[number]

export const isFixtureOp = (op: unknown): op is FixtureOp => (FIXTURE_OPS as readonly unknown[]).includes(op)

/**
 * The wallet behind the guard; an armed `send` fault or hang answers here, after the guard let it through, and
 * once `held` resolves, as a wallet whose prompt is still open.
 */
export function sendingWallet(inner: Eip1193Provider, fault: string | null, hang: boolean, held?: () => Promise<void>): Eip1193Provider {
	return {
		async request(args) {
			await held?.()
			if (fault === "REJECTED") throw new ProviderError(4001, "User rejected the request.")
			if (fault === "LOST") throw new Error("the wallet's connection dropped")
			if (hang) return new Promise<never>(() => {})
			return inner.request(args)
		},
	}
}

/** A fixture read's one-shot faults: an armed `failNext` throws its code, an armed `hangNext` never answers. */
export async function readGate(w: Pick<World, "takeFault" | "takeHang">, op: FixtureOp): Promise<void> {
	const code = w.takeFault(op)
	if (code !== null) throw new BridgeFailure(code as UiCode)
	if (w.takeHang(op)) await new Promise<never>(() => {})
}
