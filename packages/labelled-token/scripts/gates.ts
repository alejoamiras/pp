/**
 * Static app-circuit gates of every private function of the token and the hub, from `aztec profile gates`.
 *
 *   gates.ts           profile the committed artifacts into bench/gates.json (token) and bench/hub-gates.json
 *   gates.ts --stock   profile the stock aztec-standards Token into bench/stock-gates.json
 *   gates.ts --check   profile again; fail if a committed profile differs or a function is over its budget
 *                      (bench/budget.json, bench/hub-budget.json)
 *
 * CI's parity job proves each committed artifact compiles from source to the same class id, which
 * fixes every private function's circuit, so profiling the committed artifact measures the source.
 */
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolvePackageAsset } from "@nulo-sh/resolve-asset"

/** Gates per function name. */
export type Gates = Record<string, number>

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..")
const bench = join(pkg, "bench")
const contracts = join(pkg, "../../contracts/bridge/aztec")

/** Each profiled artifact with its committed profile and budget, both under bench/. */
export const TARGETS = [
	{ artifact: join(contracts, "labelled_token/target/labelled_token-LabelledToken.json"), gates: "gates.json", budget: "budget.json" },
	{
		artifact: join(contracts, "token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json"),
		gates: "hub-gates.json",
		budget: "hub-budget.json",
	},
] as const

/** Profiles one artifact. The CLI reads every JSON in its directory, so the artifact is copied alone. */
export function profile(artifact: string): Gates {
	const home = process.env.AZTEC_HOME ?? join(homedir(), ".aztec/versions/6.0.0")
	const cache = join(homedir(), ".cache/pp")
	mkdirSync(cache, { recursive: true })
	const dir = mkdtempSync(join(cache, "gates-"))
	try {
		copyFileSync(artifact, join(dir, "artifact.json"))
		const run = spawnSync(join(home, "node_modules/.bin/aztec"), ["profile", "gates", "--json", dir], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${home}/bin:${home}/node_modules/.bin:${process.env.PATH ?? ""}` },
			maxBuffer: 64 * 1024 * 1024,
		})
		if (run.status !== 0) throw new Error(`aztec profile gates failed (${run.status}): ${run.stderr}`)
		const rows = (run.stdout.trim() === "" ? [] : JSON.parse(run.stdout)) as { name: string; gates: number }[]
		const entries = rows.map((r): [string, number] => [r.name.slice(r.name.indexOf("::") + 2), r.gates])
		return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

/**
 * Every function must have a budget and stay within it, and every budget must be measured: the
 * profiler skips a function flagged `is_unconstrained`, a flag the class id does not bind.
 */
export function overBudget(gates: Gates, budget: Gates): string[] {
	const measured = Object.entries(gates).flatMap(([fn, n]) => {
		const cap = budget[fn]
		if (cap === undefined) return [`${fn}: no budget`]
		return n > cap ? [`${fn}: ${n} gates, budget ${cap}`] : []
	})
	const unmeasured = Object.keys(budget).filter((fn) => gates[fn] === undefined)
	return [...measured, ...unmeasured.map((fn) => `${fn}: budgeted, not measured`)]
}

/** Differences between a fresh profile and the committed one, in both directions. */
export function drift(fresh: Gates, committed: Gates): string[] {
	const names = new Set([...Object.keys(fresh), ...Object.keys(committed)])
	return [...names].flatMap((fn) =>
		fresh[fn] === committed[fn] ? [] : [`${fn}: committed ${committed[fn] ?? "none"}, measured ${fresh[fn] ?? "none"}`],
	)
}

const readGates = (name: string): Gates => JSON.parse(readFileSync(join(bench, name), "utf8")) as Gates
const writeGates = (name: string, gates: Gates) => writeFileSync(join(bench, name), `${JSON.stringify(gates, null, "\t")}\n`)

function check(): number {
	let failed = false
	for (const t of TARGETS) {
		const fresh = profile(t.artifact)
		const problems = [...drift(fresh, readGates(t.gates)), ...overBudget(fresh, readGates(t.budget))]
		for (const p of problems) console.error(`✖ bench/${t.gates}: ${p}`)
		if (problems.length === 0)
			console.log(`✔ ${Object.keys(fresh).length} private functions match bench/${t.gates} and bench/${t.budget}`)
		failed ||= problems.length > 0
	}
	return failed ? 1 : 0
}

if (import.meta.main) {
	const mode = process.argv[2]
	if (mode === "--check") process.exit(check())
	if (mode === "--stock") {
		const stock = resolvePackageAsset("@aztec-foundation/aztec-standards", "target/token_contract-Token.json", {
			from: import.meta.url,
		})
		writeGates("stock-gates.json", profile(stock))
	} else {
		for (const t of TARGETS) writeGates(t.gates, profile(t.artifact))
	}
}
