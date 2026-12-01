/** The commits a PR brings and the squash subject it will write, as Quality and commit-messages.yml lint them. */
import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..", "..")
const temps: string[] = []
const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pp-commitlint-"))
	temps.push(dir)
	return dir
}
afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

const run = (args: string[], cwd: string, env: Record<string, string> = {}) =>
	spawnSync("bash", args, { cwd, encoding: "utf8", env: { ...process.env, ...env } })

/** A scratch repository on `main` with one commit, and git run in it unsigned and without hooks. */
function scratchRepo() {
	const dir = tempDir()
	const id = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" }
	const git = (...args: string[]) => {
		const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
			cwd: dir,
			encoding: "utf8",
			env: { ...process.env, ...id },
		})
		if (r.status !== 0) throw new Error(r.stderr)
		return r.stdout.trim()
	}
	const commit = (message: string) => git("commit", "-q", "--allow-empty", "-m", message)
	git("init", "-q", "-b", "main")
	commit("feat: start")
	return { dir, git, commit }
}

describe("commitlint-own.sh", () => {
	// main gains a commit with a bad subject after bridge-v1 branched; a sync merges it in.
	const { dir, git, commit } = scratchRepo()
	git("branch", "bridge-v1")
	commit("feat(pp-env): Privacy Pools v2 on a local anvil (#5)")
	commit("fix: a later commit on main (#8)")
	git("checkout", "-q", "-b", "sync", "bridge-v1")
	git("merge", "-q", "--no-ff", "-m", "chore: merge main into bridge-v1", "main")
	const lint = () => run([join(ROOT, "scripts/ci-cd/commitlint-own.sh"), "sync", "bridge-v1", "main"], dir)

	// Spawns git and commitlint: a stalled host can pass bun's 5 s default.
	test("a sync lints only its merge commit, not main's history", () => {
		expect(git("rev-list", "bridge-v1..sync").split("\n")).toHaveLength(3)
		const r = lint()
		expect(r.stdout.match(/^--- /gm)).toHaveLength(1)
		expect(r.stdout).toContain("chore: merge main into bridge-v1")
		expect(r.status, r.stdout + r.stderr).toBe(0)
	}, 30_000)

	test("a bad commit of the PR's own still fails", () => {
		commit("Fix: Capitalised subject")
		const r = lint()
		expect(r.stdout).toContain("subject-case")
		expect(r.status).toBe(1)
	}, 30_000)
})

// GitHub reads a skip annotation only in a pull request's head commit, so an earlier commit's would pass
// the PR's own checks, and a squash body that lists every commit's message, GitHub's default, would
// land it on main, where no push-triggered workflow would run.
describe("commitlint-own.sh on a workflow skip annotation", () => {
	const { dir, git, commit } = scratchRepo()
	const lint = (base: string) => run([join(ROOT, "scripts/ci-cd/commitlint-own.sh"), "HEAD", base], dir)

	test("an earlier commit's bracketed annotation or skip-checks line fails a clean head", () => {
		for (const message of ["fix: tidy the lint\n\nRetried [Skip CI] once.", "fix: tidy the lint\n\nskip-checks: true"]) {
			const base = git("rev-parse", "HEAD")
			commit(message)
			commit("fix: a clean head")
			const r = lint(base)
			expect(r.stderr, message).toContain("skip annotation")
			expect(r.status, message).toBe(1)
		}
		const base = git("rev-parse", "HEAD")
		commit("docs: say when a change may skip ci runs\n\nNo annotation here: [skip-ci] is not one.")
		expect(lint(base).status).toBe(0)
	}, 30_000)
})

describe("lint-pr-title.sh", () => {
	const title = (PR_TITLE: string, PR_NUMBER = "123") =>
		run([join(ROOT, "scripts/ci-cd/lint-pr-title.sh")], ROOT, { PR_TITLE, PR_NUMBER }).status

	// Five commitlint processes in a row: about 3 s at load 250 and past bun's 5 s default near load
	// 300 on a 192-core host, so the bound is explicit: four times the default.
	test("the title plus its squash suffix must pass commitlint", () => {
		expect(title("fix(ci): lint only a pull request's own commits")).toBe(0)
		expect(title("feat(pp-env): Privacy Pools v2 on a local anvil")).toBe(1)
		// commitlint skips these by default; a title is always ours to write.
		expect(title("Automatic merge release notes")).toBe(1)
		// 95 characters pass alone; " (#123)" takes the subject to 102.
		const long = `fix: ${"a".repeat(90)}`
		expect(
			spawnSync("bash", ["-c", `printf '%s\\n' "$T" | ${ROOT}/node_modules/.bin/commitlint --cwd ${ROOT}`], {
				env: { ...process.env, T: long },
			}).status,
		).toBe(0)
		expect(title(long)).toBe(1)
	}, 20_000)

	test("a title may carry no workflow skip annotation, in any case", () => {
		expect(title("ci: tidy the lint [skip ci]")).toBe(1)
		expect(title("ci: tidy the lint [Actions Skip]")).toBe(1)
		expect(title("docs: say when a change may skip ci runs")).toBe(0)
	}, 20_000)

	test("a title shaped like shell is data", () => {
		const dir = tempDir()
		const marker = join(dir, "ran")
		title(`fix: $(touch ${marker}) \`touch ${marker}\`; touch ${marker}`)
		expect(existsSync(marker)).toBe(false)
	})
})

// Why merges pass an explicit body: GitHub's default lists each squashed commit as "* <subject>".
describe("commitlint-own.sh on a squash body GitHub wrote", () => {
	const { dir, git } = scratchRepo()
	const base = git("rev-parse", "HEAD")

	test("a subject at the header limit overruns the body as a bullet, and fails", () => {
		// A 100-character subject becomes a 102-character bullet.
		const body = `* feat(web): ${"a".repeat(89)}\n\nCo-Authored-By: t <t@example.com>`
		git("commit", "-q", "--allow-empty", "-m", `feat(web): send from many labels (#9)\n\n${body}`)
		const r = run([join(ROOT, "scripts/ci-cd/commitlint-own.sh"), "HEAD", base], dir)
		expect(r.stdout).toContain("body-max-line-length")
		expect(r.status).toBe(1)
	}, 30_000)
})
