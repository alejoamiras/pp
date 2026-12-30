// The pool half of a tick that posts: the pool root over a downloaded set, and the snapshot body, which rebuilds
// both trees. Run: bun run bench:tick [--leaves=1000,262144] [--ticks=1]
// Prints one JSON line per list length, the slowest of `ticks` runs, and exits 1 when one passes 120 s.
import { aspLeaf, buildLeanImt } from "@pp/bridge-spec"
import { MAX_LEAVES } from "@pp/label-paths"
import { SnapshotBook } from "../src/server"

const BOUND_MS = 120_000

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback
const sizes = arg("leaves", `1000,${MAX_LEAVES}`).split(",").filter(Boolean).map(Number)
const ticks = Number(arg("ticks", "1"))

/** One tick's pool half, timed by part. */
function tick(leaves: bigint[]) {
	const t0 = performance.now()
	const poolRoot = buildLeanImt(leaves).root
	const t1 = performance.now()
	new SnapshotBook().prepare({ sequence: 1n, poolRoot, birthRoot: 0n, poolLeaves: leaves, birthLeaves: [] })
	const t2 = performance.now()
	return { rootMs: Math.round(t1 - t0), bodyMs: Math.round(t2 - t1), totalMs: Math.round(t2 - t0) }
}

let failed = false
for (const n of sizes) {
	const leaves = Array.from({ length: n }, (_, i) => aspLeaf(BigInt(i + 1)))
	const runs = Array.from({ length: ticks }, () => tick(leaves))
	const slowest = (part: "rootMs" | "bodyMs" | "totalMs") => Math.max(...runs.map((r) => r[part]))
	const totalMs = slowest("totalMs")
	failed ||= totalMs > BOUND_MS
	console.log(
		JSON.stringify({ leaves: n, ticks, rootMs: slowest("rootMs"), bodyMs: slowest("bodyMs"), totalMs, pass: totalMs <= BOUND_MS }),
	)
}
process.exit(failed ? 1 : 0)
