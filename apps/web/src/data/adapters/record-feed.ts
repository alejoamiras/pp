/**
 * The ASP's signed record, read from the bot in the background while the page is open, never when a send starts: a
 * read at the send would tell whoever runs the bot when each send starts, and from where. A send takes the newest record
 * held, after any read under way; the page's checks of it at the tip, the wallet's and the enclave's are the send's.
 * Memory only.
 */
import { type AspRecordTrust, aspTrustOf, parseSignedAspLists } from "@pp/bridge-core/asp-record"
import type { ValidityLink } from "@pp/bridge-core/validity-request"
import type { Timer } from "../ports"
import { AspRecordRefused, latestRecordText, RECORD_LIMITS } from "./screened-record"

/** Reads per span of the oldest age a send takes: the held record's extra age stays a quarter of that span at most. */
const READS_PER_SPAN = 4n

/**
 * How long between reads: a quarter of the window less the margin, the oldest age the wallet and the page take.
 * @throws AspRecordRefused `ASP_RECORD_UNTRUSTED` for a margin at or past the window, which no record could meet
 */
export function recordEveryMs(trust: Pick<AspRecordTrust, "windowSec" | "marginSec">): number {
	const span = trust.windowSec - trust.marginSec
	if (span <= 0n) throw new AspRecordRefused("ASP_RECORD_UNTRUSTED")
	return Number((span * 1000n) / READS_PER_SPAN)
}

export interface RecordFeed {
	/**
	 * One read of the bot's latest record: its text replaces the one held when it parses as a signed record with its
	 * lists; a failed or slow download, a 404 or text that does not parse leaves the held one. Answers the time to the
	 * next read.
	 * @throws AspRecordRefused `ASP_RECORD_UNTRUSTED` as `recordEveryMs`, before any download; the link's own failure
	 */
	read(): Promise<{ everyMs: number }>
	/**
	 * The newest record held once any read under way ends, as the bot served it. It reads nothing.
	 * @throws AspRecordRefused `ASP_RECORD_MISSING` when none is held
	 */
	newest(): Promise<string>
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
	let reading: Promise<void> | null = null

	async function download(): Promise<void> {
		const text = await latestRecordText(d.botUrl, { fetch: fetchFn, timer: d.timer, limits: RECORD_LIMITS }).catch(() => null)
		if (text !== null && parses(text)) held = text
	}

	return {
		read() {
			const mine = (async () => {
				const everyMs = recordEveryMs(aspTrustOf(await d.link()))
				await download()
				return { everyMs }
			})()
			// Under way from its start, its link read included, so a send that comes meanwhile waits for it.
			const ended = mine.then(
				() => {},
				() => {},
			)
			reading = ended
			void ended.then(() => {
				if (reading === ended) reading = null
			})
			return mine
		},
		async newest() {
			if (reading) await reading
			if (held === null) throw new AspRecordRefused("ASP_RECORD_MISSING")
			return held
		},
	}
}
