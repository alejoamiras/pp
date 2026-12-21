/**
 * Anti-drift guard for the CI paths-filter gates. Each gate's target graph is recomputed from the
 * workspace manifests and the live filter must still cover it, so a new `@pp/*` dependency
 * added without gating it, or a `!` negation (dorny's some-quantifier footgun), fails here. The
 * npm packages the workspaces import sit outside that graph: a bump moves `bun.lock`, which every
 * gate covers. The unit-test workflow runs this file on every PR; the last test pins that.
 */
import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { SUITES, TOOLS } from "../nightly"
import { RUNTIME_LOADS, runtimeLoads } from "./enclave-closure"

const ROOT = join(import.meta.dir, "..", "..")
// Deployable leaves live under apps/, libraries under packages/.
const APPS = new Set<string>(["web"])
const dirOf = (pkg: string): string => (APPS.has(pkg) ? "apps" : "packages")

/** Direct `@pp/*` workspace deps of a package (runtime + dev — what it's built/tested from). */
function directDeps(pkg: string): string[] {
	const p = JSON.parse(readFileSync(join(ROOT, dirOf(pkg), pkg, "package.json"), "utf8"))
	return Object.keys({ ...p.dependencies, ...p.devDependencies })
		.filter((k) => k.startsWith("@pp/"))
		.map((k) => k.slice("@pp/".length))
}

/** Transitive `@pp/*` dependency closure of a target (EXCLUDING the target itself). */
function transitiveDeps(target: string): string[] {
	const seen = new Set<string>()
	const walk = (pkg: string) => {
		for (const d of directDeps(pkg))
			if (!seen.has(d)) {
				seen.add(d)
				walk(d)
			}
	}
	walk(target)
	return [...seen].sort()
}

/** A paths-filter step whose filters are written inline; the shared `known` step reads them from a file. */
const isInlineFilter = (step: { uses?: unknown; with?: { filters?: unknown } }): boolean =>
	typeof step.uses === "string" && step.uses.includes("dorny/paths-filter") && String(step.with?.filters ?? "").includes("\n")

/**
 * Parse a workflow's dorny `changes` filters — TWO-LEVEL (workflow YAML → the `with.filters` string), never regex.
 * A YAML alias nests a list, which paths-filter flattens, and so does this.
 */
function filtersOf(workflow: string): Record<string, string[]> {
	// biome-ignore lint/suspicious/noExplicitAny: parsed-YAML shape is dynamic.
	const wf = Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows", workflow), "utf8")) as any
	for (const job of Object.values(wf.jobs)) {
		// biome-ignore lint/suspicious/noExplicitAny: parsed-YAML shape is dynamic.
		for (const step of (job as any).steps ?? []) {
			if (isInlineFilter(step)) {
				const filters = Bun.YAML.parse(step.with.filters) as Record<string, unknown[]>
				return Object.fromEntries(Object.entries(filters).map(([name, pats]) => [name, pats.flat(Infinity) as string[]]))
			}
		}
	}
	throw new Error(`no dorny/paths-filter step found in ${workflow}`)
}

/**
 * paths-filter's `some-with-excludes` verdict on one path: a pattern names it and no `!` pattern does. Without a
 * `!` pattern it is the default `some`, which the guard below holds every step with one to.
 */
function gatedBy(patterns: readonly string[]): (path: string) => boolean {
	const globs = (negated: boolean) => patterns.filter((p) => p.startsWith("!") === negated).map((p) => new Bun.Glob(p.replace(/^!/, "")))
	const [include, exclude] = [globs(false), globs(true)]
	return (path) => include.some((g) => g.match(path)) && !exclude.some((g) => g.match(path))
}

const manifestOf = (pkg: string) => JSON.parse(readFileSync(join(ROOT, dirOf(pkg), pkg, "package.json"), "utf8"))
const exportTargets = (e: unknown): string[] => (typeof e === "string" ? [e] : Object.values(e ?? {}).flatMap(exportTargets))
const SOURCE = /\.(ts|tsx|mts|js|mjs)$/
const INSTALLED = /(^|\/)(node_modules|dist)\//

/**
 * Files a change can touch: tracked, or untracked and not ignored. A filter only ever matches changed
 * tracked files, and an ignored tree (a local browser run's state, build output) can hold thousands.
 */
function listWalkable(root = ROOT): string[] {
	// The ceiling keeps git from taking an enclosing repository for one at `root`.
	const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(root) }
	const ls = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, env })
	if (!ls.success) throw new Error(`git ls-files exited ${ls.exitCode}: ${ls.stderr.toString().trim()}`)
	return ls.stdout
		.toString()
		.split("\0")
		.filter((f) => f && !INSTALLED.test(f) && existsSync(join(root, f)))
}
let walkable: string[] | undefined

/** Every walkable file under a repo-relative directory. */
function filesUnder(dir: string, files: readonly string[] = (walkable ??= listWalkable())): string[] {
	return files.filter((f) => f.startsWith(`${dir}/`))
}

/** The repo file a specifier names, trying TypeScript's extension and index rules. */
function resolveFile(base: string): string | undefined {
	const stem = base.replace(/\.js$/, "")
	return [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, join(base, "index.ts")].find(
		(c) => !INSTALLED.test(c) && existsSync(join(ROOT, c)) && statSync(join(ROOT, c)).isFile(),
	)
}

/**
 * A workspace's entry files for a subpath: its export targets, or, without `exports`, every file it holds but its
 * Markdown and its unit test files, which no import loads and only its own test runner collects.
 */
function entriesOf(pkg: string, sub: string | undefined): string[] {
	const dir = `${dirOf(pkg)}/${pkg}`
	const exports = manifestOf(pkg).exports
	if (exports === undefined) return filesUnder(dir).filter((f) => !/\.(test\.tsx?|md)$/.test(f))
	const hit = sub === undefined || typeof exports === "string" ? undefined : exports[`.${sub}`]
	return exportTargets(hit ?? exports).map((t) => join(dir, t))
}

const RUNS_IN = /\bbun run --cwd[= ]["']?(?:\$\{?\w+\}?\/)?packages\/([\w-]+)["']?(?:[ \t]+([\w:.-]+))?/g

/**
 * Every file a package can load, transitively: relative imports, `@pp/*` imports through the named
 * workspace's exports (Bun's own import scan; type-only imports load nothing), and the files a
 * `bun run --cwd packages/<x> <script>` in a script or manifest names (all of `<x>` when the script is
 * not one of its own); taking all of `<x>` for a named script would pull its tests and test config into
 * a runner's filter. A declared `@pp/*` dependency nothing imports by name counts through all its
 * entries. npm packages sit outside: a bump moves bun.lock, which every gate covers. `keep` picks the
 * package's own files the walk starts from: those a filter gates.
 */
function reachedFiles(target: string, keep: (file: string) => boolean = () => true): { files: Set<string>; packages: Set<string> } {
	const files = new Set<string>()
	const packages = new Set<string>()
	const named = new Set<string>()
	const queue = filesUnder(`${dirOf(target)}/${target}`).filter(keep)
	const add = (f: string) => {
		if (files.has(f)) return
		files.add(f)
		queue.push(f)
	}
	const enter = (pkg: string, entries: string[]) => {
		packages.add(pkg)
		for (const f of entries) add(f)
	}
	// Reach stops here: spawned binaries, computed dynamic imports and reads of another package's files by path are not followed.
	for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
		for (const [pkg, script] of runsNamedIn(file)) enter(pkg, scriptFiles(pkg, script))
		if (!SOURCE.test(file)) continue
		const { local, workspaces } = importsOf(file)
		for (const f of local) add(f)
		for (const [pkg, sub] of workspaces) {
			named.add(pkg)
			enter(pkg, entriesOf(pkg, sub))
		}
	}
	for (const pkg of transitiveDeps(target)) if (!named.has(pkg)) enter(pkg, entriesOf(pkg, undefined))
	return { files, packages }
}

/**
 * What `file` loads directly: its relative imports, `@pp/*` imports through the named workspace's exports, what a
 * `bun run --cwd` it names runs, and each relative `new URL(…, import.meta.url)` that `runtimeLoads` finds, as a
 * worker's entry is loaded. `unfollowed` holds its `#` imports, and every other load `runtimeLoads` finds that
 * `RUNTIME_LOADS` does not already list for the file.
 */
function loadsOf(file: string): { next: string[]; unfollowed: string[] } {
	const manifest = (pkg: string) => `${dirOf(pkg)}/${pkg}/package.json`
	const next = runsNamedIn(file).flatMap(([pkg, script]) => [...scriptFiles(pkg, script), manifest(pkg)])
	if (!SOURCE.test(file)) return { next, unfollowed: [] }
	const { local, workspaces, mapped } = importsOf(file)
	next.push(...local, ...workspaces.flatMap(([pkg, sub]) => [...entriesOf(pkg, sub), manifest(pkg)]))
	const unfollowed = mapped.map((spec) => `${file}: import ${spec}`)
	for (const site of runtimeLoads(readFileSync(join(ROOT, file), "utf8"))) {
		const url = /^url (\.\.?\/\S+)$/.exec(site)?.[1]
		const hit = url === undefined ? undefined : resolveFile(join(dirname(file), url))
		if (hit !== undefined) next.push(hit)
		else if (!RUNTIME_LOADS[file]?.includes(site)) unfollowed.push(`${file}: ${site}`)
	}
	return { next, unfollowed }
}

/** Every file `entry` loads, itself included, following `loadsOf`; and the loads it could not follow. */
function loadedFrom(entry: string): { files: Set<string>; unfollowed: string[] } {
	const files = new Set([entry])
	const queue = [entry]
	const unfollowed: string[] = []
	for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
		const loads = loadsOf(file)
		unfollowed.push(...loads.unfollowed)
		for (const f of loads.next.filter((f) => !files.has(f))) {
			files.add(f)
			queue.push(f)
		}
	}
	return { files, unfollowed }
}

const isWorkspace = (pkg: string) => existsSync(join(ROOT, dirOf(pkg), pkg, "package.json"))

/** The workspaces, with an optional script, that a script, manifest or source file runs with `bun run --cwd`. */
function runsNamedIn(file: string): [string, string | undefined][] {
	if (!/(\.sh|\/package\.json)$/.test(file) && !SOURCE.test(file)) return []
	return [...readFileSync(join(ROOT, file), "utf8").matchAll(RUNS_IN)]
		.filter(([, pkg]) => pkg !== undefined && isWorkspace(pkg))
		.map(([, pkg, script]) => [pkg as string, script])
}

/** The files a workspace script loads: those its command names, or all of the package when the script is not one of its own. */
function scriptFiles(pkg: string, script: string | undefined): string[] {
	const dir = `${dirOf(pkg)}/${pkg}`
	const command = manifestOf(pkg).scripts?.[script ?? ""]
	if (typeof command !== "string") return filesUnder(dir)
	return [...command.matchAll(/[\w./-]+\.(?:ts|mts|js|mjs|sh)\b/g)].flatMap(([token]) => resolveFile(join(dir, token)) ?? [])
}

/**
 * A source file's imports: the repo files its relative specifiers name, the workspaces its `@pp/*` specifiers name, with
 * subpath, and its `#` specifiers, which a manifest's `imports` map resolves and this walk does not.
 */
function importsOf(file: string): { local: string[]; workspaces: [string, string][]; mapped: string[] } {
	const local: string[] = []
	const workspaces: [string, string][] = []
	const loader = file.endsWith(".tsx") ? "tsx" : /\.m?js$/.test(file) ? "js" : "ts"
	// The scan rejects a shebang line.
	const code = readFileSync(join(ROOT, file), "utf8").replace(/^#!.*/, "")
	const specs = new Bun.Transpiler({ loader }).scanImports(code).map((i) => i.path)
	for (const spec of specs) {
		if (spec.startsWith(".")) {
			const hit = resolveFile(join(dirname(file), spec))
			if (hit) local.push(hit)
			continue
		}
		const [, pkg, rest] = /^@pp\/([\w-]+)(\/.*)?$/.exec(spec) ?? []
		if (pkg && isWorkspace(pkg)) workspaces.push([pkg, rest ?? ""])
	}
	return { local, workspaces, mapped: specs.filter((spec) => spec.startsWith("#")) }
}

/**
 * For every package a filter gates whole (`packages/<x>/**`), the files its gated files can load, and the
 * manifests of the workspaces they reach, that the filter leaves out; and the same for every source file
 * the filter names by its full path. A file a `!` pattern leaves out is no start, but one a gated file
 * loads is a gap. `companions` are the filters ORed with this one into the same job's gate: what they gate
 * is no gap.
 */
function closureGaps(patterns: string[], ...companions: string[][]): string[] {
	const verdicts = [patterns, ...companions].map(gatedBy)
	const gated = (path: string) => verdicts.some((verdict) => verdict(path))
	const gaps = new Set<string>()
	const targets = patterns.map((p) => /^(?:packages|apps)\/([^/]+)\/\*\*$/.exec(p)?.[1]).filter((x): x is string => Boolean(x))
	for (const target of targets) {
		const { files, packages } = reachedFiles(target, gated)
		for (const pkg of packages) files.add(`${dirOf(pkg)}/${pkg}/package.json`)
		for (const f of files) if (!gated(f)) gaps.add(f)
	}
	for (const named of patterns.filter((p) => !/[*!]/.test(p) && SOURCE.test(p) && existsSync(join(ROOT, p))))
		for (const f of loadedFrom(named).files) if (!gated(f)) gaps.add(f)
	return [...gaps].sort()
}

/** Filters whose verdict a job of the workflow reads through the changes job's outputs of a paths-filter step. */
function readFilters(file: string): string[] {
	const wf = workflow(file)
	const outputs: Record<string, string> = wf.jobs.changes?.outputs ?? {}
	const filterSteps = new Set(
		// biome-ignore lint/suspicious/noExplicitAny: parsed-YAML shape is dynamic.
		(wf.jobs.changes?.steps ?? []).filter((s: any) => isInlineFilter(s)).map((s: any) => s.id),
	)
	const jobs = Object.entries(wf.jobs as Record<string, unknown>).filter(([name]) => name !== "changes")
	const outs = jobs.flatMap(([, job]) => [...JSON.stringify(job).matchAll(/needs\.changes\.outputs\.([\w-]+)/g)].map((m) => m[1] ?? ""))
	const read = outs
		.flatMap((out) => [...(outputs[out] ?? "").matchAll(/steps\.([\w-]+)\.outputs\.([\w-]+)/g)])
		.filter(([, step]) => filterSteps.has(step))
		.map(([, , filter]) => filter ?? "")
	return [...new Set(read)]
}

/** Every `ref` a workflow's jobs pass, to a step or a called workflow, as [where, what uses it, ref]. */
function refsOf(file: string, jobs: Record<string, { with?: { ref?: unknown }; steps?: Step[] }>): [string, string, unknown][] {
	return Object.entries(jobs).flatMap(([name, job]) => [
		...(job.with?.ref === undefined ? [] : [[`${file} → ${name}`, "a called workflow", job.with.ref] as [string, string, unknown]]),
		...(job.steps ?? [])
			.filter((step) => step.with?.ref !== undefined)
			.map((step): [string, string, unknown] => [`${file} → ${name}: ${step.uses}`, step.uses ?? "", step.with?.ref]),
	])
}

/**
 * The unit test files and Markdown a heavy gate leaves out: only each package's own test runner collects the
 * former, and the unit job runs every one on every pull request; no job reads the latter.
 */
const UNIT_TESTS = ["!**/src/**/*.test.ts", "!**/src/**/*.test.tsx", "!**/scripts/**/*.test.ts", "!**/test/unit/**", "!**/*.md"]

const FILTER_WORKFLOWS = [
	"pr-quick.yml",
	"bridge-contracts.yml",
	"actionlint.yml",
	"pp-env.yml",
	"local-stack.yml",
	"pool-client.yml",
	"web.yml",
	"enclave.yml",
]

/**
 * The check-run each PR workflow's aggregator job produces. Branch protection matches these by
 * name, so a renamed job that is not repointed there blocks every merge; this pin fails first.
 */
const AGGREGATOR_CHECKS: Record<string, string> = {
	"pr-quick.yml": "quality-status",
	"bridge-contracts.yml": "bridge-contracts-status",
	"actionlint.yml": "actionlint-status",
	"pp-env.yml": "pp-env-status",
	"local-stack.yml": "local-stack-status",
	"pool-client.yml": "pool-client-status",
	"web.yml": "web-status",
	"enclave.yml": "enclave-status",
}

// biome-ignore lint/suspicious/noExplicitAny: parsed-YAML shape is dynamic.
const workflow = (file: string): any => Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows", file), "utf8"))

type Step = { id?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> }
const actionSteps = (action: string): Step[] =>
	Bun.YAML.parse(readFileSync(join(ROOT, ".github/actions", action, "action.yml"), "utf8")).runs.steps

/**
 * The actions a composite action calls: through a nested `uses: ./.github/actions/<name>`, or by
 * running `$GITHUB_ACTION_PATH/../<name>/<file>`. Every mention of the action's path must be
 * `$GITHUB_ACTION_PATH/<file>` or that sibling form: any other spelling (`${{ github.action_path }}`,
 * braces, `env.`) is refused, since a sibling it names would go unseen.
 */
function actionsRunBy(action: string): string[] {
	const text = readFileSync(join(ROOT, ".github/actions", action, "action.yml"), "utf8")
	const runs = (text.match(/\S*(?:GITHUB_ACTION_PATH|action_path)\S*/gi) ?? []).flatMap((ref) => {
		const path = /^"?\$GITHUB_ACTION_PATH\/(?:\.\.\/([\w-]+)\/)?[\w.-]+"?$/.exec(ref)
		if (path === null) throw new Error(`${action}: ${ref} is not $GITHUB_ACTION_PATH/<file> or $GITHUB_ACTION_PATH/../<action>/<file>`)
		return path[1] === undefined ? [] : [path[1]]
	})
	const uses = actionSteps(action).flatMap((step) => step.uses?.match(/^\.\/\.github\/actions\/([\w-]+)$/)?.[1] ?? [])
	return [...new Set([...runs, ...uses])]
}

type Job = { if?: string; uses?: string; needs?: string | string[]; steps?: Step[] }
const LOCAL_ACTION = /^\.\/\.github\/actions\/([\w-]+)$/
const LOCAL_WORKFLOW = /^\.\/\.github\/workflows\/([\w.-]+)$/

/**
 * Every local action a job runs: its steps', a called workflow's jobs', and what each of those runs in
 * turn. A called workflow's jobs carry no `if`: the caller's gate is the only one this check reads.
 */
function actionsOfJob(job: Job, found = new Set<string>(), load = workflow): Set<string> {
	const visit = (action: string): void => {
		if (found.has(action)) return
		found.add(action)
		for (const dep of actionsRunBy(action)) visit(dep)
	}
	if (job.uses !== undefined) {
		const called = LOCAL_WORKFLOW.exec(job.uses)?.[1]
		if (called === undefined) throw new Error(`a job calls ${job.uses}, not ./.github/workflows/<file>`)
		for (const [name, inner] of Object.entries(load(called).jobs) as [string, Job][]) {
			if (inner.if !== undefined) throw new Error(`${called} ${name}: a called workflow's job carries no if`)
			actionsOfJob(inner, found, load)
		}
		return found
	}
	for (const uses of (job.steps ?? []).flatMap((s) => (s.uses?.startsWith("./") ? [s.uses] : []))) {
		const action = LOCAL_ACTION.exec(uses)?.[1]
		if (action === undefined) throw new Error(`a step uses ${uses}, not ./.github/actions/<name>`)
		visit(action)
	}
	return found
}

const GATE = /^needs\.changes\.outputs\.([\w-]+) == 'true'$/
const STEP_OUTPUT = /^steps\.([\w-]+)\.outputs\.([\w-]+)(?: == 'true')?$/
const EXPRESSION = /^\$\{\{ (.+) \}\}$/
type ChangesJob = { outputs?: Record<string, string>; steps?: Step[] }

/**
 * The paths-filter keys any one of which runs a job. Only shapes whose keys provably run the job are
 * read: an `if` of `needs.changes.outputs.<out> == 'true'`, an output that ORs step outputs, and a
 * step whose script ORs `[ "$VAR" = "true" ]` tests into that output. An OR term of another shape
 * only adds runs, so it adds no key; any other `if` is refused.
 */
function filterKeysOf(wf: { jobs: Record<string, ChangesJob> }, job: Job): string[] {
	const out = GATE.exec(job.if ?? "")?.[1]
	if (out === undefined) throw new Error(`unsupported gate \`${job.if}\`: use needs.changes.outputs.<out> == 'true'`)
	const steps = wf.jobs.changes?.steps ?? []
	// A filter or OR step with an `if` of its own may not run on a pull request, and then no key it reads runs anything.
	// The shared `known` step only adds runs: its one filter names no path a job needs.
	const isFilter = (id: string) => steps.some((s) => s.id === id && s.if === undefined && isInlineFilter(s))
	const body = EXPRESSION.exec((wf.jobs.changes?.outputs?.[out] ?? "").trim())?.[1] ?? ""
	const terms = body.split(" || ").map((term) => STEP_OUTPUT.exec(term))
	if (terms.some((term) => term === null)) return []
	return terms.flatMap((term) => {
		const [, id = "", name = ""] = term ?? []
		return isFilter(id)
			? [name]
			: orredFilters(
					steps.find((s) => s.id === id),
					name,
					isFilter,
				)
	})
}

/** The filter keys a step's script ORs into its output `name`; none for a script of any other shape. */
function orredFilters(step: Step | undefined, name: string, isFilter: (id: string) => boolean): string[] {
	if (step?.if !== undefined) return []
	const echo = (value: string) => `\\s+echo "${name}=${value}" >> "\\$GITHUB_OUTPUT"\\n`
	const script = new RegExp(`^if (.+); then\\n${echo("true")}else\\n${echo("false")}fi\\n?$`)
	const vars = (script.exec(step?.run ?? "")?.[1]?.split(" || ") ?? []).map((test) => /^\[ "\$(\w+)" = "true" \]$/.exec(test)?.[1])
	if (vars.length === 0 || vars.includes(undefined)) return []
	return vars.flatMap((v) => {
		const [, id = "", key = ""] = STEP_OUTPUT.exec(EXPRESSION.exec(step?.env?.[v ?? ""] ?? "")?.[1] ?? "") ?? []
		return isFilter(id) ? [key] : []
	})
}

/** Every job a job waits on, directly or through others. */
function upstreamOf(jobs: Record<string, Job>, name: string, seen = new Set<string>()): Set<string> {
	for (const need of [jobs[name]?.needs ?? []].flat())
		if (!seen.has(need)) {
			seen.add(need)
			upstreamOf(jobs, need, seen)
		}
	return seen
}

/**
 * The jobs `name` waits on, directly or through others, whose `if` is not its own text: it runs only
 * when they run, so their conditions AND into the gate its filters are credited with.
 */
function otherConditionsUpstream(jobs: Record<string, Job>, name: string): string[] {
	return [...upstreamOf(jobs, name)].filter((n) => jobs[n]?.if !== undefined && jobs[n]?.if !== jobs[name]?.if)
}

/** The one `if` besides a gate that a job running a local action may carry: true on every pull request. */
const ON_EVERY_PR = "github.event_name == 'pull_request'"

/**
 * Each job of a PR workflow that runs a local action has no `if`, or `ON_EVERY_PR`, or is gated by
 * filters that cover every file of that action, and waits only on jobs with no `if` or its own.
 * Returns how many gated jobs it checked.
 */
function expectJobsCoverTheirActions(file: string, wf = workflow(file)): number {
	const filters = filtersOf(file)
	let checked = 0
	for (const [name, job] of Object.entries(wf.jobs) as [string, Job][]) {
		const files = [...actionsOfJob(job)].flatMap((a) => filesUnder(`.github/actions/${a}`))
		if (name === "changes" || files.length === 0) continue
		expect(otherConditionsUpstream(wf.jobs, name), `${file} ${name}: give the jobs it waits on its own if, or none`).toEqual([])
		if (job.if === undefined || job.if === ON_EVERY_PR) continue
		const keys = filterKeysOf(wf, job)
		expect(keys.length, `${file} ${name}: its if reads no filter`).toBeGreaterThan(0)
		const covered = (path: string) => keys.some((k) => gatedBy(filters[k] ?? [])(path))
		for (const path of files) expect(covered(path), `${file} ${name} runs ${path}`).toBe(true)
		checked++
	}
	return checked
}

/** Files outside a package that its shipped source imports by relative path, repo-relative. */
function importsOutside(pkg: string): string[] {
	const src = join(ROOT, "packages", pkg, "src")
	const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
	return files.flatMap((file) =>
		[...readFileSync(join(src, file), "utf8").matchAll(/from "(\.\.\/[^"]+)"/g)]
			.map((m) => relative(ROOT, join(src, dirname(file), m[1])))
			.filter((path) => !path.startsWith(`packages/${pkg}/`)),
	)
}

describe("CI aggregator check names", () => {
	test("each PR workflow's status job produces its documented check-run name", () => {
		for (const [file, name] of Object.entries(AGGREGATOR_CHECKS)) {
			const wf = workflow(file)
			expect(wf.jobs.status?.name, `${file}: jobs.status.name`).toBe(name)
			expect(wf.jobs.status?.if, `${file}: the aggregator must always run`).toBe("always()")
			// A required check cancelled by a stalled checkout blocks the merge until someone re-runs it.
			expect(wf.jobs.status?.["timeout-minutes"], `${file}: room for a stalled checkout`).toBe(10)
		}
	})

	// A job in `needs` whose result the aggregator never reads can be red under a green check.
	test("each aggregator reads the result of exactly the jobs it waits on", () => {
		for (const file of Object.keys(AGGREGATOR_CHECKS)) {
			const status = workflow(file).jobs.status
			const read = [...JSON.stringify(status.steps).matchAll(/needs\.([\w-]+)\.result/g)].map((m) => m[1])
			expect([...new Set(read)].sort(), file).toEqual([...status.needs].sort())
		}
	})

	test("the protection runbook renames onto exactly these names", async () => {
		const { RENAMES } = await import("./required-checks")
		for (const target of Object.values(RENAMES)) {
			expect(Object.values(AGGREGATOR_CHECKS), `rename target '${target}' must be a produced check`).toContain(target)
		}
	})
})

describe("CI behavior-gating guard", () => {
	test("a per-package workflow gates its package whole in a filter its jobs read", () => {
		const named = FILTER_WORKFLOWS.map((wf) => wf.replace(/\.yml$/, "")).filter((name) =>
			existsSync(join(ROOT, "packages", name, "package.json")),
		)
		expect(named.length).toBeGreaterThan(0)
		for (const name of named) {
			const filters = filtersOf(`${name}.yml`)
			// A manual-dispatch override output (`full`) is not a filter, even when a filter takes its name.
			expect(Object.keys(filters), `${name}.yml`).toEqual(expect.arrayContaining(readFilters(`${name}.yml`)))
			const read = readFilters(`${name}.yml`).flatMap((f) => filters[f] ?? [])
			expect(read, `${name}.yml`).toContain(`packages/${name}/**`)
		}
	})

	test("every filter that gates a package whole gates every file that package can load", () => {
		const gaps: Record<string, string[]> = {}
		for (const wf of FILTER_WORKFLOWS) {
			const filters = filtersOf(wf)
			// The filters each changes output ORs, as one job's gate.
			const outputs = Object.values(workflow(wf).jobs.changes.outputs as Record<string, string>)
			const gates = outputs.map((out) => [...out.matchAll(/steps\.filter\.outputs\.([\w-]+)/g)].map((m) => m[1] ?? ""))
			for (const [name, patterns] of Object.entries(filters)) {
				const companions = gates.filter((gate) => gate.includes(name)).flatMap((gate) => gate.filter((key) => key !== name))
				const left = closureGaps(patterns, ...[...new Set(companions)].map((key) => filters[key] ?? []))
				if (left.length > 0) gaps[`${wf} → ${name}`] = left
			}
		}
		expect(gaps).toEqual({})
	})

	// Walks the stack filter's import closure several times: a stalled host can pass bun's 5 s default.
	test("the closure pin names what a filter leaves out", () => {
		const stack = filtersOf("local-stack.yml")["stack"]
		const without = (drop: (p: string) => boolean) => closureGaps(stack.filter((p) => !drop(p)))
		const spec = without((p) => p.startsWith("packages/bridge-spec/"))
		expect(spec).toContain("packages/bridge-spec/package.json")
		expect(spec, "bridge-core imports @pp/bridge-spec/claim-secret").toContain("packages/bridge-spec/src/claim-secret.ts")
		expect(
			spec.every((f) => f.startsWith("packages/bridge-spec/")),
			spec.join(", "),
		).toBe(true)
		const core = without((p) => p === "packages/bridge-core/**")
		expect(core).toContain("packages/bridge-core/scripts/sandbox/index.ts")
		expect(core).toContain("packages/bridge-core/src/artifacts.ts")
		expect(without((p) => p.startsWith("contracts/"))).toContain(
			"contracts/bridge/aztec/token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json",
		)
		// A package without `exports` counts whole however it is named, and `bun run --cwd` reaches what its script runs.
		expect(entriesOf("e2e-kit", "/fixtures/egress")).toContain("packages/e2e-kit/fixtures/build-artifacts/handle.json")
		expect(closureGaps(["packages/e2e-kit/**"])).toContain("packages/bridge-core/scripts/sandbox/cli.ts")
		// An ignored file is never read, however much a local run leaves there. The probe goes through the
		// default inventory and imports a source file e2e-kit does not reach without it, found from the walk
		// itself: which files those are depends on the branch's dependency graph.
		walkable = undefined
		const reached = reachedFiles("e2e-kit").files
		const unreached = filesUnder("packages").find((f) => SOURCE.test(f) && !f.startsWith("packages/e2e-kit/") && !reached.has(f))
		if (unreached === undefined) throw new Error("every package source file is in e2e-kit's reach; the probe has nothing to import")
		const state = join(ROOT, "packages/e2e-kit/.e2e-state")
		mkdirSync(state, { recursive: true })
		const probes = mkdtempSync(join(state, "walk-probe-"))
		try {
			const ignored = relative(ROOT, join(probes, "probe.ts"))
			const spec = relative(dirname(ignored), unreached)
			writeFileSync(join(ROOT, ignored), `import ${JSON.stringify(spec)}\n`)
			expect(resolveFile(join(dirname(ignored), spec)), "the probe imports a file e2e-kit never reaches").toBe(unreached)
			walkable = undefined
			expect(reachedFiles("e2e-kit").files).not.toContain(unreached)
		} finally {
			walkable = undefined
			rmSync(probes, { recursive: true, force: true })
		}
		// An untracked file that is not ignored is listed before it is committed. It gets a repository of its
		// own, inside this checkout's ignored state: an untracked probe in the checkout could be listed by
		// another run walking it and be gone when read.
		const repo = mkdtempSync(join(state, "walk-repo-"))
		try {
			expect(() => listWalkable(repo), "a directory inside a repository is not one").toThrow(/git ls-files exited 128/)
			expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo }).success).toBe(true)
			mkdirSync(join(repo, "ignored"))
			writeFileSync(join(repo, ".gitignore"), "ignored/\n")
			for (const f of ["untracked.ts", "ignored/probe.ts"]) writeFileSync(join(repo, f), "")
			expect(listWalkable(repo).sort()).toEqual([".gitignore", "untracked.ts"])
		} finally {
			rmSync(repo, { recursive: true, force: true })
		}
		// A glob that names the directory but matches no file in it.
		expect(
			closureGaps([...stack.filter((p) => p !== "packages/run-isolation/src/**"), "packages/run-isolation/src/*/**/*.ts"]),
		).toContain("packages/run-isolation/src/process-group.ts")
	}, 30_000)

	// Under the default `some` quantifier a `!` pattern matches every path it does not name, so it would start the
	// gate on almost any change; only `some-with-excludes` reads it as an exclusion, and one that is final.
	test("a `!` pattern only under some-with-excludes, and every filter names a path it includes", () => {
		for (const wf of FILTER_WORKFLOWS) {
			const step = (workflow(wf).jobs.changes.steps as Step[]).find(isInlineFilter)
			for (const [name, pats] of Object.entries(filtersOf(wf))) {
				expect(
					pats.some((p) => !p.startsWith("!")),
					`${wf} → filter '${name}' includes nothing`,
				).toBe(true)
				if (pats.some((p) => p.startsWith("!")))
					expect(step?.with?.["predicate-quantifier"], `${wf} → filter '${name}' has a \`!\` pattern`).toBe("some-with-excludes")
			}
		}
	})

	test("every filter pattern names a path that exists", () => {
		for (const wf of FILTER_WORKFLOWS) {
			for (const [name, pats] of Object.entries(filtersOf(wf))) {
				for (const pattern of pats) {
					const fixed = pattern.replace(/^!/, "").split("*")[0].replace(/\/$/, "")
					expect(existsSync(join(ROOT, fixed)), `${wf} → ${name}: ${pattern}`).toBe(true)
				}
			}
		}
	})

	test("the PR workflows filter no base branch, and only their changes jobs read pull requests", () => {
		for (const file of FILTER_WORKFLOWS) {
			const wf = workflow(file)
			expect(wf.on.pull_request?.branches, `${file}: a base filter starves stacked PRs of CI`).toBeUndefined()
			expect(wf.permissions, file).toEqual({ contents: "read" })
			for (const [name, job] of Object.entries(wf.jobs) as [string, { permissions?: unknown }][]) {
				const want = name === "changes" ? { contents: "read", "pull-requests": "read" } : undefined
				expect(job.permissions, `${file} → ${name}`).toEqual(want)
			}
		}
	})

	// A push run keyed like a pull request's would cancel it or be cancelled by it, and a checkout of the
	// branch could test a commit newer than the run's; paths-filter alone needs the branch on a push.
	// Its base is the pushed branch, so a push diffs against its own `before`.
	test("the PR workflows also run on a push to main, keyed by commit and checking out that commit", () => {
		const commitKey = "-${{ github.event.pull_request.number || github.sha }}"
		for (const file of FILTER_WORKFLOWS) {
			const wf = workflow(file)
			expect(wf.on.push, file).toEqual({ branches: ["main"] })
			const filterSteps = Object.values(wf.jobs as Record<string, { steps?: Step[] }>).flatMap((job) =>
				(job.steps ?? []).filter((step) => step.uses?.startsWith("dorny/paths-filter@")),
			)
			expect(filterSteps.length, file).toBeGreaterThan(0)
			for (const step of filterSteps) expect(step.with?.base, `${file}: paths-filter base`).toBe("${{ github.ref }}")
			expect(wf.concurrency.group, file).toEndWith(commitKey)
			expect(wf.concurrency["cancel-in-progress"], file).toBe(true)
			for (const [where, uses, ref] of refsOf(file, wf.jobs)) {
				const want = uses.startsWith("dorny/paths-filter@") ? "github.ref" : "github.sha"
				expect(ref, where).toBe(`\${{ github.event.pull_request.head.sha || ${want} }}`)
			}
		}
	})

	test("the e2e kit build covers the kit and the files bridge-core bundles", () => {
		const kit = filtersOf("pr-quick.yml")["kit"]
		expect(kit).toContain("packages/e2e-kit/**")
		const outside = importsOutside("bridge-core")
		expect(outside.length, "bridge-core bundles the hub, registry and token artifacts from contracts/").toBeGreaterThan(0)
		for (const path of outside) expect(gatedBy(kit)(path), `kit must gate ${path}`).toBe(true)
		const wf = workflow("pr-quick.yml")
		expect(wf.jobs.changes.outputs["needs-kit-build"]).toBe("${{ steps.compute.outputs.needs-kit-build }}")
		expect(wf.jobs["build-e2e-kit"].if).toBe("needs.changes.outputs.needs-kit-build == 'true'")
	})

	test("web covers the app graph, the sandbox it boots, the contracts that sandbox compiles, its actions and the root config", () => {
		const web = filtersOf("web.yml")["web"]
		// The closure test above holds this filter to every file the app can load; this pins that it gates the app whole.
		expect(web, "web gates the app whole").toContain("apps/web/**")
		expect(web, "the kit's runner boots @pp/bridge-core/sandbox, which lives in scripts/").toContain("packages/bridge-core/scripts/**")
		expect(web, "the sandbox compiles the bridge from source (sandbox/forge.ts)").toContain("contracts/bridge/**")
		for (const path of importsOutside("bridge-core")) expect(gatedBy(web)(path), `web must gate ${path}`).toBe(true)
		for (const p of [
			"package.json",
			"bun.lock",
			"bunfig.toml",
			"vitest.base.ts",
			"patches/**",
			".github/workflows/web.yml",
			".github/actions/setup-aztec/**",
			".github/actions/setup-bun/**",
			".github/actions/setup-playwright/**",
		]) {
			expect(web, `web must gate ${p}`).toContain(p)
		}
		const wf = workflow("web.yml")
		const output = (key: string) =>
			`\${{ steps.override.outputs.full || steps.filter.outputs.${key} == 'true' || steps.known.outputs.unknown == 'true' }}`
		expect([wf.jobs.changes.outputs.web, wf.jobs.changes.outputs.e2e]).toEqual([output("web"), output("e2e")])
		expect([wf.jobs.build.if, wf.jobs.e2e.if]).toEqual(["needs.changes.outputs.web == 'true'", "needs.changes.outputs.e2e == 'true'"])
		// The browser suites gate what the build gates, less the unit test files and Markdown no browser loads.
		const e2e = filtersOf("web.yml")["e2e"] ?? []
		expect(e2e.filter((p) => !p.startsWith("!"))).toEqual(web.filter((p) => !p.startsWith("!")))
		expect(e2e.filter((p) => p.startsWith("!"))).toEqual([
			...web.filter((p) => p.startsWith("!")),
			...UNIT_TESTS,
			"!packages/e2e-kit/**/*.test.ts",
		])
		expect(wf.jobs.status.needs, "web-status waits on exactly the gate's jobs").toEqual(["changes", "build", "e2e", "e2e-experimental"])
		// Every shard runs the kit's planner over the same spec list, so the shards are disjoint and complete.
		const shards: number[] = wf.jobs.e2e.strategy.matrix.shard
		expect(shards).toEqual(shards.map((_, i) => i + 1))
		const suite = wf.jobs.e2e.steps.find((step: { name?: string }) => step.name === "Browser suite")
		expect(suite.run).toBe('bun run --cwd apps/web e2e --shard="$SHARD/$SHARDS"')
		expect(suite.env.SHARDS).toBe("${{ strategy.job-total }}")
	})

	// The experimental generation boots a stack of its own; only this job runs its browser suite, and web-status counts it.
	test("web runs the experimental browser suite in a job of its own, gated by its own filter and counted by web-status", () => {
		const wf = workflow("web.yml")
		const x = wf.jobs["e2e-experimental"]
		expect(wf.jobs.changes.outputs.experimental).toBe(
			"${{ steps.override.outputs.full || steps.filter.outputs.experimental == 'true' || steps.known.outputs.unknown == 'true' }}",
		)
		expect([x.needs, x.if]).toEqual([["changes"], "needs.changes.outputs.experimental == 'true'"])
		const suite = x.steps.find((step: Step & { name?: string }) => step.name === "Browser suite (experimental)")
		expect([suite.run, suite.env.PP_E2E_EXPERIMENTAL]).toEqual(["bun run --cwd apps/web e2e", "1"])
		// The same app on a stack the same kit boots, so web's paths, and the enclave code its signer runs as a child process.
		const filters = filtersOf("web.yml")
		const enclave = ["packages/tee-enclave/src/**", "packages/tee-enclave/package.json"]
		const included = (name: string) => (filters[name] ?? []).filter((p) => !p.startsWith("!"))
		const excluded = (name: string) => (filters[name] ?? []).filter((p) => p.startsWith("!"))
		expect(included("experimental")).toEqual([...included("web"), ...enclave])
		expect(excluded("experimental")).toEqual(excluded("e2e"))
		for (const [name, job] of Object.entries(wf.jobs) as [string, { steps?: Step[] }][])
			if (name !== "e2e-experimental") expect(JSON.stringify(job.steps ?? []), name).not.toContain("PP_E2E_EXPERIMENTAL")
		const aggregate = wf.jobs.status.steps.find((step: Step & { name?: string }) => step.name === "Aggregate results")
		expect(aggregate.env).toMatchObject({
			RUN_X: "${{ needs.changes.outputs.experimental }}",
			E2E_X: "${{ needs.e2e-experimental.result }}",
		})
		expect(aggregate.run).toContain('aggregate-status.sh "$CHANGES" "$RUN_X" "$E2E_X"')
		expect(aggregate.env).toMatchObject({ RUN_E2E: "${{ needs.changes.outputs.e2e }}", E2E: "${{ needs.e2e.result }}" })
		expect(aggregate.run).toContain('aggregate-status.sh "$CHANGES" "$RUN_E2E" "$E2E"')
	})

	// The workflows that build an artifact from the commit: a moved action could change what they build or check.
	test.each(["web.yml", "enclave.yml"])("%s pins every external action to a commit and never persists the checkout token", (file) => {
		for (const [name, job] of Object.entries(workflow(file).jobs) as [
			string,
			{ steps?: { uses?: string; with?: Record<string, unknown> }[] },
		][]) {
			for (const step of job.steps ?? []) {
				if (typeof step.uses !== "string" || step.uses.startsWith("./")) continue
				expect(step.uses, `${name}: a tag or branch can move under the same name`).toMatch(
					/^[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40}$/,
				)
				if (step.uses.startsWith("actions/checkout@")) expect(step.with?.["persist-credentials"], `${name}: checkout`).toBe(false)
			}
		}
	})

	test("bridge-contracts covers the contracts, the harness package, its graph, and the shared vitest config", () => {
		const contracts = filtersOf("bridge-contracts.yml")["contracts"]
		expect(contracts, "the Solidity + Noir sources").toContain("contracts/bridge/**")
		for (const pkg of ["bridge-core", "labelled-token"]) expect(contracts, pkg).toContain(`packages/${pkg}/**`)
		for (const p of [
			"vitest.base.ts",
			"package.json",
			"bun.lock",
			"bunfig.toml",
			"patches/**",
			".github/actions/setup-aztec/**",
			".github/actions/setup-bun/**",
			".github/actions/setup-foundry/**",
		]) {
			expect(contracts, `bridge-contracts must gate ${p}`).toContain(p)
		}
	})

	// The pin suites skip without the forge artifacts or anvil, and this is the one job that has both.
	test("the forge job runs every artifact pin and the deploy registry test behind its artifact checks, and its filter covers both", () => {
		const step = workflow("_bridge-contracts.yml").jobs.forge.steps.find((s: Step) => s.name?.startsWith("ABI pins"))
		const lines: string[] = step.run
			.trim()
			.split("\n")
			.filter((l: string) => !l.trim().startsWith("#"))
		const runs = [
			"bun run --cwd packages/bridge-core test -- factory-abi",
			"bun run --cwd packages/bridge-core test -- tee-pin",
			"bun run --cwd packages/testnet test -- src/creation.test.ts",
			"bun run --cwd packages/testnet test -- src/cli-deploy.test.ts",
			"bun run --cwd packages/testnet test -- src/tee-deploy.test.ts",
		]
		const checks = [
			"test -f contracts/bridge/evm/out/PortalFactory.sol/PortalFactory.json",
			"test -f contracts/bridge/evm/out/ProcessorPortalImpl.sol/ProcessorPortalImpl.json",
			"test -f contracts/bridge/evm/out/TeeRegistry.sol/TeeRegistry.json",
			"test -f contracts/bridge/evm/out/AztecFakes.sol/FakeRollup.json",
			"command -v anvil",
		]
		expect(lines.slice(0, checks.length), "the checks come first").toEqual(checks)
		for (const run of runs) expect(lines.indexOf(run), run).toBeGreaterThanOrEqual(checks.length)
		const steps: Step[] = workflow("_bridge-contracts.yml").jobs.forge.steps
		const at = (run: string) => steps.findIndex((s) => s.run?.trim() === run)
		const pinCheck = at("bun packages/bridge-core/scripts/expected-code.ts --check")
		expect(at("forge build"), "the job builds").toBeGreaterThanOrEqual(0)
		expect(pinCheck, "expected-code.json is checked against the build").toBeGreaterThan(at("forge build"))
		expect(pinCheck, "before the tests that read it").toBeLessThan(steps.findIndex((s) => s.name?.startsWith("ABI pins")))
		expect(
			at("bun packages/bridge-core/scripts/check-contract-sizes.ts"),
			"contract sizes are checked against the build",
		).toBeGreaterThan(at("forge build"))
		const contracts = filtersOf("bridge-contracts.yml").contracts
		for (const path of [
			"packages/testnet/creation-codes.json",
			"packages/testnet/runtime-pins.json",
			"packages/testnet/src/**",
			"packages/testnet/deployments/**",
			"packages/sepolia-fork/src/**",
			"packages/sepolia-fork/package.json",
			"packages/asp-bot/src/**",
			"packages/asp-bot/package.json",
			"packages/pp-env/toolchain.json",
			"packages/pp-env/package.json",
		])
			expect(contracts, path).toContain(path)
	})

	// A job must re-run when anything it executes changes, including an action reached only through
	// another action's script or through a called workflow.
	test("each gated job's filters cover every file of every local action it runs", () => {
		expect(actionsRunBy("ppv2-fetch")).toEqual(["setup-foundry"])
		expect(actionsRunBy("bridge-evm-build")).toEqual(["setup-foundry"])
		const prWorkflows = readdirSync(join(ROOT, ".github/workflows")).filter(
			(f) => !f.startsWith("_") && "pull_request" in workflow(f).on,
		)
		// The nightly's suites start through its plan, not a changes output; its own test covers each suite's actions.
		const gated = prWorkflows.filter((f) => workflow(f).jobs.changes !== undefined && f !== "nightly.yml")
		expect(gated.sort(), "every PR workflow with a changes job is listed").toEqual([...FILTER_WORKFLOWS].sort())
		expect(gated.reduce((n, file) => n + expectJobsCoverTheirActions(file), 0)).toBeGreaterThan(gated.length)
	})

	test("the guard refuses each way a pull request could skip a job it credits", () => {
		const web = () => structuredClone(workflow("web.yml"))
		const refusals: [string, (wf: ReturnType<typeof web>) => void, RegExp][] = [
			[
				"an upstream gate on another output",
				(wf) => {
					wf.jobs.changes.outputs.kit = wf.jobs.changes.outputs.web
					wf.jobs.build.if = "needs.changes.outputs.kit == 'true'"
					wf.jobs.e2e.needs = [...wf.jobs.e2e.needs, "build"]
				},
				/e2e: give the jobs it waits on its own if/,
			],
			[
				"an ungated relay with a condition in another spelling",
				(wf) => {
					wf.jobs.relay = { needs: "changes", if: "needs['changes'].outputs.web != 'true'" }
					wf.jobs.e2e.needs = [...wf.jobs.e2e.needs, "relay"]
				},
				/e2e: give the jobs it waits on its own if/,
			],
			[
				"a gate in another spelling",
				(wf) => (wf.jobs.build.if = "needs['changes'].outputs.web == 'true' && github.event_name == 'workflow_dispatch'"),
				/unsupported gate/,
			],
			[
				"a filter step that skips pull requests",
				(wf) => (wf.jobs.changes.steps.find((s: Step) => s.id === "filter").if = "github.event_name == 'workflow_dispatch'"),
				/build: its if reads no filter/,
			],
		]
		expect(expectJobsCoverTheirActions("web.yml", web())).toBe(3)
		for (const [what, edit, message] of refusals) {
			const wf = web()
			edit(wf)
			expect(() => expectJobsCoverTheirActions("web.yml", wf), what).toThrow(message)
		}
		const quick = structuredClone(workflow("pr-quick.yml"))
		quick.jobs.changes.steps.find((s: Step) => s.id === "compute").if = "github.event_name == 'workflow_dispatch'"
		expect(() => expectJobsCoverTheirActions("pr-quick.yml", quick), "an OR step that skips pull requests").toThrow(
			/build-e2e-kit: its if reads no filter/,
		)
		const skipped = (file: string) => {
			const wf = workflow(file)
			wf.jobs.forge.if = "github.event_name == 'workflow_dispatch'"
			return wf
		}
		expect(() => actionsOfJob({ uses: "./.github/workflows/_bridge-contracts.yml" }, new Set(), skipped)).toThrow(
			/forge: a called workflow/,
		)
	})

	test("pp-env covers its package, its graph, the shared vitest config, testnet's pins, and every action its suites job calls", () => {
		const ppEnv = filtersOf("pp-env.yml")["pp-env"]
		const calls: string[] = workflow("pp-env.yml")
			.jobs.suites.steps.map((step: { uses?: string }) => step.uses)
			.filter((uses: string | undefined) => uses?.startsWith("./.github/actions/"))
		expect(calls.length).toBeGreaterThan(0)
		for (const p of [
			...calls.map((c) => `${c.slice(2)}/**`),
			"vitest.base.ts",
			"package.json",
			"bun.lock",
			"bunfig.toml",
			"patches/**",
			// The smoke suite requires the fixture build to give TestToken's committed pin.
			"packages/testnet/pool-creation-codes.json",
		]) {
			expect(ppEnv, `pp-env must gate ${p}`).toContain(p)
		}
		expect(workflow("pp-env.yml").jobs.suites.if).toBe("needs.changes.outputs.pp-env == 'true'")
	})

	// A child process's entry is a path, which the import walk does not follow; every stack job that starts a policy
	// signer runs this one.
	test("local-stack gates the one child the local signer starts, by path, and every file that child loads", () => {
		const file = "packages/bridge-core/scripts/local-signer.ts"
		const code = readFileSync(join(ROOT, file), "utf8")
		// Backstops for the walk below. However a child's path is built, it is written as relative literals, so a new
		// child, or an entry built another way, fails here first. The enclave fence pins the exact entry.
		const outside = [...code.matchAll(/["'`](\.\.?\/[^"'`\s]+)["'`]/g)]
			.map((m) => join(dirname(file), m[1] ?? ""))
			.filter((p) => !p.startsWith("packages/bridge-core/"))
		expect(outside, "one path outside the package: the child's entry").toHaveLength(1)
		expect(code, "no path assembled from bare `..` segments").not.toMatch(/["'`]\.\.["'`]/)
		const launchers = /(?<![\w.$])(?:spawn\w*|exec\w*|fork)\s*\(|\bBun\s*\.\s*(?:spawn\w*|\$)|\bnew\s+Worker\b/g
		expect(code.match(launchers), "one launcher call").toEqual(["spawnWatched("])
		expect(code, "no other launcher module").not.toMatch(/child_process|worker_threads/)
		// Named once to import and once to call, the launcher has no alias; built once and passed once, the arguments are
		// never changed in between.
		for (const [name, uses] of [
			["spawnWatched", 2],
			["args", 2],
			["MOCK_ENCLAVE", 2],
		] as const)
			expect(code.match(new RegExp(`\\b${name}\\b`, "g")), name).toHaveLength(uses)
		expect(code).toContain('const args = ["--no-env-file", MOCK_ENCLAVE]')
		expect(code).toContain("spawnWatched(process.execPath, args,")
		const entry = outside[0] ?? ""
		expect(existsSync(join(ROOT, entry)), entry).toBe(true)
		const stack = filtersOf("local-stack.yml")["stack"] ?? []
		expect(stack).toEqual(expect.arrayContaining(["packages/tee-enclave/src/**", "packages/tee-enclave/package.json"]))
		const { files, unfollowed } = loadedFrom(entry)
		expect(unfollowed, "loads the walk does not follow").toEqual([])
		// The request workers, which the enclave starts by URL, not by import.
		for (const worker of ["/worker-entry.ts", "/request-worker.ts"])
			expect(
				[...files].some((f) => f.endsWith(worker)),
				worker,
			).toBe(true)
		const gated = gatedBy(stack)
		expect([...files, "packages/tee-enclave/package.json"].filter((f) => !gated(f)).sort()).toEqual([])
	})

	// A job-level bound would also count setup and the pool fetch, which is cold on every run of a
	// pull request that changes the pin.
	test("local-stack bounds each integration suite on its step, under a 20 min job", () => {
		const stack = workflow("local-stack.yml").jobs.stack
		expect(stack["timeout-minutes"]).toBe(20)
		const step = stack.steps.find((s: { name?: string }) => s.name === "Integration suite")
		const map = /^\$\{\{ fromJSON\('(\{[^']+\})'\)\[matrix\.suite\] \|\| 20 \}\}$/.exec(step?.["timeout-minutes"])?.[1]
		expect(map, "the suite step's bound comes from a suite → minutes map").toBeDefined()
		const bounds: Record<string, number> = JSON.parse(map ?? "{}")
		const suites = readdirSync(join(ROOT, "packages/local-stack/test/integration"))
			.filter((f) => f.endsWith(".integration.test.ts"))
			.map((f) => f.slice(0, -".integration.test.ts".length))
			.sort()
		expect(Object.keys(bounds).sort()).toEqual(suites)
		for (const [suite, minutes] of Object.entries(bounds)) {
			expect(minutes, suite).toBeGreaterThanOrEqual(2)
			expect(minutes, suite).toBeLessThan(20)
		}
	})

	// A shard count the cases job does not expect fails there only after every shard's stack boot.
	test("local-stack shards the bridge stack suite and checks the cases of every shard's report", () => {
		const jobs = workflow("local-stack.yml").jobs
		const shards: number[] = jobs["bridge-stack"].strategy.matrix.shard
		expect(shards).toEqual(shards.map((_, i) => i + 1))
		const suite = jobs["bridge-stack"].steps.find((s: { name?: string }) => s.name === "Stack suite and smoke")
		expect(suite.env.SHARDS).toBe("${{ strategy.job-total }}")
		expect(suite.run).toContain("--shard=$SHARD/$SHARDS")
		expect(jobs["bridge-cases"].needs).toEqual(["changes", "bridge-stack"])
		const check = jobs["bridge-cases"].steps.find((s: { name?: string }) => s.name === "Every bridge case passed")
		expect(Number(/"\$\{#reports\[@\]\}" -eq (\d+)/.exec(check.run)?.[1]), "reports the cases job expects").toBe(shards.length)
		expect(check.run).toContain('check-cases.ts bridge "${reports[@]}"')
	})

	// The experimental generation boots a stack of its own; the default stack's jobs never pass --experimental.
	test("local-stack runs the experimental stack's policy and app-path cases in a job of its own, checked by name", () => {
		const jobs = workflow("local-stack.yml").jobs
		const x = jobs["stack-x"]
		expect(x.needs).toBe("changes")
		expect(x.if).toBe("needs.changes.outputs.stack == 'true'")
		const run = x.steps.find((s: { name?: string }) => s.name === "Policy and app-path cases")
		expect(run.run).toContain("bun run test:integration:stack --experimental test/integration/stack/policy.stack.test.ts")
		expect(run.run).toContain('check-cases.ts stack-x "$GITHUB_WORKSPACE/stack-x.json"')
		expect(jobs.status.needs).toContain("stack-x")
		for (const [name, job] of Object.entries(jobs) as [string, { steps?: { run?: string }[] }][])
			if (name !== "stack-x") expect(JSON.stringify(job.steps ?? []), name).not.toContain("--experimental")
	})

	// The job's guard compares the report with this list, so a file or case the list misses fails only
	// after a stack boot; here it fails in seconds, as does a pinned title its file no longer holds.
	test("local-stack runs every asp-bot integration file and pins each file's cases", () => {
		const step = workflow("local-stack.yml").jobs["asp-bot"].steps.find((s: { name?: string }) => s.name === "Integration suites")
		expect(step.run, "the step runs the package script on every file it includes").not.toMatch(/\.test\.ts/)
		const cases: Record<string, string[]> = JSON.parse(step.env.CASES)
		const pkg = join(ROOT, "packages/asp-bot")
		const files = (readdirSync(join(pkg, "test/integration"), { recursive: true }) as string[])
			.filter((f) => f.endsWith(".integration.test.ts"))
			.map((f) => `test/integration/${f}`)
			.sort()
		expect(Object.keys(cases).sort()).toEqual(files)
		for (const [file, titles] of Object.entries(cases)) {
			const source = readFileSync(join(pkg, file), "utf8")
			expect(titles.length, file).toBeGreaterThan(0)
			// Every case a file declares, which must title itself with a plain string so this can read it.
			const declared = [...source.matchAll(/^\s*(?:it|test)\b[\w.]*\(\s*(.)/gm)].map((m) => {
				const literal = m[1] === '"' ? /^"(?:[^"\\]|\\.)*"/.exec(source.slice((m.index ?? 0) + m[0].length - 1)) : null
				expect(literal, `${file}: a case titled by something other than a plain string`).not.toBeNull()
				return JSON.parse(literal?.[0] ?? '""') as string
			})
			expect([...declared].sort(), `${file}: the cases it declares are the ones pinned`).toEqual([...titles].sort())
		}
	})

	test("pool-client covers its package, pp-env whole, the shared test config, and every action its jobs call", () => {
		const poolClient = filtersOf("pool-client.yml")["pool-client"]
		const jobs = workflow("pool-client.yml").jobs
		const calls: string[] = [jobs.unit, jobs.suites]
			.flatMap((job: { steps: { uses?: string }[] }) => job.steps.map((step) => step.uses))
			.filter((uses: string | undefined) => uses?.startsWith("./.github/actions/"))
		expect(calls.length).toBeGreaterThan(0)
		// Its suites run pp-env's CLI and import pp-env's sources and fixtures by relative path;
		// setup-aztec reads the Aztec version from bridge-core's manifest.
		const roots = [
			"packages/pp-env/**",
			"packages/bridge-core/package.json",
			"vitest.base.ts",
			"package.json",
			"bun.lock",
			"bunfig.toml",
			"patches/**",
		]
		for (const p of [...calls.map((c) => `${c.slice(2)}/**`), ...roots]) {
			expect(poolClient, `pool-client must gate ${p}`).toContain(p)
		}
		for (const job of ["unit", "suites"]) expect(jobs[job].if, job).toBe("needs.changes.outputs.pool-client == 'true'")
	})
})

// A title on a public repo is written by whoever opens the PR: no write token, no secret, and the
// title reaches the script only through the environment.
test("commit-messages.yml runs on pull_request alone, re-judges every head and edit, title as data", () => {
	const wf = workflow("commit-messages.yml")
	expect(Object.keys(wf.on)).toEqual(["pull_request"])
	expect(wf.on.pull_request.types).toEqual(["opened", "edited", "reopened", "synchronize"])
	expect(wf.concurrency.group).toContain("github.event.pull_request.head.sha")
	expect(wf.permissions).toEqual({ contents: "read" })
	const job = wf.jobs["commit-messages"]
	expect(job.name).toBe("commit-messages-status")
	expect(job.permissions).toBeUndefined()
	type Step = { run?: string; env?: Record<string, string> }
	for (const step of job.steps as Step[]) expect(step.run ?? "").not.toContain("${{")
	const title = (job.steps as Step[]).find((s) => s.run === "bash scripts/ci-cd/lint-pr-title.sh")
	expect(title?.env).toEqual({ PR_TITLE: "${{ github.event.pull_request.title }}", PR_NUMBER: "${{ github.event.pull_request.number }}" })
	const commits = (job.steps as Step[]).find((s) => s.run?.startsWith("bash scripts/ci-cd/commitlint-own.sh"))
	expect(commits?.run).toBe('bash scripts/ci-cd/commitlint-own.sh "$HEAD_SHA" "$BASE_SHA" origin/main')
	expect(commits?.env).toEqual({
		BASE_SHA: "${{ github.event.pull_request.base.sha }}",
		HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
	})
})

// The excluded main needs every branch fetched, which fetch-depth 0 does.
test("Commitlint lints only the PR's own commits, excluding its base and main", () => {
	expect(workflow("commit-messages.yml").jobs["commit-messages"].steps[0].with["fetch-depth"]).toBe(0)
	const job = workflow("pr-quick.yml").jobs.commitlint
	expect(job.steps[0].with["fetch-depth"]).toBe(0)
	expect(job.steps.map((s: { run?: string }) => s.run)).toContain(
		'bash scripts/ci-cd/commitlint-own.sh "$HEAD_SHA" "$BASE_SHA" origin/main',
	)
})

describe("Noir crate manifest", () => {
	test("bridge-contracts gates every crate in contracts/crates.json, the manifest and its reader", async () => {
		const { loadManifest } = await import("./crates")
		const gated = gatedBy(filtersOf("bridge-contracts.yml")["noir"] ?? [])
		for (const path of ["contracts/crates.json", "scripts/ci-cd/crates.ts"]) expect(gated(path), path).toBe(true)
		for (const crate of loadManifest().crates) {
			expect(gated(`${crate.path}/Nargo.toml`), crate.name).toBe(true)
			if (crate.nargo && "check" in crate.nargo) expect(gated(crate.nargo.check), crate.nargo.check).toBe(true)
		}
	})

	test("the Noir jobs take their crates from the manifest", () => {
		const jobs = workflow("_bridge-noir.yml").jobs
		expect(jobs.parity.strategy.matrix.crate).toBe("${{ fromJSON(needs.crates.outputs.parity) }}")
		expect(jobs.txe.strategy.matrix.crate).toBe("${{ fromJSON(needs.crates.outputs.txe) }}")
		const runs = (job: string) => jobs[job].steps.map((step: { run?: string }) => step.run ?? "")
		expect(runs("noir")).toContain("bun scripts/ci-cd/crates.ts nargo-test")
		// Each job that fetches Noir dependencies checks its own fetch against the pins.
		for (const job of ["noir", "parity", "txe"])
			expect(
				runs(job).some((run: string) => /^ *bun scripts\/ci-cd\/crates\.ts check-pins "/m.test(run)),
				job,
			).toBe(true)
	})
})

type NightlyStep = Step & { "timeout-minutes"?: number | string }
const NIGHTLY_ACTION = /^\.\/\.nightly-ci\/\.github\/actions\/([^/]+)$/
type NightlyJob = {
	"timeout-minutes"?: number | string
	"cache-mode"?: string
	needs?: string | string[]
	if?: string
	strategy?: { "fail-fast"?: boolean; matrix?: unknown }
	outputs?: Record<string, string>
	steps: NightlyStep[]
}

/** A nightly job is bounded, reads caches only, keeps no credentials and calls this commit's actions. */
function expectNightlyJobReadsOnly(name: string, job: NightlyJob): void {
	// The suites' jobs take their bound from the plan, which nightly.test.ts holds to a positive slack.
	if (name === "suites") expect(job["timeout-minutes"]).toBe("${{ matrix.timeout }}")
	else expect(job["timeout-minutes"], name).toBeGreaterThan(0)
	expect(job["cache-mode"], `${name}: only reads caches`).toBe("read")
	for (const step of job.steps.filter((s) => s.uses)) {
		const uses = step.uses as string
		expect(uses, `${name}: actions/cache saves`).not.toMatch(/^actions\/cache@/)
		if (uses.startsWith("actions/checkout@")) expect(step.with?.["persist-credentials"], uses).toBe(false)
		if (uses.startsWith("./")) {
			expect(uses, "composite actions come from this workflow's commit").toMatch(/^\.\/\.nightly-ci\//)
			// An action of `run:` steps alone calls no cache action, so it takes no cache-save; the
			// job's `cache-mode: read`, required above, is what stops any save.
			const action = NIGHTLY_ACTION.exec(uses)?.[1]
			if (action === undefined || actionSteps(action).some((s) => s.uses !== undefined))
				expect(step.with?.["cache-save"], uses).toBe("false")
		}
	}
}

/** Every caching step of a composite action is off, or saves nothing, when the caller passes `cache-save: false`. */
function expectActionSavesNothing(action: string): void {
	for (const step of actionSteps(action)) {
		const uses = step.uses ?? ""
		if (/^actions\/cache(\/save)?@/.test(uses))
			expect(step.if, `${action}: a saving cache step must be off when cache-save is false`).toContain("inputs.cache-save != 'false'")
		if (uses.startsWith("oven-sh/setup-bun@")) expect(step.with?.["no-cache"], action).toBe("${{ inputs.cache-save == 'false' }}")
	}
}

// The nightly runs integration-branch code in main's cache scope: a cache it saved could poison
// main's own workflows, and a persisted token or secret would be in reach of that code.
test("the nightly reads only: restore-only caches, this commit's actions, no credentials, a timeout", () => {
	const text = readFileSync(join(ROOT, ".github/workflows/nightly.yml"), "utf8")
	const wf = workflow("nightly.yml")
	expect(wf.permissions).toEqual({ contents: "read" })
	expect(text).not.toContain("secrets.")
	expect(Object.keys(wf.on).sort()).toEqual(["pull_request", "schedule", "workflow_dispatch"])
	const jobs = Object.entries(wf.jobs) as [string, NightlyJob][]
	expect(jobs.map(([name]) => name)).toEqual(["changes", "plan", "suites", "status"])
	for (const [name, job] of jobs) expectNightlyJobReadsOnly(name, job)
	// Every composite action the job calls, so a new one cannot bring a saving cache along.
	const actions = jobs
		.flatMap(([, job]) => job.steps.map((s) => s.uses?.match(NIGHTLY_ACTION)?.[1]))
		.filter((name): name is string => Boolean(name))
	expect(actions).toContain("ppv2-fetch")
	expect(actions).toContain("setup-foundry")
	for (const action of actions) expectActionSavesNothing(action)
})

// A dispatch input interpolated into a script is shell injection; a wallet profile in an artifact
// would hand out a live wallet's store.
test("the nightly takes suite names as data and uploads only reports and logs, only on failure", () => {
	const text = readFileSync(join(ROOT, ".github/workflows/nightly.yml"), "utf8")
	const jobs = workflow("nightly.yml").jobs as Record<string, NightlyJob>
	const planRun = jobs.plan?.steps.find((s) => s.id === "plan")
	const job = jobs.suites as NightlyJob
	const steps = job.steps
	const at = (pick: (s: NightlyStep) => boolean) => steps.findIndex(pick)
	const runAt = at((s) => s.run?.includes("bun run nightly") === true)
	const dropAt = at((s) => s.run?.includes("-type l -print -delete") === true)
	const uploadAt = at((s) => s.uses?.startsWith("actions/upload-artifact@") === true)
	const [run, drop, upload] = [steps[runAt], steps[dropAt], steps[uploadAt]]
	// On a pull request the names are the changes job's, which come from its filters' names.
	expect(planRun?.env).toEqual({ SUITES: "${{ github.event_name == 'pull_request' && needs.changes.outputs.suites || inputs.suites }}" })
	// Whole scripts: a guard without its exit, or a cleanup that deletes nothing, still reads alike.
	expect(planRun?.run).toBe(
		[
			"plain='^[a-z0-9 -]*$'",
			"name='^[a-z0-9][a-z0-9-]*$'",
			"if [[ ! $SUITES =~ $plain ]]; then",
			'  echo "suites: names are lowercase letters, digits and dashes, separated by spaces" >&2',
			"  exit 1",
			"fi",
			'read -ra names <<< "$SUITES"',
			'for n in "${names[@]}"; do',
			"  if [[ ! $n =~ $name ]]; then",
			`    echo "suites: '$n' starts with a dash" >&2`,
			"    exit 1",
			"  fi",
			"done",
			'bun scripts/nightly.ts --plan "${names[@]}" >> "$GITHUB_OUTPUT"',
			"",
		].join("\n"),
	)
	expect(run?.env).toEqual({ SUITES: "${{ matrix.suites }}", PP_E2E_STATE_DIR: "${{ runner.temp }}/nightly-e2e" })
	expect(run?.run).toBe(['read -ra names <<< "$SUITES"', 'bun run nightly "${names[@]}"', ""].join("\n"))
	expect(run?.["timeout-minutes"]).toBe("${{ matrix.minutes }}")
	expect(drop?.run).toBe(
		[
			"shopt -s nullglob",
			'for run in "$STATE"/real-wallet-*; do',
			'  if [ -L "$run" ]; then rm -v -- "$run"; continue; fi',
			"  for p in test-results playwright-report sandbox.log stack.log build-wallet.log build-app.log; do",
			'    if [ -e "$run/$p" ] || [ -L "$run/$p" ]; then find "$run/$p" -type l -print -delete; fi',
			"  done",
			"done",
			"",
		].join("\n"),
	)
	// Context keys are case-insensitive, in either notation.
	expect(text.match(/inputs\s*(\.\s*suites\b|\[\s*['"]suites['"]\s*\])/gi)).toHaveLength(1)
	expect(runAt < dropAt && dropAt < uploadAt, "run, then drop symlinks, then upload").toBe(true)
	expect(steps.filter((s) => s.uses?.startsWith("actions/upload-artifact@"))).toHaveLength(1)
	expect([drop?.id, drop?.if, upload?.if]).toEqual(["drop", "failure()", "failure() && steps.drop.outcome == 'success'"])
	expect(upload?.with?.["retention-days"]).toBeGreaterThan(0)
	expect(upload?.with?.["retention-days"]).toBeLessThanOrEqual(7)
	const base = "${{ runner.temp }}/nightly-e2e/real-wallet-*/"
	const paths = String(upload?.with?.path).trim().split("\n")
	const allowed = ["test-results/", "playwright-report/", "sandbox.log", "stack.log", "build-wallet.log", "build-app.log"]
	expect(paths.filter((p) => !p.startsWith("!"))).toEqual(allowed.map((p) => base + p))
	expect(paths.filter((p) => p.startsWith("!"))).toEqual([`!${base}real-wallet/**`])
})

// The tested ref plans the jobs, so a branch's new suite runs in a dispatch of that branch; one job's
// failure must neither stop the others nor leave the run green.
test("the nightly runs the tested ref's plan at one commit, sets up each tool only on request, and reports every job", () => {
	const jobs = workflow("nightly.yml").jobs as Record<string, NightlyJob>
	const { plan, suites, status } = jobs as Record<string, NightlyJob>
	expect(plan?.outputs).toEqual({ sha: "${{ steps.tested.outputs.sha }}", matrix: "${{ steps.plan.outputs.matrix }}" })
	expect(suites?.needs).toBe("plan")
	expect(suites?.strategy).toEqual({ "fail-fast": false, matrix: "${{ fromJSON(needs.plan.outputs.matrix) }}" })
	const tested = suites?.steps[0]
	expect(tested?.uses).toStartWith("actions/checkout@")
	expect(tested?.with?.ref).toBe("${{ needs.plan.outputs.sha }}")
	const setups: Record<string, string> = {
		aztec: "setup-aztec",
		foundry: "setup-foundry",
		pool: "ppv2-fetch",
		chromium: "setup-playwright",
	}
	expect(Object.keys(setups).toSorted()).toEqual([...TOOLS].toSorted())
	const gated = (suites?.steps ?? []).filter((s) => s.if?.startsWith("matrix."))
	expect(gated.map((s) => [s.if, s.uses?.match(NIGHTLY_ACTION)?.[1]])).toEqual(
		expect.arrayContaining(Object.entries(setups).map(([tool, action]) => [`matrix.${tool}`, action])),
	)
	expect(gated).toHaveLength(TOOLS.length)
	const order = gated.map((s) => s.if)
	expect(order.indexOf("matrix.aztec"), "ppv2-fetch takes corepack from setup-aztec's Node 24").toBeLessThan(order.indexOf("matrix.pool"))
	expect([status?.needs, status?.if]).toEqual([["changes", "plan", "suites"], "always()"])
})

// A matrix leg GitHub cancels before any runner takes it still reads as success in `needs`, so the
// gate counts the legs itself; the token it reads them with stays out of reach of the tested ref.
test("the nightly gate counts every planned leg that passed, reading the run's jobs without the tested ref's code", () => {
	const jobs = workflow("nightly.yml").jobs as Record<string, NightlyJob & { permissions?: unknown }>
	const status = jobs.status
	expect(status?.permissions).toEqual({ actions: "read" })
	for (const [name, job] of Object.entries(jobs))
		if (name === "changes") expect(job.permissions).toEqual({ contents: "read", "pull-requests": "read" })
		else if (name !== "status") expect(job.permissions, name).toBeUndefined()
	// No checkout and no action: nothing of the tested ref runs beside the token.
	expect(status?.steps.filter((s) => s.uses !== undefined)).toEqual([])
	expect(status?.steps.map((s) => [s.env, s.run])).toEqual([
		[
			{
				GH_TOKEN: "${{ github.token }}",
				JOBS: "repos/${{ github.repository }}/actions/runs/${{ github.run_id }}/jobs?filter=latest",
				PLAN: "${{ needs.plan.result }}",
				MATRIX: "${{ needs.plan.outputs.matrix }}",
				EVENT: "${{ github.event_name }}",
				CHANGES: "${{ needs.changes.result }}",
				RUN: "${{ needs.changes.outputs.run }}",
			},
			[
				'if [ "$EVENT" = pull_request ]; then',
				'  echo "changes: $CHANGES, run: $RUN"',
				'  [ "$CHANGES" = success ]',
				'  if [ "$RUN" = false ]; then echo "no suite reads this change"; exit 0; fi',
				"fi",
				'echo "plan: $PLAN"',
				'[ "$PLAN" = success ]',
				`gh api --paginate "$JOBS" --jq '.jobs[] | "\\(.conclusion) \\(.name)"' > "$RUNNER_TEMP/jobs.txt"`,
				'cat "$RUNNER_TEMP/jobs.txt"',
				"planned=$(jq '.include | length' <<< \"$MATRIX\")",
				`passed=$(jq -r '.include[].name' <<< "$MATRIX" | { grep -cxFf - <(sed -n 's/^success //p' "$RUNNER_TEMP/jobs.txt") || true; })`,
				'echo "legs passed: $passed of $planned"',
				'[ "$planned" -gt 0 ] && [ "$passed" -eq "$planned" ]',
				"",
			].join("\n"),
		],
	])
})

// foundryup fetches an attestation at run time, and that endpoint's outage failed every job that
// used foundry-toolchain; setup-foundry checks the release archive against a committed hash instead.
test("no workflow or action installs Foundry through foundryup or foundry-toolchain", () => {
	const steps: [string, Step][] = [
		...readdirSync(join(ROOT, ".github/workflows")).flatMap((file) =>
			(Object.entries(workflow(file).jobs) as [string, { steps?: Step[] }][]).flatMap(([job, { steps }]) =>
				(steps ?? []).map((step): [string, Step] => [`${file} ${job}`, step]),
			),
		),
		...readdirSync(join(ROOT, ".github/actions")).flatMap((action) =>
			actionSteps(action).map((step): [string, Step] => [action, step]),
		),
	]
	expect(steps.some(([, step]) => step.uses?.endsWith("/setup-foundry"))).toBe(true)
	for (const [where, step] of steps) {
		expect(step.uses ?? "", where).not.toMatch(/^foundry-rs\/foundry-toolchain@/i)
		expect(step.run ?? "", where).not.toMatch(/foundryup/i)
	}
	// A step can reach it through a script, so the code of every shell script in the repository counts too.
	const scripts = (walkable ??= listWalkable()).filter((f) => f.endsWith(".sh"))
	expect(scripts).toContain(".github/actions/setup-foundry/install.sh")
	for (const script of scripts) {
		const code = readFileSync(join(ROOT, script), "utf8").replace(/^\s*#.*$/gm, "")
		expect(code, script).not.toMatch(/foundryup/i)
	}
})

// CI's bridge builds, the L1 suites and `demo:prepare` each write the pins; a bump must reach all three.
test("the forge library pins agree wherever they are written", () => {
	const pin = /\b(?:foundry-rs\/forge-std|OpenZeppelin\/openzeppelin-contracts)@[0-9a-f]+/g
	const files = [
		".github/actions/bridge-evm-build/action.yml",
		"contracts/bridge/evm/scripts/install-libs.sh",
		"packages/local-stack/src/prepare.ts",
	]
	const pins = files.map((file) => (readFileSync(join(ROOT, file), "utf8").match(pin) ?? []).sort())
	expect(pins[0]).toEqual([
		expect.stringMatching(/^OpenZeppelin\/openzeppelin-contracts@[0-9a-f]{40}$/),
		expect.stringMatching(/^foundry-rs\/forge-std@[0-9a-f]{40}$/),
	])
	for (const [i, p] of pins.entries()) expect(p, files[i]).toEqual(pins[0] as string[])
})

test("the unit-test workflow runs this suite", () => {
	const steps: { run?: string }[] = workflow("_unit-tests.yml").jobs["unit-tests"].steps
	expect(steps.map((step) => step.run)).toContain("bun run test:ci-gating")
})

// Every forge and Foundry anvil a run executes must hash to packages/pp-env/toolchain.json's pin, and CI
// runs the ones setup-foundry unpacks from its checked archive, so both must name one release and archive.
test("the unit job installs the Foundry release pp-env pins, from the archive it pins, and requires it", () => {
	const script = readFileSync(join(ROOT, ".github/actions/setup-foundry/install.sh"), "utf8")
	const pin = JSON.parse(readFileSync(join(ROOT, "packages/pp-env/toolchain.json"), "utf8"))
	const installed = [script.match(/^version=(\S+)$/m)?.[1], script.match(/^sha256=(\S+)$/m)?.[1]]
	expect(installed).toEqual([pin.version, pin.platforms["linux-x64"].archiveSha256])
	const steps: Step[] = workflow("_unit-tests.yml").jobs["unit-tests"].steps
	const foundry = steps.findIndex((s) => s.uses === "./.github/actions/setup-foundry")
	const tests = steps.findIndex((s) => s.run === "bun run test:all")
	expect([foundry >= 0 && foundry < tests, steps[tests]?.env?.PP_TESTNET_PINNED_FORGE]).toEqual([true, "required"])
})

// Each pull request saved its own copy of the browsers, readable only by it, and those copies
// pushed main's caches out under the repository's cache limit.
test("setup-playwright saves the browser cache only outside pull requests", () => {
	const action = readFileSync(join(ROOT, ".github/actions/setup-playwright/action.yml"), "utf8")
	const steps: { if?: string; uses?: string }[] = Bun.YAML.parse(action).runs.steps
	expect(
		steps.some((s) => /^actions\/cache@/.test(s.uses ?? "")),
		"actions/cache saves after every run",
	).toBe(false)
	const saves = steps.filter((s) => /^actions\/cache\/save@/.test(s.uses ?? ""))
	expect(saves).toHaveLength(2)
	// The whole expression: an added `||` clause would let a pull request save again.
	expect(saves[0]?.if).toBe(
		"steps.restore.outputs.cache-hit != 'true' && github.event_name != 'pull_request' && inputs.cache-save != 'false'",
	)
})

// A cache key is written once, by the first job to save it: a job that reaches only some of the nargo
// pins would fix a partial copy for every later run.
test("only the noir job saves the nargo cache, and never from a pull request", () => {
	const jobs: Record<string, { steps?: Step[] }> = { ...workflow("_bridge-contracts.yml").jobs, ...workflow("_bridge-noir.yml").jobs }
	const savers = Object.entries(jobs).flatMap(([name, job]) =>
		(job.steps ?? []).filter((s) => s.uses === "./.github/actions/nargo-cache" && s.with?.["cache-save"] !== "false").map(() => name),
	)
	expect(savers).toEqual(["noir"])
	const saving = actionSteps("nargo-cache").filter((s) => /^actions\/cache(\/save)?@/.test(s.uses ?? ""))
	expect(saving.map((s) => s.if)).toEqual(["inputs.cache-save != 'false' && github.event_name != 'pull_request'"])
})

// apt installs an archive already in its cache by size alone, so a restored archive is trusted only
// once its hash matches the signed index, and only main writes the cache it comes from.
test("setup-playwright checks each cached system archive against the index, and only main saves them", () => {
	const action = readFileSync(join(ROOT, ".github/actions/setup-playwright/action.yml"), "utf8")
	const steps: { id?: string; if?: string; uses?: string; run?: string; with?: { "restore-keys"?: string } }[] =
		Bun.YAML.parse(action).runs.steps
	const restore = steps.findIndex((s) => s.id === "restore-debs")
	const check = steps.findIndex((s) => s.run?.includes("apt-cache show") === true)
	const install = steps.findIndex((s) => s.run?.includes("install-deps chromium") === true)
	expect([restore >= 0, restore < check, check < install, steps[restore]?.with?.["restore-keys"]]).toEqual([true, true, true, undefined])
	expect(steps[check]?.run).toMatch(
		/sudo apt-get update[\s\S]*grep -qx "SHA256: \$sum"[\s\S]*sudo cp -- "\$f" \/var\/cache\/apt\/archives\//,
	)
	expect(action).not.toMatch(/allow-unauthenticated|AllowUnauthenticated|allow-insecure|--force-yes|AllowInsecureRepositories/)
	const mainOnly =
		"steps.version.outputs.image != '' && steps.restore-debs.outputs.cache-hit != 'true' && " +
		"github.ref == 'refs/heads/main' && github.event_name != 'pull_request' && inputs.cache-save != 'false'"
	const saves = steps.filter((s) => /^actions\/cache\/save@/.test(s.uses ?? ""))
	expect(saves[1]?.if?.replace(/\s+/g, " ").trim()).toBe(mainOnly)
})

// A manifest naming Playwright `catalog:` does not change when the catalog moves it to a release with
// new browsers, so an exact hit on a manifest hash would skip their download.
test("setup-playwright keys the browser cache on the installed Playwright version", () => {
	const action = readFileSync(join(ROOT, ".github/actions/setup-playwright/action.yml"), "utf8")
	const steps: { id?: string; uses?: string; with?: { key?: string } }[] = Bun.YAML.parse(action).runs.steps
	const restore = steps.findIndex((s) => s.id === "restore")
	expect(steps[restore]?.with?.key).toBe("${{ runner.os }}-playwright-${{ steps.version.outputs.version }}")
	expect(steps.findIndex((s) => s.id === "version")).toBeLessThan(restore)
	expect(steps.filter((s) => s.with?.key !== undefined).map((s) => s.with?.key)).not.toContainEqual(expect.stringContaining("hashFiles"))
})

describe("narrowed gates", () => {
	const known = () => Bun.YAML.parse(readFileSync(join(ROOT, ".github/known-paths.yml"), "utf8")).unknown as string[]

	// A gate that leaves out a path must still be started by a path it has never seen: a new directory, file kind
	// or package that some suite reads is unknown until a filter names it, and an unknown path runs everything.
	test("every PR workflow reads the shared fail-open filter beside its own, and every gate it feeds takes its verdict", () => {
		for (const file of FILTER_WORKFLOWS) {
			const changes = workflow(file).jobs.changes
			const steps: Step[] = changes.steps
			const filter = steps.find(isInlineFilter)
			const step = steps.find((s) => s.id === "known")
			expect(step, file).toEqual({
				uses: filter?.uses,
				id: "known",
				with: {
					ref: "${{ github.event.pull_request.head.sha || github.ref }}",
					base: "${{ github.ref }}",
					"predicate-quantifier": "some-with-excludes",
					filters: ".github/known-paths.yml",
				},
			})
			expect([filter?.with?.ref, filter?.with?.base], file).toEqual([step?.with?.ref, step?.with?.base])
			for (const [name, out] of Object.entries(changes.outputs as Record<string, string>)) {
				if (!out.includes("steps.filter.outputs.")) continue
				expect(out, `${file} → ${name}`).toEndWith(" || steps.known.outputs.unknown == 'true' }}")
				// paths-filter's outputs are the strings 'true' and 'false', and the second is truthy in an expression.
				for (const term of out.slice(4, -3).split(" || ").slice(1))
					expect(term, `${file} → ${name}: compare each verdict with 'true'`).toEndWith(" == 'true'")
			}
		}
		const compute = (workflow("pr-quick.yml").jobs.changes.steps as Step[]).find((s) => s.id === "compute")
		expect(compute?.env?.UNKNOWN).toBe("${{ steps.known.outputs.unknown }}")
		expect(compute?.run).toContain('|| [ "$UNKNOWN" = "true" ]; then')
	})

	test("the fail-open filter knows every path a PR filter names, and nothing it calls unread hides a gated file", () => {
		const [all, ...rest] = known()
		expect(all).toBe("**")
		expect(
			rest.every((p) => p.startsWith("!")),
			"the rest are exclusions",
		).toBe(true)
		const named = new Set(rest.map((p) => p.slice(1)))
		const included = FILTER_WORKFLOWS.flatMap((wf) => Object.values(filtersOf(wf)).flat()).filter((p) => !p.startsWith("!"))
		expect([...new Set(included)].filter((p) => !named.has(p)).sort(), "add these to .github/known-paths.yml").toEqual([])
		for (const p of rest) expect(existsSync(join(ROOT, (p.slice(1).split("*")[0] ?? "").replace(/[^/]*$/, ""))), p).toBe(true)
		const unknown = gatedBy(known())
		for (const path of [
			"tools/new.ts",
			"packages/new-package/src/index.ts",
			"packages/tee-policy/tsconfig.json",
			"packages/testnet/class-ids.json",
		])
			expect(unknown(path), `${path} is unknown, so it runs everything`).toBe(true)
		for (const path of [
			"packages/bridge-core/src/client/validity-request/link.ts",
			"packages/bridge-core/src/client/exits.test.ts",
			"README.md",
		])
			expect(unknown(path), path).toBe(false)
	})

	// Every heavy gate leaves a unit test file out on the strength of this job: it runs every workspace's unit tests on every pull request.
	test("the unit job runs on every pull request, whatever changed", () => {
		const unit = workflow("pr-quick.yml").jobs["unit-tests"]
		expect([unit.if, unit.uses]).toEqual([undefined, "./.github/workflows/_unit-tests.yml"])
		expect(workflow("_unit-tests.yml").jobs["unit-tests"].steps.map((s: Step) => s.run)).toContain("bun run test:all")
		for (const [file, name] of [
			["bridge-contracts.yml", "contracts"],
			["bridge-contracts.yml", "noir"],
			["local-stack.yml", "stack"],
			["web.yml", "e2e"],
			["web.yml", "experimental"],
			["pr-quick.yml", "kit"],
		] as const)
			expect(filtersOf(file)[name], `${file} → ${name}`).toEqual(expect.arrayContaining(UNIT_TESTS))
	})

	// The Noir jobs load no bridge-core TypeScript but the artifact parity script, so a change to the client starts none of them.
	test("bridge-contracts starts its Noir jobs on the crates and their scripts alone, and counts both groups", () => {
		const wf = workflow("bridge-contracts.yml")
		const noir = gatedBy(filtersOf("bridge-contracts.yml")["noir"] ?? [])
		for (const path of ["contracts/bridge/aztec/token_bridge_hub/src/main.nr", "packages/bridge-core/scripts/noir-artifact-parity.ts"])
			expect(noir(path), path).toBe(true)
		for (const path of ["packages/bridge-core/src/client/validity-request/link.ts", "contracts/bridge/evm/src/PortalFactory.sol"])
			expect(noir(path), path).toBe(false)
		expect([wf.jobs.noir.uses, wf.jobs.noir.if]).toEqual([
			"./.github/workflows/_bridge-noir.yml",
			"needs.changes.outputs.noir == 'true'",
		])
		expect([wf.jobs.suites.uses, wf.jobs.suites.if]).toEqual([
			"./.github/workflows/_bridge-contracts.yml",
			"needs.changes.outputs.contracts == 'true'",
		])
		expect(Object.keys(workflow("_bridge-noir.yml").jobs).sort()).toEqual([
			"crates",
			"noir",
			"parity",
			"sole-consumer",
			"token-gates",
			"txe",
		])
		expect(Object.keys(workflow("_bridge-contracts.yml").jobs).sort()).toEqual(["forge", "integration", "registry-network"])
		const run: string = wf.jobs.status.steps.find((s: Step) => s.run?.includes("aggregate-status.sh"))?.run ?? ""
		expect(wf.jobs.status.needs).toEqual(["changes", "suites", "noir"])
		expect(run).toContain('"${{ needs.changes.outputs.contracts }}" "${{ needs.suites.result }}"')
		expect(run).toContain('"${{ needs.changes.outputs.noir }}" "${{ needs.noir.result }}"')
	})

	// A unit file a job runs by name is left out of its gate with every other, so a filter of its own names it back.
	test("the forge job's pin tests and the bridge cases' unit files each start their job", () => {
		const forge = workflow("_bridge-contracts.yml").jobs.forge.steps.find((s: Step) => s.name?.startsWith("ABI pins"))
		const named = [...(forge.run as string).matchAll(/^ *bun run --cwd packages\/([\w-]+) test -- (\S+)$/gm)].map(([, pkg, arg]) =>
			arg?.includes("/") ? `packages/${pkg}/${arg}` : `packages/${pkg}/**/*${arg}*.test.ts`,
		)
		expect(filtersOf("bridge-contracts.yml")["pins"]).toEqual(named)
		const outputs = workflow("bridge-contracts.yml").jobs.changes.outputs
		expect(outputs.contracts).toContain("steps.filter.outputs.pins == 'true'")
		const jobs = workflow("local-stack.yml").jobs
		const check: string = jobs["bridge-cases"].steps.find((s: Step) => s.name === "Every bridge case passed")?.run ?? ""
		const files = /bun --bun vitest run ((?:src\/\S+\.test\.ts ?)+)/.exec(check)?.[1]?.trim().split(" ") ?? []
		expect(files.length).toBeGreaterThan(0)
		expect(filtersOf("local-stack.yml")["cases"]).toEqual(files.map((f) => `packages/bridge-core/${f}`))
		const cases = jobs.changes.outputs.cases as string
		for (const key of ["stack", "cases"]) expect(cases).toContain(`steps.filter.outputs.${key} == 'true'`)
		for (const job of ["bridge-stack", "bridge-cases"]) expect(jobs[job].if, job).toBe("needs.changes.outputs.cases == 'true'")
	})
})

// A pull request into the integration branch runs the suites its changes can break, on its head commit, and a newer push
// replaces that run; the scheduled and dispatched runs keep the ref, the names and the group they had.
describe("the nightly on a pull request", () => {
	const wf = () => workflow("nightly.yml")
	const suiteFilters = () => Object.entries(filtersOf("nightly.yml")).filter(([name]) => !name.startsWith("_"))

	test("runs on pull requests into oxide alone, cancels only that pull request's older run, and tests its head", () => {
		const { on, concurrency, jobs } = wf()
		expect(on.pull_request).toEqual({ branches: ["oxide"], types: ["opened", "reopened", "synchronize", "ready_for_review"] })
		expect(concurrency).toEqual({
			group: "${{ github.event_name == 'pull_request' && format('nightly-pr:{0}', github.event.pull_request.number) || format('nightly-{0}', inputs.ref || 'refs/heads/main') }}",
			"cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
		})
		const tested = "${{ github.event.pull_request.head.sha || inputs.ref || 'refs/heads/main' }}"
		const plan = jobs.plan as NightlyJob & { if?: string; needs?: string }
		expect([plan.steps[0]?.with?.ref, plan.steps.find((s) => s.id === "tested")?.env?.REF]).toEqual([tested, tested])
		expect([plan.needs, plan.if]).toEqual([
			"changes",
			"${{ !cancelled() && (github.event_name != 'pull_request' || needs.changes.outputs.run == 'true') }}",
		])
		expect(jobs.changes.if).toBe("github.event_name == 'pull_request'")
	})

	test("names one filter per suite, and plans every suite when a changed path is one no filter knows", () => {
		expect(
			suiteFilters()
				.map(([name]) => name)
				.sort(),
		).toEqual(SUITES.map((s) => s.name).sort())
		const steps: Step[] = wf().jobs.changes.steps
		const filter = steps.find(isInlineFilter)
		expect(filter?.with?.["predicate-quantifier"]).toBe("some-with-excludes")
		expect(steps.find((s) => s.id === "known")?.with).toEqual({
			"predicate-quantifier": "some-with-excludes",
			filters: ".github/known-paths.yml",
		})
		const pick = steps.find((s) => s.id === "pick")
		expect(pick?.env).toEqual({ MATCHED: "${{ steps.filter.outputs.changes }}", UNKNOWN: "${{ steps.known.outputs.unknown }}" })
		const script = (matched: string, unknown: string) => {
			const dir = mkdtempSync(join(ROOT, "packages/e2e-kit/.e2e-state/pick-"))
			try {
				const out = join(dir, "out")
				writeFileSync(out, "")
				const r = Bun.spawnSync(["bash", "-ec", pick?.run ?? ""], {
					env: { ...process.env, MATCHED: matched, UNKNOWN: unknown, GITHUB_OUTPUT: out },
				})
				expect(r.exitCode).toBe(0)
				return readFileSync(out, "utf8")
			} finally {
				rmSync(dir, { recursive: true, force: true })
			}
		}
		expect(script('["_base","sepolia-fork","real-wallet"]', "false")).toBe("suites=sepolia-fork real-wallet\nrun=true\n")
		expect(script('["_base"]', "false")).toBe("suites=\nrun=false\n")
		expect(script("[]", "true")).toBe("suites=\nrun=true\n")
	})

	// What no import walk reaches: the image build's inputs, the stack a suite boots, the app a browser tier builds, the
	// pool a suite fetches and deploys. Each is named as the pull-request workflow that owns it names it.
	test("a suite that builds the image, boots the stack, builds the app or fetches the pool gates what that reads", () => {
		const nightly = filtersOf("nightly.yml")
		const included = (patterns: readonly string[]) => patterns.filter((p) => !p.startsWith("!") && !p.startsWith(".github/workflows/"))
		const has = (suite: string, wf: string, filter: string) =>
			expect(nightly[suite], `${suite} ⊇ ${wf} → ${filter}`).toEqual(expect.arrayContaining(included(filtersOf(wf)[filter] ?? [])))
		has("enclave-reproducible", "enclave.yml", "enclave")
		for (const suite of ["local-stack-long-idle", "testnet-stack-rehearsal", "policy-recovery", "real-wallet"])
			has(suite, "local-stack.yml", "stack")
		has("real-wallet", "web.yml", "web")
		for (const suite of SUITES.filter((s) => s.tools.includes("pool")))
			expect(nightly[suite.name], suite.name).toContain("packages/pp-env/**")
	})

	// Each suite's filter is checked as a PR gate is: what its package and the files it names load, its tools' setup,
	// and the files its preparation and command run.
	test("each suite's filter gates what the suite loads, runs and sets up", () => {
		const gaps: Record<string, string[]> = {}
		for (const [name, patterns] of suiteFilters()) {
			const suite = SUITES.find((s) => s.name === name)
			if (suite === undefined) throw new Error(name)
			const gated = gatedBy(patterns)
			const left = [...closureGaps(patterns), ...suiteRuns(suite).filter((f) => !gated(f))]
			const missing = patterns.filter((p) => !existsSync(join(ROOT, (p.replace(/^!/, "").split("*")[0] ?? "").replace(/[^/]*$/, ""))))
			if (left.length + missing.length > 0) gaps[name] = [...left, ...missing.map((p) => `no such path: ${p}`)]
		}
		expect(gaps).toEqual({})
	}, 30_000)
})

const NIGHTLY_SETUPS: Record<string, string> = {
	aztec: "setup-aztec",
	foundry: "setup-foundry",
	pool: "ppv2-fetch",
	chromium: "setup-playwright",
}

/**
 * What a nightly suite runs that no import walk reaches: the files its preparation and command name, its package's
 * manifest and, for a bounded vitest suite, the config its files run through; its tools' setup actions; the runner.
 */
function suiteRuns(suite: (typeof SUITES)[number]): string[] {
	const named = [...(suite.prepare ?? []).flat(), ...suite.command]
		.flatMap((arg) => arg.split(/[\s"'$();&|]+/))
		.filter((t) => t.includes("/") && existsSync(join(ROOT, t)) && statSync(join(ROOT, t)).isFile())
	const config = suite.list?.argv.includes("vitest") ? [`${suite.cwd}/vitest.config.ts`] : []
	const own = suite.cwd === "." ? [] : [`${suite.cwd}/package.json`, ...config]
	const actions = ["setup-bun", ...suite.tools.map((t) => NIGHTLY_SETUPS[t] ?? t)].flatMap((a) => filesUnder(`.github/actions/${a}`))
	return [...named, ...own, ...actions, "scripts/nightly.ts", ".github/workflows/nightly.yml", "bun.lock"]
}
