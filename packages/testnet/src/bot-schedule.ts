import type { StandaloneBotConfig } from "@pp/asp-bot/standalone"

/** The testnet bot's inclusion margin; its cadence and checkpoint lag are asp-bot's defaults. `deploy` holds an ASP window to all three. */
export const BOT_SCHEDULE = { inclusionMarginSec: 300 } as const satisfies Pick<StandaloneBotConfig, "inclusionMarginSec">
