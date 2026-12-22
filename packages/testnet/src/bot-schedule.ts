import type { StandaloneBotConfig } from "@pp/asp-bot/standalone"

/** The schedule settings the testnet bot runs with; `deploy` holds a generation's ASP window to them. */
export const BOT_SCHEDULE = { inclusionMarginSec: 300 } as const satisfies Pick<StandaloneBotConfig, "inclusionMarginSec">
