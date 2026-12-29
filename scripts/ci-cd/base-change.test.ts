/**
 * commit-messages-status fails on the event that changes a pull request's base, and later while a
 * `pull_request` run on the head predates the last base change, read from recorded API answers. The
 * shapes are the API's own: timeline events and workflow runs as GitHub returns them, cut to the
 * fields the check reads.
 */
import { describe, expect, test } from "bun:test"
import { check, type Fetch, type Run, type TimelineEvent } from "./base-change"

const API = "https://api.github.test"
const HEAD = "9341165ea7188a448f7b2a73ca3e42d7ce20fc36"
const NEW_HEAD = "0f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6"
const ENV = { GITHUB_API_URL: API, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "900", PR_NUMBER: "7", HEAD_SHA: HEAD, GH_TOKEN: "t" }

let ids = 100
const run = (name: string, created_at: string | undefined, extra: Partial<Run> = {}): Run => ({
	id: ids++,
	name,
	event: "pull_request",
	head_sha: HEAD,
	created_at,
	...extra,
})
const quality = run("Quality", "2026-12-22T14:20:00Z")
const opened: TimelineEvent = { event: "committed" }
const retarget: TimelineEvent = { event: "base_ref_changed", created_at: "2026-12-22T14:30:29Z" }
const automatic: TimelineEvent = { event: "automatic_base_change_succeeded", created_at: "2026-12-22T14:30:29Z" }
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
	test("fails the event that changes the base at once, reading nothing", async () => {
		const verdict = await check({ ...ENV, EVENT_ACTION: "edited", BASE_CHANGED_FROM: "feature-a" }, recorded({}))
		expect(verdict.ok).toBe(false)
		expect(verdict.message).toStartWith("this event changed the base from feature-a")
		expect(verdict.message).toEndWith("if the branch already holds it, push any new commit (an empty one is fine).")
	})

	test("passes, without reading the runs, when the base never changed", async () => {
		const verdict = await check(
			{ ...ENV, EVENT_ACTION: "edited", BASE_CHANGED_FROM: "" },
			recorded({ [TIMELINE]: { body: [opened, renamed] } }),
		)
		expect(verdict).toEqual({ ok: true, message: "the base never changed" })
	})

	test.each([
		["by hand", retarget],
		["by GitHub, after the old base merged", automatic],
	])("fails when a gate ran on the head before the base changed %s, and says what to do", async (_, change) => {
		const verdict = await check(ENV, answers([opened, change], [quality]))
		expect(verdict.ok).toBe(false)
		expect(verdict.message).toContain(
			`changed at ${change.created_at}, after checks ran on its head ${HEAD} against the old base (Quality)`,
		)
		expect(verdict.message).toContain("Merge the new base into the branch and push")
	})

	test("a title edit after the base change does not clear it", async () => {
		expect((await check({ ...ENV, EVENT_ACTION: "edited" }, answers([opened, retarget, renamed], [quality]))).ok).toBe(false)
	})

	// Closing and reopening starts the gates again on the same head; the earlier runs still stand there.
	test("new runs on the same head do not clear it", async () => {
		expect((await check(ENV, answers([opened, retarget], [run("Quality", "2026-12-22T14:50:00Z"), quality]))).ok).toBe(false)
	})

	test("an earlier run of this workflow counts; only this run does not", async () => {
		const earlier = run("Commit messages", "2026-12-22T14:25:00Z")
		const self = run("Commit messages", "2026-12-22T14:25:00Z", { id: 900 })
		expect((await check(ENV, answers([retarget], [self]))).ok).toBe(true)
		expect((await check(ENV, answers([retarget], [self, earlier]))).message).toContain("(Commit messages)")
	})

	// Push, schedule and dispatch runs never judged the pull request's base.
	test("counts only runs a pull_request event started", async () => {
		const others = ["push", "schedule", "workflow_dispatch"].map((event) => run("Quality", "2026-12-22T14:00:00Z", { event }))
		expect((await check(ENV, answers([retarget], others))).ok).toBe(true)
	})

	test("passes on a new head whose runs all started after the change", async () => {
		const merged = run("Quality", "2026-12-22T15:00:00Z", { head_sha: NEW_HEAD })
		const verdict = await check({ ...ENV, HEAD_SHA: NEW_HEAD }, answers([opened, retarget], [merged], NEW_HEAD))
		expect(verdict).toEqual({
			ok: true,
			message: `every pull_request run on ${NEW_HEAD} started after the base changed at ${retarget.created_at}`,
		})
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

	test("reads the runs' later pages, and fails when it cannot read every run the API counts", async () => {
		const second = `${runsUrl(HEAD)}&page=2`
		const paged = recorded({
			[TIMELINE]: { body: [retarget] },
			[runsUrl(HEAD)]: { body: { total_count: 2, workflow_runs: [run("Web", "2026-12-22T15:00:00Z")] }, next: second },
			[second]: { body: { total_count: 2, workflow_runs: [quality] } },
		})
		expect((await check(ENV, paged)).ok).toBe(false)
		const capped = recorded({ [TIMELINE]: { body: [retarget] }, [runsUrl(HEAD)]: { body: { total_count: 1200, workflow_runs: [] } } })
		await expect(check(ENV, capped)).rejects.toThrow(`read 0 of the 1200 runs on ${HEAD}`)
	})

	test("a date it cannot read fails the check", async () => {
		await expect(check(ENV, answers([{ event: "base_ref_changed" }], []))).rejects.toThrow(
			"base_ref_changed has no readable created_at",
		)
		await expect(check(ENV, answers([{ ...automatic, created_at: "soon" }], []))).rejects.toThrow("no readable created_at")
		await expect(check(ENV, answers([retarget], [run("Quality", undefined)]))).rejects.toThrow("has no readable created_at")
	})

	test("a page that holds no list fails the check", async () => {
		const timeline = recorded({ [TIMELINE]: { body: { message: "Moved Permanently" } } })
		await expect(check(ENV, timeline)).rejects.toThrow("a page of the timeline is not a list of events")
		const runs = recorded({ [TIMELINE]: { body: [retarget] }, [runsUrl(HEAD)]: { body: { total_count: 0 } } })
		await expect(check(ENV, runs)).rejects.toThrow(`a page of the runs on ${HEAD} holds no list of runs`)
	})

	test("an API read that fails fails the check", async () => {
		const failing = recorded({ [TIMELINE]: { body: { message: "Server Error" }, status: 502 } })
		await expect(check(ENV, failing)).rejects.toThrow(`${TIMELINE}: HTTP 502`)
		const noRuns = recorded({ [TIMELINE]: { body: [retarget] }, [runsUrl(HEAD)]: { body: {}, status: 403 } })
		await expect(check(ENV, noRuns)).rejects.toThrow("HTTP 403")
	})

	test("refuses to run without the pull request's values", async () => {
		await expect(check({ ...ENV, HEAD_SHA: "" }, answers([], []))).rejects.toThrow("HEAD_SHA is not set")
		await expect(check({ ...ENV, GITHUB_RUN_ID: "" }, answers([], []))).rejects.toThrow("GITHUB_RUN_ID is not set")
	})
})
