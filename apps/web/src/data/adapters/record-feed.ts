/**
 * The ASP's signed record, read from the bot in the background while an Aztec wallet is connected, never when a send
 * starts: a read at the send would tell whoever runs the bot when each send starts, and from where. A send takes the
 * last record read, after any read under way; the page's checks of it at the tip, the wallet's and the enclave's are
 * the send's. Memory only.
 */
import { type AspRecordTrust, aspTrustOf, parseSignedAspLists } from "@pp/bridge-core/asp-record"
import type { ValidityLink } from "@pp/bridge-core/validity-request"
import type { Timer } from "../ports"
import { AspRecordRefused, latestRecordText, oldestRecordAgeSec, RECORD_LIMITS } from "./screened-record"

/** Reads per oldest age a send takes: what the held record adds to the bot's own age stays a tenth of it at most. */
const READS_PER_SPAN = 10n

/** The browser's longest timer: a longer delay fires at once. */
const MAX_TIMER_MS = 2n ** 31n - 1n
/** The window comes from the chain: one that leaves a send little age would otherwise read the bot without pause. */
const MIN_EVERY_MS = 30_000n

/**
 * How long between reads: a tenth of the oldest age the wallet and the page take (`oldestRecordAgeSec`), at least 30 s
 * and at most the browser's longest timer.
 * @throws as `oldestRecordAgeSec`
 */
export function recordEveryMs(trust: Pick<AspRecordTrust, "windowSec" | "marginSec">): number {
	const every = (oldestRecordAgeSec(trust) * 1000n) / READS_PER_SPAN
	return Number(every < MIN_EVERY_MS ? MIN_EVERY_MS : every < MAX_TIMER_MS ? every : MAX_TIMER_MS)
}

export interface RecordFeed {
	/**
	 * One read of the bot's latest record: its text replaces the one held when it parses as a signed record with its
	 * lists; a failed or slow download, a 404 or text that does not parse leaves the held one. A read that comes while
	 * one is under way is that read, so one download at a time sets the record; one under way when the page stops wanting
	 * it (a disconnect) still ends. Answers the time to the next read.
	 * @throws AspRecordRefused `ASP_RECORD_UNTRUSTED` as `recordEveryMs`, before any download; the link's own failure
	 */
	read(): Promise<{ everyMs: number }>
	/**
	 * The last record read that parsed, as the bot served it, once any read under way ends. It reads nothing.
	 * @throws AspRecordRefused `ASP_RECORD_MISSING` when none is held
	 */
	lastRead(): Promise<string>
}

export interface RecordFeedDeps {
	/** The deployment's link, whose ASP registry preimage holds the record's window (`aspTrustOf`). */
	link(): Promise<Pick<ValidityLink, "core" | "proof">>
	botUrl: string
	fetch?: typeof fetch
	timer: Timer
}

const parses = (text: string): boolean => {
	try {
		parseSignedAspLists(JSON.parse(text))
		return true
	} catch {
		return false
	}
}

export function recordFeed(d: RecordFeedDeps): RecordFeed {
	// Called as a method, the browser's `fetch` throws unless its receiver is the global.
	const fetchFn = d.fetch ?? ((input, init) => fetch(input, init))
	let held: string | null = null
	let reading: Promise<{ everyMs: number }> | null = null

	async function download(): Promise<void> {
		const text = await latestRecordText(d.botUrl, { fetch: fetchFn, timer: d.timer, limits: RECORD_LIMITS }).catch(() => null)
		if (text !== null && parses(text)) held = text
	}

	return {
		read() {
			if (reading) return reading
			const mine = (async () => {
				const everyMs = recordEveryMs(aspTrustOf(await d.link()))
				await download()
				return { everyMs }
			})()
			// Under way from its start, its link read included, so a send that comes meanwhile waits for it.
			reading = mine
			const ended = () => {
				reading = null
			}
			mine.then(ended, ended)
			return mine
		},
		async lastRead() {
			if (reading) await reading.catch(() => {})
			if (held === null) throw new AspRecordRefused("ASP_RECORD_MISSING")
			return held
		},
	}
}
