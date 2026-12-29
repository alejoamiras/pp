/**
 * Fails a pull request whose base changed after a gate ran on its head commit:
 *
 *   bun scripts/ci-cd/base-change.ts
 *
 * Each gate judges the head against the base of the moment its run starts, and a base change starts no
 * gate again, so a check that passed against the old base would stand for the new one. This reads the
 * pull request's last base change from every page of its timeline and every workflow run on its head
 * commit; a run of another workflow created at or before that change fails it, until a new commit (a
 * merge of the new base) gives every gate a new head. Those runs stay on the head, so closing and
 * reopening the pull request does not clear it, and nothing waits for or judges the newer runs.
 *
 * Reads GITHUB_API_URL, GITHUB_REPOSITORY, PR_NUMBER, HEAD_SHA, SELF_WORKFLOW (this workflow's path,
 * whose own runs never count) and GH_TOKEN from the environment. Any failed API read fails the check.
 */

export type TimelineEvent = { event?: string; created_at?: string }
export type Run = { name: string; path: string; head_sha: string; created_at: string }
export type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** The runs of other workflows on `head` created at or before the last base change, if there was one. */
export function staleRuns(timeline: TimelineEvent[], runs: Run[], head: string, self: string): { changedAt?: string; stale: Run[] } {
	const changes = timeline.filter((e) => e.event === "base_ref_changed" && e.created_at).map((e) => e.created_at!)
	if (changes.length === 0) return { stale: [] }
	const changedAt = changes.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a))
	const stale = runs.filter((r) => r.head_sha === head && r.path !== self && Date.parse(r.created_at) <= Date.parse(changedAt))
	return { changedAt, stale }
}

/** The URL of the page after this one, from the response's `Link` header. */
const nextPage = (res: Response): string | undefined => /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1]

/** Every item of a paginated list, following `Link: rel="next"` to the last page. */
export async function readAll<T>(url: string, token: string, items: (body: unknown) => T[], fetcher: Fetch = fetch): Promise<T[]> {
	const all: T[] = []
	for (let next: string | undefined = url; next; ) {
		const res = await fetcher(next, {
			headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
		})
		if (!res.ok) throw new Error(`${next}: HTTP ${res.status}`)
		all.push(...items(await res.json()))
		next = nextPage(res)
	}
	return all
}

/** The check's verdict for one pull request head: the message to print, and whether it fails. */
export async function check(env: Record<string, string | undefined>, fetcher: Fetch = fetch): Promise<{ ok: boolean; message: string }> {
	const [api, repo, pr, head, self, token] = [
		"GITHUB_API_URL",
		"GITHUB_REPOSITORY",
		"PR_NUMBER",
		"HEAD_SHA",
		"SELF_WORKFLOW",
		"GH_TOKEN",
	].map((k) => {
		const v = env[k]
		if (!v) throw new Error(`${k} is not set`)
		return v
	}) as [string, string, string, string, string, string]
	const timeline = await readAll(`${api}/repos/${repo}/issues/${pr}/timeline?per_page=100`, token, (b) => b as TimelineEvent[], fetcher)
	const runs = await readAll(
		`${api}/repos/${repo}/actions/runs?head_sha=${head}&per_page=100`,
		token,
		(b) => (b as { workflow_runs: Run[] }).workflow_runs,
		fetcher,
	)
	const { changedAt, stale } = staleRuns(timeline, runs, head, self)
	if (stale.length === 0)
		return {
			ok: true,
			message: changedAt ? `every run on ${head} started after the base changed at ${changedAt}` : "the base never changed",
		}
	const names = [...new Set(stale.map((r) => r.name))].sort().join(", ")
	return {
		ok: false,
		message: `the base of this pull request changed at ${changedAt}, after checks ran on its head ${head} against the old base (${names}). Merge the new base into the branch and push.`,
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
