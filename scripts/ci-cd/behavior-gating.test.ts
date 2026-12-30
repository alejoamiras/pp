/**
 * Anti-drift guard for the CI paths-filter gates. Each gate's target graph is recomputed from the
 * workspace manifests and the live filter must still cover it, so a new `@pp/*` dependency
 * added without gating it, or a `!` negation (dorny's some-quantifier footgun), fails here. The
 * npm packages the workspaces import sit outside that graph: a bump moves `bun.lock`, which every
 * gate covers. The unit-test workflow runs this file on every PR; the last test pins that.
 */
import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, normalize, relative } from "node:path"
import ts from "typescript"
import { ADVISORY_JOBS, JOBS, SUITES, TOOLS } from "../nightly"
import { RUNTIME_LOADS, runtimeLoads } from "./enclave-closure"
import { forgeTests, testCommand } from "./forge-tests"
import { EXPERIMENTAL_FILES } from "../../packages/bridge-core/scripts/check-cases"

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
function allWalkable(): string[] {
	walkable ??= listWalkable()
	return walkable
}

/** Every walkable file under a repo-relative directory. */
function filesUnder(dir: string, files: readonly string[] = (walkable ??= listWalkable())): string[] {
	return dir === "." ? [...files] : files.filter((f) => f.startsWith(`${dir}/`))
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
 * Every file a package can load, transitively, following `loadsOf` from its files that `keep` picks (those a
 * filter gates). A declared `@pp/*` dependency the walk never enters by name counts through all its entries.
 * npm packages sit outside: a bump moves bun.lock, which every gate covers.
 */
function reachedFiles(target: string, keep: (file: string) => boolean = () => true): { files: Set<string>; unfollowed: string[] } {
	const reached = reach(filesUnder(`${dirOf(target)}/${target}`).filter(keep))
	const unnamed = transitiveDeps(target).filter((pkg) => !reached.files.has(`${dirOf(pkg)}/${pkg}/package.json`))
	const deps = reach(unnamed.flatMap((pkg) => [...entriesOf(pkg, undefined), `${dirOf(pkg)}/${pkg}/package.json`]))
	return { files: new Set([...reached.files, ...deps.files]), unfollowed: [...reached.unfollowed, ...deps.unfollowed] }
}

/** The workspace directory (`packages/<x>` or `apps/<x>`) a repository path lies in. */
const workspaceOf = (file: string): string | undefined => /^((?:packages|apps)\/[^/]+)\//.exec(file)?.[1]

/** The nearest tsconfig.json at or above a file, which Bun and Vite read to load it, and each config it extends by path. */
function tsconfigOf(file: string): string[] {
	for (let dir = dirname(file); ; dir = dirname(dir)) {
		const at = dir === "." ? "tsconfig.json" : `${dir}/tsconfig.json`
		if (existsSync(join(ROOT, at))) return [at, ...extendedBy(at)]
		if (dir === ".") return []
	}
}

/** The tsconfig files a tsconfig extends by relative path, transitively; a package it extends moves bun.lock. */
function extendedBy(config: string): string[] {
	const extended = /"extends":\s*(\[[^\]]*\]|"[^"]*")/.exec(readFileSync(join(ROOT, config), "utf8"))?.[1] ?? "[]"
	return [...extended.matchAll(/"(\.[^"]*)"/g)].flatMap(([, rel = ""]) => {
		const path = normalize(join(dirname(config), rel.endsWith(".json") ? rel : `${rel}.json`))
		return [path, ...extendedBy(path)]
	})
}

/**
 * The files a `#` specifier loads: the target of the workspace manifest's `imports` map (its manifest alone when
 * the target is fetched code, which the manifest's fetch pins), else every source file below the literal
 * directory a Vite or Vitest alias in the workspace's configs names, whatever the computed rest of the path.
 */
function resolveMapped(file: string, spec: string): string[] | undefined {
	const dir = workspaceOf(file)
	if (dir === undefined) return undefined
	const target = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8")).imports?.[spec]
	if (typeof target === "string") return [resolveFile(join(dir, target)) ?? `${dir}/package.json`]
	const quoted = spec.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
	const alias = new RegExp(`find: /\\^${quoted}\\$/,\\s*replacement: join\\(root, ((?:"[^"]*",\\s*)*)`)
	const prefixes = ["vite.config.ts", "vitest.config.ts"]
		.filter((config) => existsSync(join(ROOT, dir, config)))
		.flatMap((config) => alias.exec(readFileSync(join(ROOT, dir, config), "utf8"))?.[1] ?? [])
		.map((args) => normalize([dir, ...[...args.matchAll(/"([^"]*)"/g)].map((m) => m[1])].join("/")))
	if (prefixes.length === 0) return undefined
	return prefixes.flatMap((prefix) => filesUnder(prefix).filter((f) => SOURCE.test(f) && !/\.test\.tsx?$/.test(f)))
}

/**
 * What `file` loads directly: its relative imports, `@pp/*` imports through the named workspace's exports and
 * manifest, its `#` imports (`resolveMapped`), what a `bun run --cwd` it names runs, each relative
 * `new URL(…, import.meta.url)` that `runtimeLoads` finds, as a worker's entry is loaded, and the tsconfig.json
 * that governs it. `unfollowed` holds the `#` imports nothing resolves, and every other load `runtimeLoads` finds
 * that `RUNTIME_LOADS` does not already list for the file.
 */
function loadsOf(file: string): { next: string[]; unfollowed: string[] } {
	const cached = LOADS.get(file)
	if (cached !== undefined) return cached
	const manifest = (pkg: string) => `${dirOf(pkg)}/${pkg}/package.json`
	const next = runsNamedIn(file).flatMap(([pkg, script]) => [...scriptFiles(pkg, script), manifest(pkg)])
	const unfollowed: string[] = []
	if (SOURCE.test(file)) {
		const { local, workspaces, mapped } = importsOf(file)
		next.push(...local, ...workspaces.flatMap(([pkg, sub]) => [...entriesOf(pkg, sub), manifest(pkg)]), ...tsconfigOf(file))
		for (const spec of mapped) {
			const hit = resolveMapped(file, spec)
			if (hit === undefined) unfollowed.push(`${file}: import ${spec}`)
			else next.push(...hit)
		}
		for (const site of runtimeLoads(plainSource(file))) {
			// A query (`?inline`, `?url`) asks a bundler for another form of the same file.
			const url = /^url (\.\.?\/\S+)$/.exec(site)?.[1]?.replace(/\?.*$/, "")
			const hit = url === undefined ? undefined : resolveFile(join(dirname(file), url))
			if (hit !== undefined) next.push(hit)
			else if (!RUNTIME_LOADS[file]?.includes(site)) unfollowed.push(`${file}: ${site}`)
		}
	}
	const loads = { next, unfollowed }
	LOADS.set(file, loads)
	return loads
}
const LOADS = new Map<string, { next: string[]; unfollowed: string[] }>()

const TSX = new Bun.Transpiler({ loader: "tsx" })
/** A source file's code without its comments, where a runner's name is prose, not a command. */
const TS = new Bun.Transpiler({ loader: "ts" })
const codeOf = (file: string): string =>
	(file.endsWith(".tsx") ? TSX : TS).transformSync(readFileSync(join(ROOT, file), "utf8").replace(/^#!.*/, ""))
/** A source file as `runtimeLoads` parses it: no shebang, JSX already compiled, and a test file's titles blank. */
function plainSource(file: string): string {
	const code = readFileSync(join(ROOT, file), "utf8").replace(/^#!.*/, "")
	const plain = file.endsWith(".tsx") ? TSX.transformSync(code) : code
	return /\.(?:test|spec)\.tsx?$/.test(file) ? withoutTitles(plain) : plain
}

/**
 * `code` with each suite's and case's title blank: a string literal, or a template without an expression, as the
 * first argument of a case's call (`namesACase`). A title names the case to its runner and loads nothing, so a loader's
 * name in one (`fork`, `Worker`, `URL`, `require`) is prose. A call in any other form keeps its arguments counted.
 */
function withoutTitles(code: string): string {
	const source = ts.createSourceFile("titles.ts", code, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
	const titles: ts.Node[] = []
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && namesACase(node.expression)) {
			const [title] = node.arguments
			if (title !== undefined && ts.isStringLiteralLike(title)) titles.push(title)
		}
		ts.forEachChild(node, visit)
	}
	visit(source)
	// Spliced from the end, so in source order: a callee's title can come after its call's in the walk.
	titles.sort((a, b) => a.getStart(source) - b.getStart(source))
	return titles.reduceRight((out, t) => `${out.slice(0, t.getStart(source))}""${out.slice(t.getEnd())}`, code)
}

const CASE = /^(?:describe|it|test|bench)$/
/** The modifiers bun:test, Vitest and Playwright read as a property: `test.skip`, `it.concurrent.only`, `test.describe.serial`. */
const MODIFIER = /^(?:only|skip|todo|fails|failing|fail|fixme|concurrent|sequential|serial|parallel|shuffle|describe)$/
/** Theirs that take an argument and return a case function: `describe.skipIf(c)`, `it.each(table)`, `test.extend(fixtures)`. */
const CURRIED = /^(?:each|for|if|skipIf|runIf|todoIf|failingIf|extend)$/
// Both lists are closed: a form they do not name keeps its title counted, so it can raise a count, never hide a load.

/**
 * A case function: `describe`, `it`, `test` or `bench` under any chain of those modifiers, the curried ones called
 * (`test.skipIf(c).each(table)`). A curried modifier's own arguments are no title, so they stay counted.
 */
function namesACase(e: ts.Expression): boolean {
	if (ts.isIdentifier(e)) return CASE.test(e.text)
	if (ts.isPropertyAccessExpression(e)) return MODIFIER.test(e.name.text) && namesACase(e.expression)
	return (
		ts.isCallExpression(e) &&
		ts.isPropertyAccessExpression(e.expression) &&
		CURRIED.test(e.expression.name.text) &&
		namesACase(e.expression.expression)
	)
}

/** Every file `starts` load, themselves included, following `loadsOf`; and the loads the walk could not follow. */
function reach(starts: Iterable<string>): { files: Set<string>; unfollowed: string[] } {
	const files = new Set(starts)
	const queue = [...files]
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

/** Every file `entry` loads, itself included, following `loadsOf`; and the loads it could not follow. */
const loadedFrom = (entry: string) => reach([entry])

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
 * The files a gate made of `filters` must start on and does not: everything `starts`, the gated files of a package
 * it gates whole, and every other source file it gates but a test can load (`loadsOf`; a test file loads when a
 * runner collects it, which `starts` holds), with every declared `@pp/*` dependency of a package it gates whole;
 * and each `#` import nothing resolves. A file a `!` pattern leaves out starts nothing, but
 * one a gated file loads is a gap. Spawned binaries, computed imports and reads by path stay outside the walk.
 */
function gateGaps(filters: readonly string[][], starts: readonly string[] = [], walkSources = true): string[] {
	const verdicts = filters.map(gatedBy)
	const gated = (path: string) => verdicts.some((verdict) => verdict(path))
	const targets = filters.flat().flatMap((p) => /^(?:packages|apps)\/([^/]+)\/\*\*$/.exec(p)?.[1] ?? [])
	const whole = targets.map((target) => reachedFiles(target, gated))
	const sources = walkSources ? allWalkable().filter((f) => SOURCE.test(f) && !/\.test\.tsx?$/.test(f) && gated(f)) : []
	const rest = reach([...sources, ...starts])
	const gaps = new Set<string>()
	for (const { files, unfollowed } of [...whole, rest]) {
		for (const f of files) if (!gated(f)) gaps.add(f)
		for (const load of unfollowed.filter((l) => l.includes(": import #"))) gaps.add(`unfollowed: ${load}`)
	}
	return [...gaps].sort()
}

/** `gateGaps` of one filter, with the filters ORed with it into the same job's gate. */
const closureGaps = (patterns: string[], ...companions: string[][]): string[] => gateGaps([patterns, ...companions])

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
 * The workspace unit test files a heavy gate leaves out: the unit job runs every one on every pull request, and the
 * runner model below holds each gate to the files its own jobs collect.
 */
const UNIT_TESTS = [
	"!packages/*/src/**/*.test.ts",
	"!packages/*/src/**/*.test.tsx",
	"!packages/*/scripts/**/*.test.ts",
	"!packages/*/test/unit/**/*.test.ts",
	"!apps/*/src/**/*.test.ts",
	"!apps/*/src/**/*.test.tsx",
	"!apps/*/scripts/**/*.test.ts",
]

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
// biome-ignore lint/suspicious/noExplicitAny: parsed-YAML shape is dynamic.
const readAction = (action: string): any => Bun.YAML.parse(readFileSync(join(ROOT, ".github/actions", action, "action.yml"), "utf8"))
const actionSteps = (action: string): Step[] => readAction(action).runs.steps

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

/**
 * Files a runner collects by pattern rather than by import: those below `dir` that match an `include` and no
 * `exclude`, and, when it has `filters`, contain one of them. Vitest reads its CLI filters as case-blind
 * substrings of the path below its root.
 */
type Collection = { label: string; dir: string; include: string[]; exclude: string[]; filters: string[] }

/** Vitest's default include, and Playwright's default test match. */
const TEST_FILE = "**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"
/** What `bun test` collects. */
const BUN_TEST_FILE = "**/*{.test,_test,.spec,_spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}"
const walks = (dir: string): Collection => ({ label: `${dir}/**`, dir, include: ["**"], exclude: [], filters: [] })

/** Every string literal a config's `key:` takes, alone or in a list, in any project; anything else in it fails. */
function configList(text: string, key: string): string[] | undefined {
	const found = [...text.matchAll(new RegExp(`\\b${key}: (\\[[^\\]]*\\]|[^,\\n}]+)`, "g"))]
	if (found.length === 0) return undefined
	return found.flatMap(([, value = ""]) => {
		const literals = /^\[/.test(value) ? value.slice(1, -1) : value
		if (literals.replace(/"[^"]*"|'[^']*'/g, "").replace(/[\s,]/g, "") !== "")
			throw new Error(`${key}: ${value.trim()} is not a string literal or a list of them`)
		return [...literals.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2] ?? "")
	})
}

/** A runner's include or exclude globs, relative to its root; an extglob or a glob reaching above the root fails. */
function includeGlobs(dir: string, globs: readonly string[]): string[] {
	return globs.map((glob) => {
		if (EXTGLOB.test(glob)) throw new Error(`${dir}: ${glob} is an extglob, which the guard does not read`)
		const rel = normalize(glob)
		if (rel === ".." || rel.startsWith("../")) throw new Error(`${dir}: ${glob} reaches outside ${dir}`)
		return rel
	})
}

/** A vitest run: its config's files narrowed by its filters, and the config and setup files it loads whatever they are. */
function vitestRun(dir: string, config: string, filters: string[]): Collection[] {
	const text = readFileSync(join(ROOT, dir, config), "utf8")
	// A config that spreads another's `test` takes its setup, and its include unless it names its own.
	const spread = spreadConfigs(dir, config, text).map((other) => vitestRun(dir, other, []))
	const setup = [
		...["setupFiles", "globalSetup"].flatMap((key) => configList(text, key) ?? []).map((f) => normalize(f)),
		...spread.flatMap(([, loads]) => loads?.include ?? []),
	]
	const named = configList(text, "include") ?? spread.flatMap(([own]) => own?.include ?? [])
	// A project that names no include takes vitest's default.
	const projects = text.includes("projects:") ? (text.match(/\bname: ["']/g) ?? []).length : 1
	const include = includeGlobs(dir, [...named, ...(new Set(named).size < projects || named.length === 0 ? [TEST_FILE] : [])])
	const exclude = includeGlobs(dir, configList(text, "exclude") ?? [])
	return [
		{ label: `${dir}/${config}`, dir, include, exclude, filters: filters.map((f) => f.replace(/^\.\//, "")) },
		{ label: `${dir}/${config} loads`, dir, include: [config, ...setup], exclude: [], filters: [] },
	]
}

/** The configs, relative to `dir`, whose `test` a vitest config spreads in by a relative import; `sharedTest` holds no file. */
function spreadConfigs(dir: string, config: string, text: string): string[] {
	return [...text.matchAll(/\.\.\.(\w+)(?:\.test)?\b/g)].flatMap(([, name = ""]) => {
		if (name === "sharedTest") return []
		const from = new RegExp(`import ${name} from "(\\.[^"]+)"`).exec(text)?.[1]
		const file = from === undefined ? undefined : resolveFile(normalize(join(dir, dirname(config), from)))
		if (file === undefined) throw new Error(`${dir}/${config}: spreads ${name}, which the guard does not read`)
		return [relative(dir, file)]
	})
}

/**
 * What a script a gated job runs collects, for each script that starts a test runner, a compiler or a walk of a
 * tree. The guard refuses any other script whose text names one, so a new runner is declared here first.
 */
const RUNNERS: Record<string, (args: string) => Collection[]> = {
	"packages/bridge-core/scripts/stack-tests.ts": (args) =>
		vitestRun("packages/bridge-core", /--config[= ](\S+)/.exec(args)?.[1] ?? "vitest.stack.config.ts", []),
	// It runs the record cases through stack-tests, on the record config.
	"packages/bridge-core/scripts/record-fixtures.ts": () => vitestRun("packages/bridge-core", "vitest.record.config.ts", []),
	// It runs the commands it is handed, which the job's own text spells out.
	"packages/bridge-core/scripts/with-stack.ts": () => [],
	"packages/bridge-spec/vectors/mutate.ts": (args) => {
		const suite = /--suite[= ]([\w-]+)/.exec(args)?.[1] ?? ""
		if (suite.endsWith("ts")) return vitestRun("packages/bridge-spec", "vitest.config.ts", [])
		return [walks(suite.endsWith("sol") ? "contracts/bridge/evm" : "contracts/bridge/aztec")]
	},
	"packages/e2e-kit/scripts/e2e/agent.sh": () => [
		{ label: "playwright", dir: "apps/web/e2e", include: [TEST_FILE], exclude: [], filters: [] },
	],
	// agent.sh, with the real wallet.
	"packages/e2e-kit/real-wallet/run.ts": (args) => RUNNERS["packages/e2e-kit/scripts/e2e/agent.sh"]?.(args) ?? [],
	// Forge over the L1 tree, by `--root`.
	"packages/sepolia-fork/src/cli.ts": () => forgeTree("contracts/bridge/evm"),
	// The crate manifest, and the crates a subcommand names (`check-pins <crate>…`) or every crate.
	"scripts/ci-cd/crates.ts": (args) => {
		const [command, ...names] = positionals(args) ?? []
		const named =
			command === "check-pins" && names.length > 0 ? names.flatMap((n) => crateTree(`contracts/bridge/aztec/${n}`)) : undefined
		// Loading the manifest reads every crate's Nargo.toml and TXE manifest, whatever the subcommand.
		const crates = JSON.parse(readFileSync(join(ROOT, "contracts/crates.json"), "utf8")).crates as { path: string }[]
		return [
			{ label: "contracts/crates.json", dir: "contracts", include: ["crates.json"], exclude: [], filters: [] },
			...crates.map(({ path }) => ({
				label: `${path} manifest`,
				dir: path,
				include: ["Nargo.toml", "txe-manifest.txt"],
				exclude: [],
				filters: [],
			})),
			...(named ?? [walks("contracts/bridge/aztec")]),
		]
	},
	// Fresh corpora through the forge and Noir parity suites: the L1 tree, and the keystone crate with what it builds from.
	"packages/bridge-spec/vectors/fresh.ts": () => [...forgeTree("contracts/bridge/evm"), ...crateTree("contracts/bridge/aztec/keystone")],
	// It reads the vitest reports the job wrote.
	"packages/bridge-core/scripts/check-cases.ts": () => [],
	// These read forge's build of the L1 tree.
	"packages/bridge-core/scripts/check-contract-sizes.ts": () => [walks("contracts/bridge/evm")],
	"packages/bridge-core/scripts/check-l1-metadata.ts": () => [walks("contracts/bridge/evm")],
	"packages/bridge-core/scripts/expected-code.ts": () => [walks("contracts/bridge/evm")],
	"packages/bridge-core/scripts/gen-remappings.ts": () => [walks("contracts/bridge/evm")],
	// Forge over pp-env's own fixture contracts.
	"packages/pp-env/scripts/forge-fixtures.ts": () => [walks("packages/pp-env")],
	// The fetch, then forge over pp-env's fixture tree; the checkout is the commit pp-env's pins name.
	"packages/pp-env/scripts/fetch.ts": () => [walks("packages/pp-env/contracts")],
	// A rehearsal fetches through pp-env and builds the checkout it pins with forge.
	"packages/testnet/scripts/rehearse.ts": () => [walks("packages/pp-env/contracts")],
	// Each workspace's test files that skip without the forge build, through its own `bun run test`.
	"scripts/ci-cd/forge-tests.ts": () =>
		forgeTests().flatMap(({ workspace, files }) => commandRuns(testCommand(workspace, files).join(" "), ".").collections),
	// It prints where a pinned toolchain binary lives.
	"packages/run-isolation/src/aztec-toolchain-cli.ts": () => [],
}
/** Scripts that live in a contract tree build, test or walk that tree. */
const TREES = ["contracts/bridge/evm", "contracts/bridge/aztec"]

/** A foundry tree, and every path its `fs_permissions` let a test read. */
function forgeTree(root: string): Collection[] {
	const toml = readFileSync(join(ROOT, root, "foundry.toml"), "utf8")
	const reads = [...toml.matchAll(/access = "read(?:-write)?", path = "([^"]+)"/g)].map(([, path = ""]) => normalize(join(root, path)))
	return [walks(root), ...[...new Set(reads)].filter((dir) => !dir.startsWith(`${root}/`)).map(walks)]
}

/** A Noir crate, the crates its manifest takes by path, and the wrapper every nargo run goes through. */
function crateTree(dir: string, seen = new Set<string>()): Collection[] {
	if (seen.has(dir)) return []
	seen.add(dir)
	const toml = readFileSync(join(ROOT, dir, "Nargo.toml"), "utf8")
	const deps = [...toml.matchAll(/path = "([^"]+)"/g)].map(([, path = ""]) => normalize(join(dir, path)))
	const nargo = { label: "nargo.sh", dir: "contracts/bridge/aztec/scripts", include: ["nargo.sh"], exclude: [], filters: [] }
	const own = [walks(dir), ...(seen.size === 1 ? [nargo] : [])]
	return [...own, ...deps.flatMap((dep) => crateTree(dep, seen))]
}
const NAMES_A_RUNNER = /\b(?:vitest|playwright|nargo|forge|halmos)\b|\bbun test\b/
/** A runner as the head of a spawn's argument list: `[forge, "build"`, `spawn("forge"`, `"bun", "test"`. */
const SPAWNS_A_RUNNER = /(?:\[|spawn(?:Sync)?\()\s*["'`]?(?:vitest|playwright|nargo|forge|halmos)\b["'`]?\s*,|"bun",\s*"test"/

/** What a script a job hands to bun or bash collects, and, for a shell script, the scripts its own commands run. */
function scriptRuns(path: string, args: string, depth: number): Runs {
	const declared = RUNNERS[path]
	if (declared !== undefined) return { collections: declared(args), entries: [] }
	const tree = TREES.find((dir) => path.startsWith(`${dir}/`))
	const text = readFileSync(join(ROOT, path), "utf8")
	// A contract tree's scripts run from that tree.
	const shell = path.endsWith(".sh") ? commandRuns(text, tree ?? ".", depth + 1) : { collections: [], entries: [] }
	if (tree !== undefined) return { collections: [walks(tree), ...shell.collections], entries: shell.entries }
	if (path.endsWith(".sh")) return shell
	// A module the script imports may start the runner, as an argument list a spawn takes.
	const starter = NAMES_A_RUNNER.test(text)
		? path
		: [...reach([path]).files].find((f) => SOURCE.test(f) && SPAWNS_A_RUNNER.test(codeOf(f)))
	if (starter !== undefined) throw new Error(`${path} names a test runner (in ${starter}): declare what it collects in RUNNERS`)
	return { collections: [], entries: [] }
}

/** The vitest flags that take the next word as their value, and those that take none. */
const VALUE_FLAG =
	/^(?:--(?:config|project|reporter|shard|outputFile|testNamePattern|environment|pool|testTimeout|hookTimeout|retry|bail)|-[ct])$/
const BARE_FLAG = /^--(?:run|passWithNoTests|silent|allowOnly|no-file-parallelism|update|coverage|typecheck|globals)$|^-u$/

/**
 * The positional arguments of a command's tail, shell words unquoted: no flags, no flag values, no `--`; undefined
 * when one is a shell variable. A flag neither list names fails, since the guard cannot tell whether it takes a value.
 */
function positionals(tail: string): string[] | undefined {
	const words = [...tail.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)].map(([w]) => w.replace(/["']/g, "").replace(/^\(+|\)+$/g, ""))
	const out: string[] = []
	for (let i = 0; i < words.length; i++) {
		const word = words[i] ?? ""
		if (/^(?:--root|--dir|-r)$/.test(word)) throw new Error(`vitest ${word}: the guard collects from the working directory`)
		if (VALUE_FLAG.test(word)) i++
		else if (word === "--" || word === "" || /^-[^=]*=/.test(word) || BARE_FLAG.test(word)) continue
		else if (word.startsWith("-")) throw new Error(`vitest flag ${word}: name it in VALUE_FLAG or BARE_FLAG`)
		else if (word.includes("$")) return undefined
		else out.push(word)
	}
	return out
}

const TAIL = "([^\\n;&|<>]*)"
type Runs = { collections: Collection[]; entries: string[] }
const merge = (runs: Runs[]): Runs => ({
	collections: runs.flatMap((r) => r.collections),
	entries: runs.flatMap((r) => r.entries),
})

/** `bun run [--cwd dir] script`: the package script's own command, with the tail appended. */
function bunRuns(text: string, cwd: string, depth: number): Runs[] {
	return [...text.matchAll(new RegExp(`\\bbun run(?: --cwd[= ]["']?([^\\s"']+)["']?)? ([\\w:.-]+)${TAIL}`, "g"))].flatMap(
		([, dir = ".", script = "", tail = ""]) => {
			const at = normalize(join(cwd, dir))
			const command = JSON.parse(readFileSync(join(ROOT, at, "package.json"), "utf8")).scripts?.[script]
			if (script.startsWith("-") || typeof command !== "string") return []
			const inner = commandRuns(`${command} ${tail.replace(/^\s*--(\s|$)/, " ")}`, at, depth + 1)
			return [{ collections: inner.collections, entries: [...inner.entries, `${at}/package.json`] }]
		},
	)
}

/** `vitest run`, `forge build|test` and `bun test`, as the collections they make in `cwd`. */
function runnerCollections(text: string, cwd: string): Collection[] {
	const vitest = [...text.matchAll(new RegExp(`\\bvitest run\\b${TAIL}`, "g"))].flatMap(([, tail = ""]) =>
		vitestRun(cwd, /(?:--config|-c)[= ](\S+)/.exec(tail)?.[1] ?? "vitest.config.ts", positionals(tail) ?? []),
	)
	const forge = [...text.matchAll(new RegExp(`\\bforge (build|test)\\b${TAIL}`, "g"))].flatMap(([, command, tail = ""]) => {
		const root = normalize(join(cwd, /--root[= ](\S+)/.exec(tail)?.[1] ?? "."))
		if (!existsSync(join(ROOT, root, "foundry.toml"))) throw new Error(`forge runs in ${root}, which holds no foundry.toml`)
		return command === "test" ? forgeTree(root) : [walks(root)]
	})
	// Bun's runner reads its arguments as path filters; every test file below the directory stands for them.
	const bunTest: Collection[] = /\bbun test\b/.test(text)
		? [{ label: `${cwd} bun test`, dir: cwd, include: [BUN_TEST_FILE], exclude: [], filters: [] }]
		: []
	return [...vitest, ...forge, ...bunTest]
}

/** `bun|bash <file>`: the script, and what it runs in turn. */
function scriptCalls(text: string, cwd: string, depth: number): Runs[] {
	return [...text.matchAll(new RegExp(`\\b(?:bun|bash) ((?:\\./)?[\\w./-]+\\.(?:ts|mts|sh))\\b${TAIL}`, "g"))].flatMap(
		([, file = "", tail = ""]) => {
			// A shell script names its siblings from the repository root or from its own directory.
			const path = [normalize(join(cwd, file)), normalize(file)].find((p) => existsSync(join(ROOT, p)))
			if (path === undefined) return []
			const inner = scriptRuns(path, tail, depth)
			return [{ collections: inner.collections, entries: [...inner.entries, path] }]
		},
	)
}

/** The tracked files a command names by path, as an argument or a string it reads. */
function namedFiles(text: string, cwd: string): string[] {
	return [...text.matchAll(/[\w.@-]+(?:\/[\w.@-]+)+/g)].flatMap(([word]) =>
		[...new Set([normalize(join(cwd, word)), normalize(word)])].filter(
			(path) => !path.startsWith("..") && existsSync(join(ROOT, path)) && statSync(join(ROOT, path)).isFile(),
		),
	)
}

/** `playwright test`: every file below the config's `testDir`, and the config and the setup files it names. */
function playwrightRuns(text: string, cwd: string): Runs[] {
	return [...text.matchAll(new RegExp(`\\bplaywright test\\b${TAIL}`, "g"))].map(([, tail = ""]) => {
		const config = normalize(join(cwd, /(?:--config|-c)[= ](\S+)/.exec(tail)?.[1] ?? "playwright.config.ts"))
		const source = readFileSync(join(ROOT, config), "utf8")
		const testDir = /\btestDir: "([^"]+)"/.exec(source)?.[1]
		if (testDir === undefined && /\btestDir:/.test(source)) throw new Error(`${config}: testDir is not a string literal`)
		if (/\bwebServer\b/.test(source)) throw new Error(`${config}: the guard does not read a webServer command`)
		const setup = ["globalSetup", "globalTeardown"].flatMap((key) => configList(source, key) ?? [])
		return {
			collections: [walks(normalize(join(dirname(config), testDir ?? ".")))],
			entries: [config, ...setup.map((f) => normalize(join(dirname(config), f)))],
		}
	})
}

/**
 * A shell text with the variables it assigns spelled out: an array (`name=(…)`, `local name=(…)`), a one-word
 * literal, or `$(command -v tool)`.
 */
function expandShell(text: string): string {
	const assigned = [
		...text.matchAll(/^[ \t]*(?:local[ \t]+|readonly[ \t]+)?(\w+)="?\$\(command -v ([\w.-]+)\)"?[ \t]*$/gm),
		...text.matchAll(/^[ \t]*(?:local[ \t]+|readonly[ \t]+)?(\w+)=(?:"([\w./-]+)"|([\w./-]+))[ \t]*$/gm),
	]
	const values = new Map(assigned.map(([, name = "", ...value]) => [name, value.find((v) => v !== undefined) ?? ""]))
	// An array holds every element its assignments and appends (`name+=(…)`, wherever they sit) give it, in order.
	for (const [, name = "", append, body = ""] of text.matchAll(
		/(?:^|[;&|]|\bthen|\bdo|\belse)[ \t]*(?:local[ \t]+|declare[ \t]+-a[ \t]+|readonly[ \t]+)?(\w+)(\+?)=\(([^)\n]*)\)/gm,
	))
		values.set(name, append && values.has(name) ? `${values.get(name)} ${body}` : body)
	return text.replace(/"?\$\{?(\w+)(?:\[[@*]\])?\}?"?/g, (all, name: string) => values.get(name) ?? all)
}

/**
 * A command word that is a shell variable or array, which names no command the guard can read: one in command
 * position followed by an argument or nothing, so an awk or jq operand (`$2 == "x"`) is not taken for one.
 */
const VARIABLE_COMMAND =
	/(?:^|[;&|`]|\$\(|\b(?:then|do|else|exec|time)\b)[ \t]*("?\$\{?\w+(?:\[[@*]\])?\}?"?)(?=[ \t]+["']?[\w./-]|[ \t]*$)/m

/** The collections a shell text makes in `cwd`, and the scripts it hands to bun or bash, with their arguments. */
function commandRuns(raw: string, cwd: string, depth = 0): Runs {
	if (depth > 4) throw new Error(`${cwd}: scripts nest past 4 levels`)
	// A redirection (`2>&1`, `> out.log`, `<<< "$x"`) is no argument of the command before it.
	const text = expandShell(
		raw.replace(/\\\n\s*/g, " ").replace(/(^|[\s;&|])\d*(?:&>>?|>>?|<<<|<<?)&?[ \t]*(?:"[^"]*"|'[^']*'|[^\s;&|()]+)?/g, "$1"),
	)
	if (!TREES.includes(cwd)) {
		if (/\bnargo (?:test|compile|execute)\b/.test(text)) throw new Error(`${cwd}: a step runs nargo directly; model it here`)
		const variable = VARIABLE_COMMAND.exec(text.replace(/^[ \t]*#.*$/gm, ""))?.[1]
		if (variable !== undefined) throw new Error(`${cwd}: a command runs through the shell variable ${variable}; spell it out`)
		if (/\bbun run (?:--cwd[= ]\S+ )?["']?\$/.test(text)) throw new Error(`${cwd}: \`bun run\` runs a script named by a shell variable`)
	}
	const nested = merge([...bunRuns(text, cwd, depth), ...scriptCalls(text, cwd, depth), ...playwrightRuns(text, cwd)])
	return {
		collections: [...nested.collections, ...runnerCollections(text, cwd)],
		entries: [...nested.entries, ...namedFiles(text, cwd)],
	}
}

/** A call of a local action, with the inputs it passes, each `${{ inputs.<name> }}` of a calling action's read as that caller's. */
type ActionCall = { action: string; inputs: Record<string, unknown> }

/** `text` with each `${{ inputs.<name> }}` read as the value `call` passes, else the input's default; one with neither stays. */
function withInputs(call: ActionCall, text: string, read = readAction): string {
	const declared = read(call.action).inputs ?? {}
	return text.replace(/\$\{\{\s*inputs\.([\w-]+)\s*\}\}/g, (all, name: string) => {
		const value = call.inputs[name] ?? declared[name]?.default
		return typeof value === "string" ? value : all
	})
}

/** The local actions `steps` call, each with the inputs that call passes, and the actions those call in turn. */
function actionCalls(steps: readonly Step[], read = readAction, caller?: ActionCall, depth = 0): ActionCall[] {
	if (depth > 4) throw new Error(`${caller?.action}: local actions nest past 4 levels`)
	return steps.flatMap((step) => {
		const action = step.uses === undefined ? undefined : LOCAL_ACTION.exec(step.uses)?.[1]
		if (action === undefined) return []
		const passed = Object.entries(step.with ?? {}).map(([name, value]) => [
			name,
			caller !== undefined && typeof value === "string" ? withInputs(caller, value, read) : value,
		])
		const call = { action, inputs: Object.fromEntries(passed) }
		return [call, ...actionCalls(read(action).runs.steps, read, call, depth + 1)]
	})
}

/** A step's working directory in action `call`, its inputs read; it fails on any expression left, which the guard does not read. */
function actionDir(call: ActionCall, dir: string, read = readAction): string {
	const resolved = withInputs(call, dir, read)
	if (resolved.includes("${{")) throw new Error(`${call.action}: a step's working-directory holds an expression: ${dir}`)
	return resolved
}

/** A step's `run` with each variable its `env` sets spelled out. */
const withEnv = (step: Step): string => (step.run ?? "").replace(/"?\$\{?(\w+)\}?"?/g, (all, name: string) => step.env?.[name] ?? all)

/**
 * Every `run` a job executes, with its working directory: its steps', each local action call's (in the directory its
 * inputs give), a called workflow's jobs'. An action reached only through a sibling's script path counts with its defaults.
 */
function stepRuns(job: Job & { defaults?: { run?: { "working-directory"?: string } } }): [string, string][] {
	if (job.uses !== undefined)
		return (Object.values(workflow(LOCAL_WORKFLOW.exec(job.uses)?.[1] ?? "").jobs) as Job[]).flatMap((inner) => stepRuns(inner))
	const base = job.defaults?.run?.["working-directory"] ?? "."
	const own = (job.steps ?? []).flatMap((s): [string, string][] => {
		const dir = (s as { "working-directory"?: string })["working-directory"] ?? base
		if (dir.includes("${{")) throw new Error(`a step's working-directory holds an expression the guard does not read: ${dir}`)
		return s.run === undefined ? [] : [[withEnv(s), dir]]
	})
	const calls = actionCalls(job.steps ?? [])
	const called = new Set(calls.map((c) => c.action))
	const unreached = [...actionsOfJob(job)].filter((a) => !called.has(a)).map((action): ActionCall => ({ action, inputs: {} }))
	const actions = [...calls, ...unreached].flatMap((call) =>
		actionSteps(call.action).flatMap((s): [string, string][] =>
			s.run === undefined ? [] : [[withEnv(s), actionDir(call, (s as { "working-directory"?: string })["working-directory"] ?? ".")]],
		),
	)
	return [...own, ...actions].map(([run, cwd]) => [run.replace(/\\\n\s*/g, " "), cwd])
}

/** What a job runs: the collections its runners make and the scripts and manifests it hands to bun or bash. */
function jobRuns(job: Job): Runs {
	const runs = stepRuns(job).map(([run, cwd]) => commandRuns(run, cwd))
	return { collections: runs.flatMap((r) => r.collections), entries: [...new Set(runs.flatMap((r) => r.entries))] }
}

/** The tracked files a collection takes. */
function collected(c: Collection): string[] {
	const [include, exclude] = [c.include, c.exclude].map((globs) => globs.map((g) => new Bun.Glob(g)))
	return filesUnder(c.dir).filter((path) => {
		const rel = c.dir === "." ? path : path.slice(c.dir.length + 1)
		const lower = rel.toLowerCase()
		const picked = c.filters.length === 0 || c.filters.some((f) => lower.includes(f.toLowerCase()))
		return picked && include.some((g) => g.match(rel)) && !exclude.some((g) => g.match(rel))
	})
}

/** `{a,b}` alternatives spelled out, innermost first. */
function expandBraces(glob: string): string[] {
	const m = /\{([^{}]*)\}/.exec(glob)
	if (m === null) return [glob]
	return (m[1] ?? "").split(",").flatMap((alt) => expandBraces(glob.slice(0, m.index) + alt + glob.slice(m.index + m[0].length)))
}

const WILD = /[*?[]/
/** A picomatch extglob, `@(a|b)`, `!(a)`, `+(a)`, `*(a)` or `?(a)`, which neither Bun.Glob nor these helpers read. */
const EXTGLOB = /[@!+*?]\(/
const noExtglob = (...globs: string[]): true => {
	for (const glob of globs) if (EXTGLOB.test(glob)) throw new Error(`${glob} is an extglob, which the guard does not read`)
	return true
}
/** Two path segments, neither `**`, that no one name fits: literals that differ, or wildcards whose fixed heads or tails part. */
function segmentsClash(a: string, b: string): boolean {
	if (!WILD.test(a) || !WILD.test(b)) return WILD.test(a) ? !new Bun.Glob(a).match(b) : WILD.test(b) ? !new Bun.Glob(b).match(a) : a !== b
	const head = (s: string) => s.slice(0, s.search(WILD))
	const tail = (s: string) => s.slice(Math.max(s.lastIndexOf("*"), s.lastIndexOf("?"), s.lastIndexOf("]")) + 1)
	const part = (x: string, y: string) => !x.startsWith(y) && !y.startsWith(x)
	const [ta, tb] = [tail(a), tail(b)]
	return part(head(a), head(b)) || (!ta.endsWith(tb) && !tb.endsWith(ta))
}

/** True only when the segment lists clash at the same place from either end before any `**`, or differ in length with none. */
function apart(a: string[], b: string[]): boolean {
	if (!a.includes("**") && !b.includes("**") && a.length !== b.length) return true
	const clash = (x: string[], y: string[]) => {
		for (let i = 0; i < Math.min(x.length, y.length) && x[i] !== "**" && y[i] !== "**"; i++)
			if (segmentsClash(x[i] ?? "", y[i] ?? "")) return true
		return false
	}
	return clash(a, b) || clash([...a].reverse(), [...b].reverse())
}

/** True only when no path matches both globs; anything this cannot rule out counts as an overlap. */
const disjoint = (a: string, b: string): boolean =>
	noExtglob(a, b) && expandBraces(a).every((x) => expandBraces(b).every((y) => apart(x.split("/"), y.split("/"))))

/** True only when every path `glob` matches, `pattern` matches: the same glob, `<dir>/**` over a glob below `<dir>`, or a literal path it matches. */
const covers = (pattern: string, glob: string): boolean =>
	noExtglob(pattern, glob) &&
	(pattern === glob ||
		(pattern.endsWith("/**") && !WILD.test(pattern.slice(0, -3)) && glob.startsWith(pattern.slice(0, -2))) ||
		(!WILD.test(glob) && new Bun.Glob(pattern).match(glob)))

/** The globs that match exactly the paths below `dir` holding `filter` as vitest reads it: a case-blind substring. */
function containing(dir: string, raw: string): string[] {
	// Vitest also matches the filter as a path relative to its root, which drops a leading `./`.
	const filter = raw.replace(/^\.\//, "")
	if (/[*?{}()[\]!]/.test(filter)) throw new Error(`${dir}: filter ${raw} holds a glob character, which containing does not escape`)
	const blind = filter.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`)
	return [`${dir}/**/*${blind}*`, `${dir}/**/*${blind}*/**`]
}

/**
 * The globs of `c` a gate of `filters` may not start on: each must lie under a filter's pattern whose `!` patterns
 * it is disjoint from (`startsOn`); a filtered run's files may instead be named by `containing` its filters, so.
 */
function uncovered(c: Collection, filters: readonly string[][]): string[] {
	if (c.filters.length > 0 && c.filters.every((f) => containing(c.dir, f).every((g) => startsOn(g, filters)))) return []
	const left = c.include.flatMap((i) => expandBraces(`${c.dir}/${i}`)).filter((glob) => !startsOn(glob, filters))
	return left.length === 0 ? [] : [`${c.label} collects ${left.join(", ")}`]
}

/** True only when one of `filters` starts on every path `glob` matches: it names the glob, or a pattern covers it and none of its `!` patterns can overlap it. */
const startsOn = (glob: string, filters: readonly string[][]): boolean =>
	filters.some(
		(f) => f.some((p) => !p.startsWith("!") && covers(p, glob)) && f.every((p) => !p.startsWith("!") || disjoint(p.slice(1), glob)),
	)

/** Each job a filter gates, in every PR workflow, with the filters any one of which starts it. */
function gatedJobs(): { where: string; filters: string[][]; job: Job }[] {
	return FILTER_WORKFLOWS.flatMap((file) => {
		const wf = workflow(file)
		const filters = filtersOf(file)
		return (Object.entries(wf.jobs) as [string, Job][])
			.filter(([, job]) => GATE.test(job.if ?? ""))
			.map(([name, job]) => ({ where: `${file} → ${name}`, filters: filterKeysOf(wf, job).map((key) => filters[key] ?? []), job }))
	})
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

	// The nightly's gates are not in AGGREGATOR_CHECKS: they count their legs through the API, not `needs`. A job's
	// check is named by its `name` alone only without a matrix or a called workflow. No gate on main or oxide before
	// this one reports `nightly-status`, and each leg's check carries a suffix, so no leg can take a check's name.
	test("the nightly's gates report `nightly-status` on a pull request alone, and no leg takes a check's name", () => {
		const jobs = workflow("nightly.yml").jobs
		const gates = ["status", "advisory-status"].map((gate) => [jobs[gate].name, jobs[gate].strategy, jobs[gate].uses])
		expect(gates).toEqual([
			["${{ github.event_name == 'pull_request' && 'nightly-status' || 'nightly' }}", undefined, undefined],
			["nightly advisory", undefined, undefined],
		])
		expect([jobs.suites.name, jobs.advisory.name]).toEqual(["${{ matrix.name }} (nightly)", "${{ matrix.name }} (advisory)"])
		const checks = [jobs.changes.name, jobs.plan.name, "nightly-status", "nightly", jobs["advisory-status"].name]
		expect([...JOBS, ...ADVISORY_JOBS].map((j) => j.name).filter((n) => checks.includes(n))).toEqual([])
		// The gate script refuses the same names in a tested ref's plan.
		const names = /IN\(([^)]*)\)\) then error\("a leg is named as a check/.exec(jobs.status.steps[0].run)?.[1]
		expect(names).toBe(checks.map((c) => JSON.stringify(c)).join(", "))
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

	// Each job against its own gate: a filter ORed into one job's gate covers nothing for another job.
	test("every gated job starts on every file it runs, collects or loads", () => {
		const gaps: Record<string, string[]> = {}
		for (const { where, filters, job } of gatedJobs()) {
			// The enclave jobs build an image of the files its Dockerfile copies; enclave-image.test.ts holds their filter to those.
			if (where.startsWith("enclave.yml")) continue
			const { collections, entries } = jobRuns(job)
			const left = [
				...gateGaps(filters, [...entries, ...collections.flatMap(collected)]),
				...collections.flatMap((c) => uncovered(c, filters)),
			]
			if (left.length > 0) gaps[where] = left
		}
		expect(gaps).toEqual({})
	}, 60_000)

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
		// The browser suites gate what the build gates, less the unit test files no browser loads.
		const e2e = filtersOf("web.yml")["e2e"] ?? []
		expect(e2e.filter((p) => !p.startsWith("!"))).toEqual(web.filter((p) => !p.startsWith("!")))
		expect(e2e.filter((p) => p.startsWith("!"))).toEqual([
			...web.filter((p) => p.startsWith("!")),
			...UNIT_TESTS,
			"!packages/e2e-kit/*.test.ts",
			"!packages/e2e-kit/real-wallet/**/*.test.ts",
			"!packages/e2e-kit/test-wallet/*.test.ts",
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
		// The same app on a stack the same kit boots, so the browser suites' paths, the enclave code its signer runs as a child process among them.
		const filters = filtersOf("web.yml")
		expect(filters.experimental).toEqual(filters.e2e)
		expect(filters.web).toEqual(expect.arrayContaining(["packages/tee-enclave/src/**", "packages/tee-enclave/package.json"]))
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
	test("the forge job runs every test file that skips without the build behind its artifact checks, and its filter covers them", () => {
		const step = workflow("_bridge-contracts.yml").jobs.forge.steps.find((s: Step) => s.name?.startsWith("ABI pins"))
		const lines: string[] = step.run
			.trim()
			.split("\n")
			.filter((l: string) => !l.trim().startsWith("#"))
		const runs = ["bun scripts/ci-cd/forge-tests.ts"]
		// The files the derivation must find today: a skip condition it stopped reading would drop one.
		expect(forgeTests().flatMap(({ workspace, files }) => files.map((f) => `${workspace}/${f}`))).toEqual(
			expect.arrayContaining([
				"packages/bridge-core/src/client/tee-pin.test.ts",
				"packages/bridge-core/src/factory-abi.test.ts",
				"packages/testnet/src/cli-deploy.test.ts",
				"packages/testnet/src/creation.test.ts",
				"packages/testnet/src/guards.test.ts",
				"packages/testnet/src/tee-deploy.test.ts",
				"packages/testnet/src/tee-targets.test.ts",
			]),
		)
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

	// The experimental generation boots a stack of its own for each of its jobs; the default stack's jobs never pass
	// --experimental.
	test("local-stack runs each experimental stack file in a job of its own, whole and checked by name", () => {
		const jobs = workflow("local-stack.yml").jobs
		// Each file the bridge shards leave out runs whole in its group's job: no other file, no name filter.
		const steps: Record<string, string> = { "stack-x": "Policy and app-path cases", "stack-x-labels": "Eight-label send" }
		expect(EXPERIMENTAL_FILES.map((a) => a.group)).toEqual(Object.keys(steps))
		for (const { group, file } of EXPERIMENTAL_FILES) {
			const x = jobs[group]
			expect(x.needs, group).toBe("changes")
			expect(x.if, group).toBe("needs.changes.outputs.stack == 'true'")
			const run = x.steps.find((s: { name?: string }) => s.name === steps[group])
			expect(/bun run test:integration:stack [^|]*/.exec(run.run.replace(/\\\n\s*/g, ""))?.[0].trim(), group).toBe(
				`bun run test:integration:stack --experimental --config vitest.experimental.config.ts ${file} --reporter=verbose --reporter=json --outputFile.json="$GITHUB_WORKSPACE/${group}.json" 2>&1`,
			)
			expect(run.run, group).toContain(`check-cases.ts ${group} "$GITHUB_WORKSPACE/${group}.json"`)
			expect(jobs.status.needs, group).toContain(group)
			expect(jobs.status.steps.at(-1).run, group).toContain(`"\${{ needs.${group}.result }}"`)
		}
		for (const [name, job] of Object.entries(jobs) as [string, { steps?: { run?: string }[] }][])
			if (!(name in steps)) expect(JSON.stringify(job.steps ?? []), name).not.toContain("--experimental")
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
		// Named, and no `!` pattern takes any of it back.
		for (const p of [...calls.map((c) => `${c.slice(2)}/**`), ...roots]) {
			expect(poolClient, `pool-client must gate ${p}`).toContain(p)
			expect(startsOn(p, [poolClient]), `pool-client must gate all of ${p}`).toBe(true)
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
	expect(job.permissions).toEqual({ contents: "read", "pull-requests": "read", actions: "read" })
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
	// No gate but this one starts on a retarget, so this one fails while a gate's run on the head predates it.
	const base = (job.steps as Step[]).find((s) => s.run === "bun scripts/ci-cd/base-change.ts")
	expect(base?.env).toEqual({
		GH_TOKEN: "${{ github.token }}",
		PR_NUMBER: "${{ github.event.pull_request.number }}",
		HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
		EVENT_ACTION: "${{ github.event.action }}",
		BASE_CHANGED_FROM: "${{ github.event.changes.base.ref.from }}",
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
	if (name === "suites" || name === "advisory") expect(job["timeout-minutes"], name).toBe("${{ matrix.timeout }}")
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
	expect(jobs.map(([name]) => name)).toEqual(["changes", "plan", "suites", "advisory", "status", "advisory-status"])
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
	// The advisory legs run the very same steps, an alias of these.
	expect(jobs.advisory?.steps).toEqual(steps)
	expect(text).toContain("    steps: *suite-steps\n")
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
	// The plan's names, and the gates' `NAMED`, which only tells a hand run that names its suites from a full one.
	expect(text.match(/inputs\s*(\.\s*suites\b|\[\s*['"]suites['"]\s*\])/gi)).toHaveLength(3)
	for (const gate of ["status", "advisory-status"]) expect(jobs[gate]?.steps[0]?.env?.NAMED, gate).toBe("${{ inputs.suites }}")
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
	const { plan, suites, advisory, status } = jobs as Record<string, NightlyJob>
	// A plan that predates the advisory jobs prints `matrix` alone, every job, which `status` then counts.
	expect(plan?.outputs).toEqual({
		sha: "${{ steps.tested.outputs.sha }}",
		matrix: "${{ steps.plan.outputs.matrix }}",
		required: "${{ steps.plan.outputs.required || steps.plan.outputs.matrix }}",
		advisory: `\${{ steps.plan.outputs.advisory || '{"include":[]}' }}`,
		split: "${{ steps.plan.outputs.required != '' }}",
	})
	expect(suites?.needs).toBe("plan")
	expect(suites?.strategy).toEqual({ "fail-fast": false, matrix: "${{ fromJSON(needs.plan.outputs.required) }}" })
	// A second matrix, which `status` does not wait for; its legs' names keep them apart from the required ones.
	expect([advisory?.needs, (advisory as { name?: string }).name]).toEqual(["plan", "${{ matrix.name }} (advisory)"])
	expect(advisory?.strategy).toEqual({ "fail-fast": false, matrix: "${{ fromJSON(needs.plan.outputs.advisory) }}" })
	// Nothing turns an advisory leg's failure green.
	for (const [name, job] of Object.entries(jobs)) expect(JSON.stringify(job), name).not.toContain("continue-on-error")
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
	expect([jobs["advisory-status"]?.needs, jobs["advisory-status"]?.if]).toEqual([["changes", "plan", "advisory"], "always()"])
})

// A matrix leg GitHub cancels before any runner takes it still reads as success in `needs`, so the
// gate counts the legs itself; the token it reads them with stays out of reach of the tested ref.
test("the nightly gates read the run's jobs without the tested ref's code, through one script", () => {
	const text = readFileSync(join(ROOT, ".github/workflows/nightly.yml"), "utf8")
	const jobs = workflow("nightly.yml").jobs as Record<string, NightlyJob & { permissions?: unknown }>
	const gates = ["status", "advisory-status"]
	for (const [name, job] of Object.entries(jobs))
		if (name === "changes") expect(job.permissions).toEqual({ contents: "read", "pull-requests": "read" })
		else if (gates.includes(name)) expect(job.permissions, name).toEqual({ actions: "read" })
		else expect(job.permissions, name).toBeUndefined()
	// No checkout and no action: nothing of the tested ref runs beside the token.
	for (const gate of gates)
		expect(
			jobs[gate]?.steps.filter((s) => s.uses !== undefined),
			gate,
		).toEqual([])
	const env = (counts: string, legs: string) => ({
		GH_TOKEN: "${{ github.token }}",
		JOBS: "repos/${{ github.repository }}/actions/runs/${{ github.run_id }}/jobs?filter=latest",
		PLAN: "${{ needs.plan.result }}",
		ALL: "${{ needs.plan.outputs.matrix }}",
		REQUIRED: "${{ needs.plan.outputs.required }}",
		ADVISORY: "${{ needs.plan.outputs.advisory }}",
		SPLIT: "${{ needs.plan.outputs.split }}",
		COUNTS: counts,
		LEGS: `\${{ needs.${legs}.result }}`,
		EVENT: "${{ github.event_name }}",
		CHANGES: "${{ needs.changes.result }}",
		RUN: "${{ needs.changes.outputs.run }}",
		NAMED: "${{ inputs.suites }}",
	})
	expect(jobs.status?.steps.map((s) => s.env)).toEqual([env("required", "suites")])
	// GitHub's `bash -eo pipefail`, which the scenario test runs, not the `bash -e` a step without `shell` gets.
	for (const gate of gates)
		expect(
			jobs[gate]?.steps.map((s) => (s as { shell?: string }).shell),
			gate,
		).toEqual(["bash"])
	expect(jobs["advisory-status"]?.steps.map((s) => s.env)).toEqual([env("advisory", "advisory")])
	// One script, an alias of the first gate's, so the two cannot drift.
	expect(text).toContain("        run: &gate |\n")
	expect(text).toContain("        run: *gate\n")
	const run = jobs.status?.steps[0]?.run ?? ""
	expect(jobs["advisory-status"]?.steps[0]?.run).toBe(run)
	// Both lists pass the check before the summary names any leg.
	const checked = run.indexOf('advisory=$(legs "$ADVISORY")')
	expect(checked).toBeGreaterThanOrEqual(0)
	expect(checked).toBeLessThan(run.indexOf("GITHUB_STEP_SUMMARY"))
})

// The plan is the tested ref's, and the gates are what the run's result rests on: each runs here as GitHub runs it,
// `bash -eo pipefail`, with its own environment's `COUNTS`, against a stub `gh` that answers only the gates' own call,
// running its `--jq` filter over the run's jobs in two pages as `--paginate` joins them; a plan from before the
// advisory jobs included. Each case names what it holds; a gate that always passed or always failed would fail some.
test("the nightly gates pass only when every planned leg passed, and only on a plan of plain, unique leg names", () => {
	const jobs = workflow("nightly.yml").jobs as Record<string, NightlyJob>
	mkdirSync(join(ROOT, "packages/e2e-kit/.e2e-state"), { recursive: true })
	const dir = mkdtempSync(join(ROOT, "packages/e2e-kit/.e2e-state/gates-"))
	try {
		const url = "repos/o/r/actions/runs/1/jobs?filter=latest"
		writeFileSync(
			join(dir, "gh"),
			[
				"#!/bin/bash",
				'[ "$#" -eq 5 ] && [ "$1" = api ] && [ "$2" = --paginate ] && [ "$3" = "$STUB_URL" ] && [ "$4" = --jq ] || { echo "gh stub: $*" >&2; exit 64; }',
				'for page in "$STUB_PAGES"/*.json; do jq -r "$5" "$page" || exit $?; done',
				"",
			].join("\n"),
			{ mode: 0o755 },
		)
		mkdirSync(join(dir, "pages"))
		const m = (...names: string[]) => JSON.stringify({ include: names.map((name) => ({ name, suites: name })) })
		// The plan's `matrix`: both lists together, unless a case says otherwise.
		const union = (required: string, advisory: string) => {
			try {
				const [r, a] = [JSON.parse(required), JSON.parse(advisory)]
				return JSON.stringify({ include: [...r.include, ...a.include] })
			} catch {
				return ""
			}
		}
		const gate = (job: string, vars: Record<string, string>, done: string[]) => {
			const page = (lines: string[]) =>
				JSON.stringify({
					total_count: done.length,
					jobs: lines.map((l) => ({ conclusion: l.slice(0, l.indexOf(" ")), name: l.slice(l.indexOf(" ") + 1) })),
				})
			const half = Math.ceil(done.length / 2)
			writeFileSync(join(dir, "pages", "1.json"), page(done.slice(0, half)))
			writeFileSync(join(dir, "pages", "2.json"), page(done.slice(half)))
			writeFileSync(join(dir, "summary.md"), "")
			const step = jobs[job]?.steps[0]
			const lists = { REQUIRED: m(), ADVISORY: m(), ...vars }
			const r = Bun.spawnSync(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", step?.run ?? ""], {
				env: {
					PATH: `${dir}:${process.env.PATH}`,
					RUNNER_TEMP: dir,
					GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
					JOBS: url,
					STUB_URL: url,
					STUB_PAGES: join(dir, "pages"),
					COUNTS: String(step?.env?.COUNTS),
					EVENT: "pull_request",
					CHANGES: "success",
					RUN: "true",
					PLAN: "success",
					NAMED: "",
					SPLIT: "true",
					LEGS: "success",
					ALL: union(lists.REQUIRED, lists.ADVISORY),
					...lists,
				},
			})
			return { code: r.exitCode, summary: readFileSync(join(dir, "summary.md"), "utf8") }
		}
		const schedule = { EVENT: "schedule", CHANGES: "skipped", RUN: "" }
		const dispatch = { EVENT: "workflow_dispatch", CHANGES: "skipped", RUN: "" }
		const cases: [string, string, Record<string, string>, string[], "passes" | "fails"][] = [
			// `status`
			[
				"every leg passed",
				"status",
				{ REQUIRED: m("a", "b"), ADVISORY: m("x") },
				["success a (nightly)", "success b (nightly)", "failure x (advisory)"],
				"passes",
			],
			[
				"a leg cancelled before a runner took it",
				"status",
				{ REQUIRED: m("a", "b") },
				["success a (nightly)", "cancelled b (nightly)"],
				"fails",
			],
			["a leg's bare name is not the leg's", "status", { REQUIRED: m("a") }, ["success a"], "fails"],
			["an advisory leg's success is not the leg's", "status", { REQUIRED: m("a") }, ["success a (advisory)"], "fails"],
			[
				"a duplicate success beside a failed leg",
				"status",
				{ REQUIRED: m("a", "b") },
				["success a (nightly)", "success a (nightly)", "failure b (nightly)"],
				"fails",
			],
			["a failed plan", "status", { PLAN: "failure", REQUIRED: "", ADVISORY: "" }, [], "fails"],
			["a pull request no suite reads", "status", { RUN: "false", PLAN: "skipped", REQUIRED: "", ADVISORY: "" }, [], "passes"],
			["a pull request that reaches only advisory suites", "status", { ADVISORY: m("x"), LEGS: "skipped" }, [], "passes"],
			["no leg planned, yet the matrix job ran", "status", { ADVISORY: m("x"), LEGS: "failure" }, [], "fails"],
			["no leg planned at all", "status", { LEGS: "skipped" }, [], "fails"],
			["a schedule that plans no leg of it", "status", { ...schedule, ADVISORY: m("x"), LEGS: "skipped" }, [], "fails"],
			[
				"a full hand run that plans no leg of it",
				"status",
				{ ...dispatch, NAMED: " ", ADVISORY: m("x"), LEGS: "skipped" },
				[],
				"fails",
			],
			[
				"a hand run naming only an advisory suite",
				"status",
				{ ...dispatch, NAMED: "x", ADVISORY: m("x"), LEGS: "skipped" },
				[],
				"passes",
			],
			[
				"a plan from before the advisory jobs, every leg in it",
				"status",
				{ ...dispatch, REQUIRED: m("a", "long-idle"), SPLIT: "false" },
				["success a (nightly)", "success long-idle (nightly)"],
				"passes",
			],
			[
				"a failed leg the plan does not name",
				"status",
				{ REQUIRED: m("a"), LEGS: "failure" },
				["success a (nightly)", "failure a (nightly)"],
				"fails",
			],
			["a split plan short of its matrix", "status", { REQUIRED: m("a"), ALL: m("a", "x") }, ["success a (nightly)"], "fails"],
			[
				"one leg in both lists",
				"status",
				{ REQUIRED: m("a"), ADVISORY: m("a") },
				["success a (nightly)", "success a (advisory)"],
				"fails",
			],
			// `nightly advisory`
			[
				"every advisory leg passed",
				"advisory-status",
				{ ADVISORY: m("x", "y") },
				["success x (advisory)", "success y (advisory)", "failure a (nightly)"],
				"passes",
			],
			[
				"a red advisory leg on a schedule",
				"advisory-status",
				{ ...schedule, ADVISORY: m("x", "y") },
				["success x (advisory)", "failure y (advisory)"],
				"fails",
			],
			[
				"a blocking leg of the same name is not the advisory leg",
				"advisory-status",
				{ ADVISORY: m("x") },
				["success x (nightly)"],
				"fails",
			],
			[
				"a duplicate advisory success beside a failed leg",
				"advisory-status",
				{ ADVISORY: m("x", "y") },
				["success x (advisory)", "success x (advisory)", "failure y (advisory)"],
				"fails",
			],
			["a pull request that reaches no advisory suite", "advisory-status", { REQUIRED: m("a"), LEGS: "skipped" }, [], "passes"],
			[
				"a pull request whose changes job failed",
				"advisory-status",
				{ CHANGES: "failure", ADVISORY: m("x") },
				["success x (advisory)"],
				"fails",
			],
			[
				"a pull request no suite reads",
				"advisory-status",
				{ RUN: "false", PLAN: "skipped", REQUIRED: "", ADVISORY: "" },
				[],
				"passes",
			],
			["no advisory leg planned, yet its matrix job ran", "advisory-status", { REQUIRED: m("a"), LEGS: "failure" }, [], "fails"],
			["a schedule with no advisory leg", "advisory-status", { ...schedule, REQUIRED: m("a"), LEGS: "skipped" }, [], "fails"],
			["a full hand run with no advisory leg", "advisory-status", { ...dispatch, REQUIRED: m("a"), LEGS: "skipped" }, [], "fails"],
			[
				"a hand run naming only a blocking suite",
				"advisory-status",
				{ ...dispatch, NAMED: "a", REQUIRED: m("a"), LEGS: "skipped" },
				[],
				"passes",
			],
			[
				"a full hand run of a plan from before the advisory jobs",
				"advisory-status",
				{ ...dispatch, REQUIRED: m("a"), LEGS: "skipped", SPLIT: "false" },
				[],
				"passes",
			],
			[
				"a full hand run with no word on the split",
				"advisory-status",
				{ ...dispatch, REQUIRED: m("a"), LEGS: "skipped", SPLIT: "" },
				[],
				"fails",
			],
			["an advisory plan that is not a list", "advisory-status", { ADVISORY: "[]" }, [], "fails"],
			[
				"a required name that is not plain",
				"advisory-status",
				{ REQUIRED: m("a b"), ADVISORY: m("x") },
				["success x (advisory)"],
				"fails",
			],
		]
		// Any status but 0 fails the gate, jq's own on a plan it refuses included.
		for (const [what, job, vars, done, outcome] of cases)
			expect(gate(job, vars, done).code === 0 ? "passes" : "fails", what).toBe(outcome)
		// A plan that fails the check fails the gate before the summary names anything.
		const refused: [string, Record<string, string>][] = [
			["a plan that is not a list", { REQUIRED: "{}", ADVISORY: m("x") }],
			["no plan output", { REQUIRED: "", ADVISORY: m("x") }],
			["a plan with a key besides its legs", { REQUIRED: '{"include":[{"name":"a"}],"x":[1,2]}', ADVISORY: m("x") }],
			[
				"a matrix that names a job outside its legs",
				{ REQUIRED: m("a"), ADVISORY: m("x"), ALL: JSON.stringify({ ...JSON.parse(m("a", "x")), suite: ["sepolia-fork"] }) },
			],
			["a leg named as this workflow's check", { REQUIRED: m("a", "nightly"), ADVISORY: m("x") }],
			["a leg named as the pull request's check", { REQUIRED: m("a", "nightly-status"), ADVISORY: m("x") }],
			["two legs of one name", { REQUIRED: m("a", "a"), ADVISORY: m("x") }],
			["an advisory name that is not plain", { REQUIRED: m("a"), ADVISORY: m("x", "[y](z)") }],
		]
		for (const [what, vars] of refused) {
			const r = gate("status", vars, ["success a (nightly)", "success nightly (nightly)", "success nightly-status (nightly)"])
			expect([r.code === 0, r.summary], what).toEqual([false, ""])
		}
		expect(gate("status", { REQUIRED: m("a"), ADVISORY: m("x", "y") }, ["success a (nightly)"]).summary).toBe(
			'This check does not wait for these legs: read each in its job of this run, and all of them in the "nightly advisory" check.\n- x (advisory)\n- y (advisory)\n',
		)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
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
			"packages/testnet/class-ids.json",
			// The enclave build refuses a dirty tree, and this file decides what is dirty.
			".gitignore",
		])
			expect(unknown(path), `${path} is unknown, so it runs everything`).toBe(true)
		for (const path of [
			"packages/bridge-core/src/client/validity-request/link.ts",
			"packages/bridge-core/src/client/exits.test.ts",
			"README.md",
			// A policy recording: only the fixtures check of the unit tests every pull request runs reads one.
			"packages/tee-policy/fixtures/s9-new.json",
		])
			expect(unknown(path), path).toBe(false)
	})

	// A job reads more than the files it names: ShellCheck reads the nearest .shellcheckrc, Bun the bunfig.toml of the
	// directory it runs in, and Vite copies every file under a public/ directory, whatever its name.
	test("the gates start on the configs ShellCheck and Bun read and on every file Vite copies", () => {
		// Every checkout applies the .gitattributes files, so every gate starts on one at the root and in each tree it
		// names whole; a `!dir/**` drops only the ones under a directory none of that gate's jobs read.
		const gates = FILTER_WORKFLOWS.flatMap((file) => {
			const changes = workflow(file).jobs.changes
			const filters = filtersOf(file)
			const steps = changes.steps as Step[]
			const outputs = Object.values(changes.outputs as Record<string, string>)
			// A step whose env reads filter verdicts feeds one gate, so its verdicts are that gate's alone.
			for (const step of steps.filter((st) => Object.values(st.env ?? {}).some((v) => v.includes("steps.filter.outputs."))))
				expect(outputs.filter((o) => o.includes(`steps.${step.id}.outputs.`)).length, `${file}: step ${step.id}`).toBe(1)
			const exprs = [...outputs, ...steps.map((step) => Object.values(step.env ?? {}).join(" "))]
			return exprs
				.map((e) => [...e.matchAll(/steps\.filter\.outputs\.([\w-]+)/g)].map((m) => m[1] ?? ""))
				.filter((keys) => keys.length > 0)
				.map((keys) => {
					const starts = (path: string) => keys.some((k) => gatedBy(filters[k] ?? [])(path))
					const trees = keys.flatMap((k) =>
						(filters[k] ?? []).flatMap((p) => /^([\w.-]+(?:\/[\w.-]+)*)\/\*\*$/.exec(p)?.[1] ?? []),
					)
					const missed = [".gitattributes", ...trees.map((t) => `${t}/.gitattributes`)].filter((path) => !starts(path))
					return { gate: `${file}: ${keys.join(" | ")}`, missed }
				})
		})
		expect(gates.filter((g) => g.missed.length > 0)).toEqual([])
		expect(gatedBy(filtersOf("actionlint.yml")["shell"] ?? [])("contracts/bridge/evm/scripts/.gitattributes")).toBe(true)
		expect(gatedBy(filtersOf("actionlint.yml")["shell"] ?? [])("scripts/ci-cd/.shellcheckrc")).toBe(true)
		const noir = gatedBy(filtersOf("bridge-contracts.yml")["noir"] ?? [])
		for (const dir of ["packages/bridge-core", "packages/labelled-token"]) expect(noir(`${dir}/bunfig.toml`), dir).toBe(true)
		const tsconfigs = FILTER_WORKFLOWS.flatMap((wf) =>
			Object.entries(filtersOf(wf)).filter(([, patterns]) => patterns.includes("packages/*/tsconfig.json")),
		)
		expect(tsconfigs.filter(([, patterns]) => !patterns.includes("packages/*/bunfig.toml")).map(([key]) => key)).toEqual([])
		const { e2e = [], experimental = [] } = filtersOf("web.yml")
		for (const [name, patterns] of Object.entries({ kit: filtersOf("pr-quick.yml")["kit"] ?? [], e2e, experimental }))
			expect(gatedBy(patterns)("packages/e2e-kit/test-wallet/public/example.test.ts"), name).toBe(true)
	})

	// A suite a script starts through a shell array is a suite the job runs; a command word the guard cannot spell out fails it.
	test("the guard reads the suites a script starts through a shell array, and refuses a command it cannot spell out", () => {
		const suites = jobRuns(workflow("pool-client.yml").jobs.suites)
		expect(suites.collections.map((c) => c.label)).toEqual(
			expect.arrayContaining(["packages/pool-client/vitest.config.ts", "packages/pool-client/test/browser/**"]),
		)
		expect(suites.entries).toContain("packages/pool-client/test/browser/global-setup.ts")
		expect(() => commandRuns('"$RUNNER" test', ".")).toThrow(/runs through the shell variable "\$RUNNER"/)
		expect(commandRuns('runner=bun\n"$runner" test', "packages/pool-client").collections.map((c) => c.label)).toEqual([
			"packages/pool-client bun test",
		])
		expect(() => commandRuns('bun run "$SCRIPT"', ".")).toThrow(/runs a script named by a shell variable/)
		// A script that starts a runner only through a module it imports must still be declared.
		const fetch = "packages/pp-env/scripts/fetch.ts"
		const declared = RUNNERS[fetch]
		Reflect.deleteProperty(RUNNERS, fetch)
		try {
			expect(() => scriptRuns(fetch, "", 0)).toThrow(/names a test runner \(in packages\/pp-env\/src\/env\//)
		} finally {
			if (declared !== undefined) RUNNERS[fetch] = declared
		}
	})

	// The walk cannot follow a load built at run time: a spawn, `import(x)`, a computed `new URL`, a directory a path
	// is joined onto. Counted per workspace over the files a PR gate reads, a new one moves the count, so it is read by
	// hand, and its target gated, before the count follows.
	test("a gated file gains no load the walk cannot follow without this count moving", () => {
		const verdicts = FILTER_WORKFLOWS.flatMap((wf) => Object.values(filtersOf(wf))).map(gatedBy)
		const counts: Record<string, number> = {}
		for (const file of allWalkable().filter((f) => SOURCE.test(f) && verdicts.some((v) => v(f)))) {
			const key = workspaceOf(file) ?? file
			counts[key] = (counts[key] ?? 0) + loadsOf(file).unfollowed.length
		}
		const nonzero = Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0))
		expect(nonzero, "a load the guard cannot see changed: gate what it reads, then set the count").toEqual({
			"apps/web": 158,
			"packages/asp-bot": 6,
			"packages/bridge-core": 41,
			"packages/bridge-spec": 6,
			"packages/e2e-kit": 18,
			"packages/label-paths": 2,
			"packages/local-stack": 5,
			"packages/pool-client": 13,
			"packages/pp-env": 43,
			"packages/run-isolation": 3,
			"packages/sepolia-fork": 131,
			"packages/tee-enclave": 9,
			"packages/tee-policy": 8,
			"packages/testnet": 266,
		})
	})

	// A title names a case to its runner, so its wording must not move the count above.
	test("a loader's name in a suite's or case's title is no load, and a call of that name still is", () => {
		const left = (source: string) => runtimeLoads(withoutTitles(source))
		expect(
			left('describe.skip(`after a fork`, () => {\n\tit("signs at another fork\'s block", () => void fork("./child.js"))\n})\n'),
		).toEqual(["unrecognized fork"])
		// A modifier's call: its title is blank, its own arguments are code.
		expect(left('describe.skipIf(!fork)("after a fork", () => {})\n')).toEqual(["unrecognized fork"])
		expect(left('it.each([fork("./child.js")])("at a fork %s", () => {})\n')).toEqual(["unrecognized fork"])
		expect(left('it.each("fork")("at a fork %s", () => {})\n')).toEqual(["unrecognized fork"])
		expect(left('it.skipIf(!fork).each(["fork"])("at a fork %s", () => {})\n')).toEqual(["unrecognized fork", "unrecognized fork"])
		// A call of a bare case name, or a property that is no runner's modifier, is no case: what it is given counts.
		expect(left('test(fork)("after a fork")\n')).toEqual(["unrecognized fork", "unrecognized fork"])
		expect(left('test.compile(c)("fork")\ntest.compile("fork")\n')).toEqual(["unrecognized fork", "unrecognized fork"])
	})

	// The guard reads globs, flags and configs in the forms the repository writes them; any other form fails it by name.
	test("the guard refuses each glob, flag or config form it does not read", () => {
		const extglob = "packages/bridge-core/@(src|scripts)/compat/**/*.test.ts"
		expect(() => disjoint("packages/*/src/**/*.test.ts", extglob)).toThrow(/extglob/)
		expect(() => covers("packages/bridge-core/**", extglob)).toThrow(/extglob/)
		expect(includeGlobs("packages/foo", ["./src/**/*.test.ts"])).toEqual(["src/**/*.test.ts"])
		expect(() => includeGlobs("packages/foo", ["../bar/**/*.test.ts"])).toThrow(/outside packages\/foo/)
		expect(containing("packages/testnet", "./src/creation.test.ts")).toEqual(containing("packages/testnet", "src/creation.test.ts"))
		expect(() => containing("packages/testnet", "src/*.test.ts")).toThrow(/glob character/)
		expect(positionals("-t 'long idle' src/a.test.ts --project unit")).toEqual(["src/a.test.ts"])
		expect(() => positionals("--sequence.seed 3")).toThrow(/vitest flag --sequence.seed/)
		expect(() => positionals("--root packages/x")).toThrow(/--root/)
		expect(runnerCollections("vitest run > out.log", "packages/pool-client")[0]?.filters).toEqual([])
		expect(() => configList("include: [...stack.include]", "include")).toThrow(/not a string literal/)
		// A config that spreads another's `test` takes its setup; a spread of anything else fails.
		expect(vitestRun("packages/bridge-core", "vitest.recovery.config.ts", [])[1]?.include).toEqual(
			expect.arrayContaining(["vitest.stack.config.ts", "test/integration/stack/global-setup.ts"]),
		)
		expect(() => spreadConfigs("packages/x", "vitest.config.ts", "test: { ...other.test }")).toThrow(/spreads other/)
		expect(expandShell('c=("one")\nif x; then c+=("bun scripts/y.ts"); fi\nrun "${c[@]}"')).toContain('run "one" "bun scripts/y.ts"')
		expect(commandRuns("bun --bun vitest run src/a.test.ts 2>&1 | tee log", "packages/pool-client").collections[0]?.filters).toEqual([
			"src/a.test.ts",
		])
		// What git counts as untracked decides whether the enclave build's tree is clean.
		const nested = "packages/bridge-spec/.gitignore"
		expect(gatedBy(filtersOf("enclave.yml")["enclave"] ?? [])(nested)).toBe(true)
		expect(gatedBy(filtersOf("nightly.yml")["enclave-reproducible"] ?? [])(nested)).toBe(true)
		// gen-remappings resolves the L1 artifacts through bridge-core's manifest, which no import walk names.
		expect(gatedBy(filtersOf("nightly.yml")["bridge-l1-fuzz-invariant"] ?? [])("packages/bridge-core/package.json")).toBe(true)
		expect(gatedBy(filtersOf("nightly.yml")["web-properties"] ?? [])("apps/web/bunfig.toml")).toBe(true)
		expect(configList("include: ['a/**']", "include")).toEqual(["a/**"])
		expect(() => collected({ label: "bun test", dir: ".", include: [BUN_TEST_FILE], exclude: [], filters: [] })).not.toThrow()
		expect(collected({ label: "bun test", dir: ".", include: ["scripts/ci-cd/*.test.ts"], exclude: [], filters: [] })).toContain(
			"scripts/ci-cd/behavior-gating.test.ts",
		)
	})

	test("the guard runs a local action's steps in the directory its caller passes, and refuses a directory it cannot read", () => {
		const input = (name: string) => `\${{ inputs.${name} }}`
		const actions: Record<string, unknown> = {
			outer: {
				inputs: { dir: { default: "." } },
				runs: { steps: [{ uses: "./.github/actions/inner", with: { "working-directory": input("dir") } }] },
			},
			inner: {
				inputs: { "working-directory": { default: "." } },
				runs: { steps: [{ run: "bun run test", "working-directory": input("working-directory") }] },
			},
		}
		const read = (action: string) => actions[action]
		const innerDir = (passed?: Record<string, unknown>) => {
			const inner = actionCalls([{ uses: "./.github/actions/outer", with: passed }], read).find((c) => c.action === "inner")
			return inner && actionDir(inner, input("working-directory"), read)
		}
		expect(innerDir({ dir: "packages/pool-client" })).toBe("packages/pool-client")
		expect(innerDir()).toBe(".")
		expect(() => innerDir({ dir: "${{ matrix.dir }}" })).toThrow(/holds an expression/)
		// A workflow's own step, or its job's default, is held to the same, a called workflow's through its jobs.
		const step = { run: "bun scripts/x.ts", "working-directory": input("dir") } as Step
		expect(() => stepRuns({ steps: [step] })).toThrow(/holds an expression/)
		expect(() => stepRuns({ defaults: { run: { "working-directory": input("dir") } }, steps: [{ run: "bun x" }] })).toThrow(
			/holds an expression/,
		)
	})

	test("no filter pattern holds an extglob, which Bun.Glob, standing in here for paths-filter's picomatch, reads otherwise", () => {
		const patterns = [...FILTER_WORKFLOWS, "nightly.yml"].flatMap((wf) => Object.values(filtersOf(wf)).flat())
		expect(patterns.filter((p) => EXTGLOB.test(p))).toEqual([])
	})

	// Each case is a file a job reads that an earlier cut of these gates let a pull request skip; putting that cut back must fail.
	test("the guard refuses each exclusion or omission that hid a file a job collects or loads", () => {
		const { contracts = [], pins = [], noir = [] } = filtersOf("bridge-contracts.yml")
		const [stack = [], localUnit = []] = ["stack", "local-unit"].map((key) => filtersOf("local-stack.yml")[key] ?? [])
		const e2e = filtersOf("web.yml")["e2e"] ?? []
		const [unit, integration, localStack] = [
			vitestRun("packages/bridge-core", "vitest.config.ts", ["src/client/tee-pin.test.ts"]),
			vitestRun("packages/bridge-core", "vitest.integration.config.ts", []),
			vitestRun("packages/local-stack", "vitest.config.ts", []),
		].map(([run]) => run as Collection)
		const [playwright] = RUNNERS["packages/e2e-kit/scripts/e2e/agent.sh"]?.("") ?? []
		const refused = (c: Collection | undefined, filters: string[][]) => (c === undefined ? [] : uncovered(c, filters))
		const cases: [string, Collection | undefined, string[][], string[][]][] = [
			["a Solidity test under test/unit", walks("contracts/bridge/evm"), [contracts], [[...contracts, "!**/test/unit/**"]]],
			[
				"a pin test whose name vitest reads case-blind",
				unit,
				[contracts, pins],
				[contracts, ["packages/bridge-core/src/client/tee-pin.test.ts"]],
			],
			["a sandbox suite under stack/", integration, [contracts], [[...contracts, "!packages/bridge-core/test/integration/stack/**"]]],
			["a browser spec under test/unit", playwright, [e2e], [[...e2e, "!**/test/unit/**"]]],
			["a Markdown entry the sole-consumer guard walks", walks("contracts/bridge/aztec"), [noir], [[...noir, "!**/*.md"]]],
			["local-stack's unit tests, which the stack job runs", localStack, [stack, localUnit], [stack]],
		]
		for (const [what, c, now, before] of cases) {
			expect(refused(c, now), what).toEqual([])
			expect(refused(c, before).length, what).toBeGreaterThan(0)
		}
		const tsconfigs = noir.filter((p) => !p.endsWith("tsconfig.json"))
		expect(gateGaps([tsconfigs]), "Bun reads labelled-token's tsconfig to run its gate scripts").toContain(
			"packages/labelled-token/tsconfig.json",
		)
		// Each job against its own gate: cases, which starts the bridge suites, covers nothing for the stack job.
		const keys = (job: string) => gatedJobs().find((g) => g.where === `local-stack.yml → ${job}`)?.filters
		expect(keys("stack")).toEqual([stack, localUnit])
		expect(keys("bridge-cases")).toEqual([stack, filtersOf("local-stack.yml").cases ?? []])
		// A `#` import nothing resolves is a gap, and a script that names a test runner must say what it collects.
		const state = join(ROOT, "packages/e2e-kit/.e2e-state")
		mkdirSync(state, { recursive: true })
		const probes = mkdtempSync(join(state, "gate-probe-"))
		try {
			const mapped = relative(ROOT, join(probes, "mapped.ts"))
			writeFileSync(join(ROOT, mapped), 'import "#nowhere"\n')
			expect(gateGaps([["packages/e2e-kit/**"]], [mapped])).toContain(`unfollowed: ${mapped}: import #nowhere`)
			const runner = relative(ROOT, join(probes, "runner.ts"))
			writeFileSync(join(ROOT, runner), 'Bun.spawnSync(["bunx", "vitest", "run"])\n')
			expect(() => commandRuns(`bun ${runner}`, "."), "an undeclared script that runs vitest").toThrow(/declare what it collects/)
		} finally {
			rmSync(probes, { recursive: true, force: true })
		}
	}, 30_000)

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

	// A unit file a job runs by name is left out of its gate with every other, so a filter of its own names it back,
	// as vitest reads the name: a case-blind substring of the path below the package.
	test("the forge job's pin tests and the bridge cases' unit files each start their job", () => {
		const derived = forgeTests()
		expect(derived.flatMap(({ files }) => files).length, "the forge job runs some test file").toBeGreaterThan(0)
		expect(filtersOf("bridge-contracts.yml")["pins"]).toEqual(
			derived.flatMap(({ workspace, files }) => files.flatMap((f) => containing(workspace, f))),
		)
		const pins = gatedBy(filtersOf("bridge-contracts.yml")["pins"] ?? [])
		expect(pins("packages/testnet/SRC/Guards.test.ts"), "as vitest reads a name: case-blind").toBe(true)
		const outputs = workflow("bridge-contracts.yml").jobs.changes.outputs
		expect(outputs.contracts).toContain("steps.filter.outputs.pins == 'true'")
		const jobs = workflow("local-stack.yml").jobs
		const check: string = jobs["bridge-cases"].steps.find((s: Step) => s.name === "Every bridge case passed")?.run ?? ""
		const files = /bun --bun vitest run ((?:src\/\S+\.test\.ts ?)+)/.exec(check)?.[1]?.trim().split(" ") ?? []
		expect(files.length).toBeGreaterThan(0)
		expect(filtersOf("local-stack.yml")["cases"]).toEqual(files.flatMap((f) => containing("packages/bridge-core", f)))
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
			group: "${{ github.event_name == 'pull_request' && format('nightly pr {0}', github.event.pull_request.number) || format('nightly-{0}', inputs.ref || 'refs/heads/main') }}",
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
		// A skipped changes job would skip the matrix two levels down under the default condition.
		expect([jobs.suites.needs, jobs.suites.if]).toEqual([
			"plan",
			`\${{ !cancelled() && needs.plan.result == 'success' && needs.plan.outputs.required != '{"include":[]}' }}`,
		])
		expect([jobs.advisory.needs, jobs.advisory.if]).toEqual([
			"plan",
			`\${{ !cancelled() && needs.plan.result == 'success' && needs.plan.outputs.advisory != '{"include":[]}' }}`,
		])
	})

	// What the walk does not follow, a read by a path built at runtime, each suite names as is.
	test("each suite gates the artifacts its tests read by path", () => {
		const nightly = filtersOf("nightly.yml")
		for (const [suite, reader, artifacts] of [
			...(["labelled-token-net-a", "labelled-token-net-b"] as const).map(
				(suite) =>
					[suite, "packages/labelled-token/test/net/token.ts", ["bridge_stub/target/bridge_stub-BridgeStub.json"]] as const,
			),
			...(
				[
					"testnet-stack-rehearsal",
					"testnet-canary-failures-a",
					"testnet-canary-failures-b",
					"testnet-fork-rehearsal",
					"testnet-send-faults-rehearsal",
					"testnet-pool1-rehearsal",
					"testnet-pause-finality",
					"testnet-pause-rest",
				] as const
			).map(
				(suite) =>
					[suite, "packages/labelled-token/test/net/token.ts", ["bridge_stub/target/bridge_stub-BridgeStub.json"]] as const,
			),
			[
				"tee-policy-properties",
				"packages/tee-policy/src/validity.property.test.ts",
				[
					"token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json",
					"labelled_token/target/labelled_token-LabelledToken.json",
				],
			],
		] as const)
			for (const artifact of artifacts) {
				expect(readFileSync(join(ROOT, reader), "utf8"), `${reader} reads ${artifact}`).toContain(artifact)
				expect(gatedBy(nightly[suite] ?? [])(`contracts/bridge/aztec/${artifact}`), `${suite} → ${artifact}`).toBe(true)
			}
	})

	// The suite names come from the filters of the workflow GitHub runs, at the merge commit; the plan runs the head's
	// script. A name the head does not know, as when oxide adds or renames a suite after the branch started, fails
	// the plan and so the nightly check, and is never dropped.
	test("a suite name the tested head does not know fails the plan", () => {
		const run = Bun.spawnSync(["bun", "scripts/nightly.ts", "--plan", "label-paths-properties", "renamed-suite"], { cwd: ROOT })
		expect(run.exitCode).toBe(2)
		expect(run.stdout.toString()).toBe("")
		expect(run.stderr.toString()).toContain("unknown suite: renamed-suite")
		const plan = (wf().jobs.plan.steps as Step[]).find((s) => s.id === "plan")
		expect(plan?.run).toContain('bun scripts/nightly.ts --plan "${names[@]}" >> "$GITHUB_OUTPUT"')
		expect(plan?.run).not.toMatch(/\|\||; *true|set \+e/)
		const status: string = wf().jobs.status.steps[0].run
		expect(status).toContain('[ "$PLAN" = success ]')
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
		const script = (matched: string, unknown: string, code = 0) => {
			mkdirSync(join(ROOT, "packages/e2e-kit/.e2e-state"), { recursive: true })
			const dir = mkdtempSync(join(ROOT, "packages/e2e-kit/.e2e-state/pick-"))
			try {
				const out = join(dir, "out")
				writeFileSync(out, "")
				const r = Bun.spawnSync(["bash", "-ec", pick?.run ?? ""], {
					env: { ...process.env, MATCHED: matched, UNKNOWN: unknown, GITHUB_OUTPUT: out },
				})
				expect(r.exitCode === 0).toBe(code === 0)
				return readFileSync(out, "utf8")
			} finally {
				rmSync(dir, { recursive: true, force: true })
			}
		}
		expect(script('["_base","sepolia-fork","real-wallet"]', "false")).toBe("suites=sepolia-fork real-wallet\nrun=true\n")
		expect(script('["_base"]', "false")).toBe("suites=\nrun=false\n")
		expect(script("[]", "true")).toBe("suites=\nrun=true\n")
		// A filter key is the pull request's to write; one that would split the output file never reaches it.
		for (const key of ["real-wallet\nrun=false", "a\nb", "real-wallet run=false", "real-wallet sepolia-fork", "*", "-x"])
			expect(script(JSON.stringify(["sepolia-fork", key]), "false", 1), JSON.stringify(key)).toBe("")
	})

	// What no import walk reaches: the image build's inputs, the stack a suite boots, the app a browser tier builds, the
	// pool a suite fetches and deploys. Each is named as the pull-request workflow that owns it names it.
	test("a suite that builds the image, boots the stack, builds the app or fetches the pool gates what that reads", () => {
		const nightly = filtersOf("nightly.yml")
		// Every tracked file the owning PR filter starts on but its workflow and the test files, which the runner model below
		// holds each suite to by what its own runs collect.
		const has = (suite: string, wf: string, filter: string) => {
			const [pr, own] = [gatedBy(filtersOf(wf)[filter] ?? []), gatedBy(nightly[suite] ?? [])]
			const missed = allWalkable().filter((f) => pr(f) && !own(f) && !f.startsWith(".github/workflows/") && !/\.test\.tsx?$/.test(f))
			expect(missed, `${suite} starts on all of ${wf} → ${filter}`).toEqual([])
		}
		has("enclave-reproducible", "enclave.yml", "enclave")
		for (const suite of [
			"local-stack-long-idle",
			"testnet-stack-rehearsal",
			"testnet-canary-failures-a",
			"testnet-canary-failures-b",
			"policy-recovery",
			"policy-recordings",
			"real-wallet",
		])
			has(suite, "local-stack.yml", "stack")
		has("real-wallet", "web.yml", "web")
		for (const suite of SUITES.filter((s) => s.tools.includes("pool"))) {
			expect(nightly[suite.name], suite.name).toContain("packages/pp-env/**")
			// No `!` pattern takes back a file of it but a test file, which the runner model holds each suite to below.
			const starts = gatedBy(nightly[suite.name] ?? [])
			const missed = allWalkable().filter((f) => f.startsWith("packages/pp-env/") && !/\.test\.tsx?$/.test(f) && !starts(f))
			expect(missed, `${suite.name} gates all of pp-env`).toEqual([])
		}
	})

	// Each suite's filter is held as a PR gate is, by the same runner model: what its preparation, its command and its
	// tools' setup actions collect, load and name. A path a pattern names as is must exist.
	test("each suite's filter gates what the suite loads, collects, runs and sets up", () => {
		const gaps: Record<string, string[]> = {}
		for (const [name, patterns] of suiteFilters()) {
			const suite = SUITES.find((s) => s.name === name)
			if (suite === undefined) throw new Error(name)
			const { collections, entries } = suiteRuns(suite)
			// A suite runs the files it names; the globs of its filter are supersets of what those load, so only its runs start the walk.
			const starts = [...entries, ...collections.filter((c) => c.include[0] !== "**").flatMap(collected)]
			const left = [...gateGaps([patterns], starts, false), ...collections.flatMap((c) => uncovered(c, [patterns]))]
			const missing = patterns.filter(
				(p) => !existsSync(join(ROOT, (p.replace(/^!/, "").split(/[*[{]/)[0] ?? "").replace(/\/$/, ""))),
			)
			if (left.length + missing.length > 0) gaps[name] = [...left, ...missing.map((p) => `no such path: ${p}`)]
		}
		expect(gaps).toEqual({})
	}, 60_000)
})

const NIGHTLY_SETUPS: Record<string, string> = {
	aztec: "setup-aztec",
	foundry: "setup-foundry",
	pool: "ppv2-fetch",
	chromium: "setup-playwright",
}

/**
 * What a nightly suite runs, read as a job's steps are: its preparation from the root, its command in its directory,
 * and its tools' setup actions, the Aztec toolchain's among them when it fetches the pool, as the plan sets it up;
 * with those actions' files, the runner and the workflow.
 */
function suiteRuns(suite: (typeof SUITES)[number]): Runs {
	const tools = new Set(suite.tools)
	if (tools.has("pool")) tools.add("aztec")
	const job: Job = {
		steps: ["setup-bun", ...[...tools].map((t) => NIGHTLY_SETUPS[t] ?? t)].map((a) => ({ uses: `./.github/actions/${a}` })),
	}
	const runs = [
		...(suite.prepare ?? []).map((argv) => commandRuns(argv.join(" "), ".")),
		commandRuns(suite.command.join(" "), suite.cwd),
		jobRuns(job),
	]
	const actions = [...actionsOfJob(job)].flatMap((a) => filesUnder(`.github/actions/${a}`))
	return {
		collections: runs.flatMap((r) => r.collections),
		entries: [...runs.flatMap((r) => r.entries), ...actions, "scripts/nightly.ts", ".github/workflows/nightly.yml", "bun.lock"],
	}
}
