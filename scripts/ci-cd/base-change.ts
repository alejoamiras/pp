/**
 * Fails a pull request whose base changed after a gate ran on its head commit:
 *
 *   bun scripts/ci-cd/base-change.ts
 *
 * Each gate judges the head against the base of the moment its run starts, and a base change starts no
 * gate again, so a check that passed against the old base would stand for the new one. The event that
 * changes the base fails at once. Any later event reads the pull request's last base change, manual or
 * GitHub's automatic one after a lower stacked pull request merges, from every page of its timeline;
 * if there is one, a `pull_request` run on the head other than this one, created at or before it,
 * fails the check until a new commit gives every gate a new head. Those runs stay on the head, so
 * closing and reopening the pull request does not clear it, and nothing waits for or judges newer runs.
 *
 * Reads GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, PR_NUMBER, HEAD_SHA, GH_TOKEN, and the event's
 * EVENT_ACTION and BASE_CHANGED_FROM, from the environment. A failed API read, a list it cannot read
 * whole, or a date it cannot read fails the check.
 */

export type TimelineEvent = { event?: string; created_at?: string }
export type Run = { id: number; name: string; event: string; head_sha: string; created_at?: string }
export type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** The timeline events of a base change: one by hand, and GitHub's own when the old base merged. */
const BASE_CHANGES = new Set(["base_ref_changed", "automatic_base_change_succeeded"])

const REMEDY = "Merge the new base into the branch and push; if the branch already holds it, push any new commit (an empty one is fine)."

/** An API timestamp in milliseconds; a missing or unreadable one throws, so the check fails closed. */
function at(what: string, timestamp: string | undefined): number {
	const ms = timestamp === undefined ? Number.NaN : Date.parse(timestamp)
	if (!Number.isFinite(ms)) throw new Error(`${what} has no readable created_at: ${JSON.stringify(timestamp)}`)
	return ms
}

/** When the pull request's base last changed, if it ever did. */
export function lastBaseChange(timeline: TimelineEvent[]): string | undefined {
	let last: { ms: number; at: string } | undefined
	for (const e of timeline) {
		if (!e.event || !BASE_CHANGES.has(e.event)) continue
		const ms = at(e.event, e.created_at)
		if (!last || ms > last.ms) last = { ms, at: e.created_at! }
	}
	return last?.at
}

/** The `pull_request` runs on `head`, other than run `self`, created at or before `changedAt`. */
export function staleRuns(runs: Run[], head: string, self: string, changedAt: string): Run[] {
	const change = at("the base change", changedAt)
	return runs.filter(
		(r) => r.event === "pull_request" && r.head_sha === head && String(r.id) !== self && at(`run ${r.id}`, r.created_at) <= change,
	)
}

/** The URL of the page after this one, from the response's `Link` header. */
const nextPage = (res: Response): string | undefined => /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1]

/** Every page of a paginated list, following `Link: rel="next"` to the last one. */
export async function readAll(url: string, token: string, fetcher: Fetch = fetch): Promise<unknown[]> {
	const pages: unknown[] = []
	for (let next: string | undefined = url; next; ) {
		const res = await fetcher(next, {
			headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
		})
		if (!res.ok) throw new Error(`${next}: HTTP ${res.status}`)
		pages.push(await res.json())
		next = nextPage(res)
	}
	return pages
}

/** Every workflow run on `head`; a listing that holds fewer runs than the API counts throws. */
async function runsOn(base: string, head: string, token: string, fetcher: Fetch): Promise<Run[]> {
	const pages = (await readAll(`${base}/actions/runs?head_sha=${head}&per_page=100`, token, fetcher)) as {
		total_count?: number
		workflow_runs?: Run[]
	}[]
	if (!pages.every((p) => Array.isArray(p.workflow_runs))) throw new Error(`a page of the runs on ${head} holds no list of runs`)
	const runs = [...new Map(pages.flatMap((p) => p.workflow_runs!).map((r) => [r.id, r])).values()]
	const counted = pages[0]?.total_count
	if (typeof counted !== "number" || runs.length < counted) throw new Error(`read ${runs.length} of the ${counted} runs on ${head}`)
	return runs
}

function required(env: Record<string, string | undefined>, ...keys: string[]): string[] {
	return keys.map((k) => {
		const v = env[k]
		if (!v) throw new Error(`${k} is not set`)
		return v
	})
}

/** The check's verdict for one pull request event: the message to print, and whether it fails. */
export async function check(env: Record<string, string | undefined>, fetcher: Fetch = fetch): Promise<{ ok: boolean; message: string }> {
	const [api, repo, self, pr, head, token] = required(
		env,
		"GITHUB_API_URL",
		"GITHUB_REPOSITORY",
		"GITHUB_RUN_ID",
		"PR_NUMBER",
		"HEAD_SHA",
		"GH_TOKEN",
	) as [string, string, string, string, string, string]
	if (env.EVENT_ACTION === "edited" && env.BASE_CHANGED_FROM)
		return {
			ok: false,
			message: `this event changed the base from ${env.BASE_CHANGED_FROM}, and no other check starts again on a base change. ${REMEDY}`,
		}
	const base = `${api}/repos/${repo}`
	const pages = await readAll(`${base}/issues/${pr}/timeline?per_page=100`, token, fetcher)
	if (!pages.every(Array.isArray)) throw new Error("a page of the timeline is not a list of events")
	const timeline = pages.flat() as TimelineEvent[]
	const changedAt = lastBaseChange(timeline)
	if (!changedAt) return { ok: true, message: "the base never changed" }
	const stale = staleRuns(await runsOn(base, head, token, fetcher), head, self, changedAt)
	if (stale.length === 0) return { ok: true, message: `every pull_request run on ${head} started after the base changed at ${changedAt}` }
	const names = [...new Set(stale.map((r) => r.name))].sort().join(", ")
	return {
		ok: false,
		message: `the base of this pull request changed at ${changedAt}, after checks ran on its head ${head} against the old base (${names}). ${REMEDY}`,
	}
}

if (import.meta.main) {
	try {
		const { ok, message } = await check(process.env)
		console.log(ok ? message : `::error::${message}`)
		process.exit(ok ? 0 : 1)
	} catch (e) {
		console.log(`::error::could not read the pull request's base changes or runs: ${(e as Error).message}`)
		process.exit(1)
	}
}
