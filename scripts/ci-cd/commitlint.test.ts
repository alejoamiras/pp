/** The commits a PR brings and the squash subject it will write, as Quality and commit-messages.yml lint them. */
import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

describe("commitlint-own.sh", () => {
	// main gains a commit with a bad subject after bridge-v1 branched; a sync merges it in.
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
	})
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

	test("a title shaped like shell is data", () => {
		const dir = tempDir()
		const marker = join(dir, "ran")
		title(`fix: $(touch ${marker}) \`touch ${marker}\`; touch ${marker}`)
		expect(existsSync(marker)).toBe(false)
	})
})

describe("commitlint-own.sh on commits GitHub wrote", () => {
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
	const commit = (message: string) => {
		git("commit", "-q", "--allow-empty", "-m", message)
		return git("rev-parse", "HEAD")
	}
	// A squash body as GitHub writes it: a 100-character subject becomes a 102-character bullet.
	const squash = (header: string) =>
		`${header}\n\n* feat(web): ${"a".repeat(89)}\n\nCo-Authored-By: t <t@example.com>\n\n* fix(web): b\n\nCo-Authored-By: t <t@example.com>`
	const list = join(dir, "landed.txt")
	git("init", "-q", "-b", "main")
	commit("feat: start")
	const lint = (head: string, base: string, landed: string[]) => {
		writeFileSync(list, landed.map((sha) => `${sha} #9\n`).join(""))
		return run([join(ROOT, "scripts/ci-cd/commitlint-own.sh"), head, base], dir, { COMMITLINT_LANDED: list })
	}

	test("a listed commit is linted on its header only, and says so", () => {
		const base = git("rev-parse", "HEAD")
		const sha = commit(squash("feat(web): send from many labels (#9)"))
		const r = lint(sha, base, [sha])
		expect(r.stdout).toContain("header only: GitHub wrote this commit's body")
		expect(r.status, r.stdout + r.stderr).toBe(0)
	}, 30_000)

	test("the same body on an unlisted commit still fails", () => {
		const base = git("rev-parse", "HEAD")
		const sha = commit(squash("feat(web): send from many labels again (#10)"))
		const r = lint(sha, base, [])
		expect(r.stdout).toContain("body-max-line-length")
		expect(r.stdout).not.toContain("header only")
		expect(r.status).toBe(1)
	}, 30_000)

	test("a listed commit with a bad header still fails", () => {
		const base = git("rev-parse", "HEAD")
		const sha = commit(squash("Feat(web): Capitalised subject (#11)"))
		const r = lint(sha, base, [sha])
		expect(r.stdout).toContain("header only")
		expect(r.stdout).toContain("type-case")
		expect(r.status).toBe(1)
	}, 30_000)
})

describe("commitlint-landed.txt", () => {
	test("names each commit once, by its full SHA and its pull request", () => {
		const lines = readFileSync(join(ROOT, "scripts/ci-cd/commitlint-landed.txt"), "utf8")
			.split("\n")
			.filter((l) => l !== "" && !l.startsWith("# "))
		for (const l of lines) expect(l).toMatch(/^[0-9a-f]{40} #\d+$/)
		const shas = lines.map((l) => l.slice(0, 40))
		expect(new Set(shas).size).toBe(shas.length)
	})
})
