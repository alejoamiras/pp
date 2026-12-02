import { getLogLevel, parseLogLevelEnvVar } from "@aztec-labs/foundation/log"
import { fixed } from "./error-text"

const BELOW_INFO = new Set(["verbose", "debug", "trace"])

/**
 * Refuses a process whose Aztec logger runs below info for any module. The bot's PXE decrypts the intake's
 * births, and the SDK prints decrypted events and notes at verbose and debug, outside the bot's own log,
 * which carries a transaction hash and a reason only.
 * @param spec - the logger's level in `LOG_LEVEL` format; defaults to the process's current level
 * @throws Error naming the spec when the default or any module filter is verbose, debug or trace
 */
export function assertQuietAztecLogs(spec: string = getLogLevel()): void {
	const [level, filters] = parseLogLevelEnvVar(spec, "info")
	if ([level, ...filters.map(([, l]) => l)].some((l) => BELOW_INFO.has(l))) {
		throw fixed(new Error(`asp-bot needs the Aztec logger at info or quieter for every module; LOG_LEVEL is "${spec}"`))
	}
}
