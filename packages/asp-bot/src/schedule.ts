import type { SignerConfig, SignerSettings } from "./record-signer"
import type { StandaloneBotConfig } from "./standalone"

// Type imports only: a caller that needs the schedule, such as a deploy guard, loads no bot runtime.

/** The three settings that take time out of the window. */
export type SigningSchedule = Pick<SignerConfig, "cadenceSec" | "inclusionMarginSec" | "checkpointLagSec">

/** A signer's schedule from its settings: cadence 300 s and checkpoint lag 60 s unless set. Checks nothing. */
export function signingSchedule(s: Pick<SignerSettings, "cadenceSec" | "inclusionMarginSec" | "checkpointLagSec">): SigningSchedule {
	return {
		cadenceSec: BigInt(s.cadenceSec ?? 300),
		inclusionMarginSec: BigInt(s.inclusionMarginSec),
		checkpointLagSec: BigInt(s.checkpointLagSec ?? 60),
	}
}

/** The time `s` takes of the window: a signer runs only under a longer window (`checkSignerConfig`). */
export const scheduleSec = (s: SigningSchedule): bigint => s.cadenceSec + s.inclusionMarginSec + s.checkpointLagSec

type ScheduleFields = Pick<StandaloneBotConfig, "inclusionMarginSec" | "signCadenceSec" | "checkpointLagSec">

/** A standalone bot's schedule settings under the signer's names. */
export const scheduleSettings = (c: ScheduleFields) => ({
	inclusionMarginSec: c.inclusionMarginSec,
	cadenceSec: c.signCadenceSec,
	checkpointLagSec: c.checkpointLagSec,
})

/** The schedule a bot run with `c` signs on, as its start check reads it: its window must be longer than `scheduleSec` of it. */
export const standaloneSchedule = (c: ScheduleFields): SigningSchedule => signingSchedule(scheduleSettings(c))
