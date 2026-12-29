/**
 * commit-messages-status fails while a gate's run on the head predates the pull request's last base
 * change, read from recorded API answers. The shapes are the API's own: a timeline event and a
 * workflow run as GitHub returns them, cut to the fields the check reads.
 */
import { describe, expect, test } from "bun:test"
import { check, type Fetch, type Run, type TimelineEvent } from "./base-change"

const API = "https://api.github.test"
const HEAD = "9341165ea7188a448f7b2a73ca3e42d7ce20fc36"
const NEW_HEAD = "0f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6"
const SELF = ".github/workflows/commit-messages.yml"
const ENV = { GITHUB_API_URL: API, GITHUB_REPOSITORY: "o/r", PR_NUMBER: "7", HEAD_SHA: HEAD, SELF_WORKFLOW: SELF, GH_TOKEN: "t" }

const run = (name: string, path: string, created_at: string, head_sha = HEAD): Run => ({ name, path, head_sha, created_at })
const quality = run("Quality", ".github/workflows/pr-quick.yml", "2026-12-22T14:20:00Z")
const ownEarlier = run("Commit messages", SELF, "2026-12-22T14:20:01Z")
const opened: TimelineEvent = { event: "committed" }
const retarget: TimelineEvent = { event: "base_ref_changed", created_at: "2026-12-22T14:30:29Z" }
const renamed: TimelineEvent = { event: "renamed", created_at: "2026-12-22T14:40:00Z" }

const TIMELINE = `${API}/repos/o/r/issues/7/timeline?per_page=100`
const runsUrl = (head: string) => `${API}/repos/o/r/actions/runs?head_sha=${head}&per_page=100`

/** Serves recorded pages by URL; a page with `next` names the URL after it in its Link header. */
function recorded(pages: Record<string, { body: unknown; next?: string; status?: number }>): Fetch {
	return async (url) => {
		const page = pages[url]
		if (!page) throw new Error(`unrecorded ${url}`)
		const headers = page.next ? { link: `<${page.next}>; rel="next", <${page.next}>; rel="last"` } : undefined
		return new Response(JSON.stringify(page.body), { status: page.status ?? 200, headers })
	}
}

const answers = (timeline: TimelineEvent[], runs: Run[], head = HEAD) =>
	recorded({ [TIMELINE]: { body: timeline }, [runsUrl(head)]: { body: { total_count: runs.length, workflow_runs: runs } } })

describe("the base-change check", () => {
	test("passes when the base never changed", async () => {
		expect(await check(ENV, answers([opened], [quality, ownEarlier]))).toEqual({ ok: true, message: "the base never changed" })
	})

	test("fails when a gate ran on the head before the base changed, and says what to do", async () => {
		const verdict = await check(ENV, answers([opened, retarget], [quality, ownEarlier]))
		expect(verdict.ok).toBe(false)
		expect(verdict.message).toContain(
			`changed at ${retarget.created_at}, after checks ran on its head ${HEAD} against the old base (Quality)`,
		)
		expect(verdict.message).toEndWith("Merge the new base into the branch and push.")
	})

	test("a title edit after the base change does not clear it", async () => {
		expect((await check(ENV, answers([opened, retarget, renamed], [quality]))).ok).toBe(false)
	})

	// Closing and reopening starts the gates again on the same head; the earlier runs still stand there.
	test("new runs on the same head do not clear it", async () => {
		const reopened = run("Quality", ".github/workflows/pr-quick.yml", "2026-12-22T14:50:00Z")
		expect((await check(ENV, answers([opened, retarget], [reopened, quality]))).ok).toBe(false)
	})

	test("passes on a new head whose runs all started after the change", async () => {
		const merged = run("Quality", ".github/workflows/pr-quick.yml", "2026-12-22T15:00:00Z", NEW_HEAD)
		const verdict = await check({ ...ENV, HEAD_SHA: NEW_HEAD }, answers([opened, retarget], [merged], NEW_HEAD))
		expect(verdict).toEqual({ ok: true, message: `every run on ${NEW_HEAD} started after the base changed at ${retarget.created_at}` })
	})

	test("finds a base change on the timeline's second page", async () => {
		const second = `${TIMELINE}&page=2`
		const fetcher = recorded({
			[TIMELINE]: { body: [opened, renamed], next: second },
			[second]: { body: [retarget] },
			[runsUrl(HEAD)]: { body: { total_count: 1, workflow_runs: [quality] } },
		})
		expect((await check(ENV, fetcher)).ok).toBe(false)
	})

	test("an API read that fails fails the check", async () => {
		const failing = recorded({ [TIMELINE]: { body: { message: "Server Error" }, status: 502 } })
		await expect(check(ENV, failing)).rejects.toThrow(`${TIMELINE}: HTTP 502`)
		const noRuns = recorded({ [TIMELINE]: { body: [retarget] }, [runsUrl(HEAD)]: { body: {}, status: 403 } })
		await expect(check(ENV, noRuns)).rejects.toThrow("HTTP 403")
	})

	test("refuses to run without the pull request's values", async () => {
		await expect(check({ ...ENV, HEAD_SHA: "" }, answers([], []))).rejects.toThrow("HEAD_SHA is not set")
	})
})
