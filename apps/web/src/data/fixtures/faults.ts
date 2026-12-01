import { BridgeFailure, type UiCode } from "../errors"
import type { World } from "./world"

/**
 * One-shot faults a test arms through `__ppFixtures`. Each op names the call it hits:
 *
 * - `preflight`, `prove`, `submit`: throw the code before anything is sent (`submit` with `UNCERTAIN`
 *   also journals a record with no hash for the note, so later submits need `acceptUncertain`).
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
 * - The reads `balancesByLabel`, `notesByLabel`, `publicBalance`, `notes` (the pool's), `tickets`,
 *   `requestCodes` and `requestStatus` (`readGate`): throw the code; `hangNext` holds the next call
 *   forever, as a page still loading. `requestCodes` with `EVENTS_UNREADABLE` is a wallet whose answer
 *   aztec.js refuses.
 * - `openRequest` and `payRequest` take the token calls' faults.
 */
export const FIXTURE_OPS = [
	"open",
	"preflight",
	"prove",
	"submit",
	"send",
	"claim",
	"transferPrivate",
	"unshield",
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
	"publicBalance",
	"notes",
	"tickets",
	"requestCodes",
	"requestStatus",
] as const

export type FixtureOp = (typeof FIXTURE_OPS)[number]

export const isFixtureOp = (op: unknown): op is FixtureOp => (FIXTURE_OPS as readonly unknown[]).includes(op)

/** A fixture read's one-shot faults: an armed `failNext` throws its code, an armed `hangNext` never answers. */
export async function readGate(w: Pick<World, "takeFault" | "takeHang">, op: FixtureOp): Promise<void> {
	const code = w.takeFault(op)
	if (code !== null) throw new BridgeFailure(code as UiCode)
	if (w.takeHang(op)) await new Promise<never>(() => {})
}
