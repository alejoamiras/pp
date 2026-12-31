import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { EXPERIMENTAL_FILES } from "../../packages/bridge-core/scripts/check-cases"
import { type Durations, planFiles, planShards } from "../shard-plan"

const ROOT = join(import.meta.dir, "..", "..")
const CORE = join(ROOT, "packages/bridge-core")
const STACK_FILES = "test/integration/stack/**/*.stack.test.ts"

describe("planShards", () => {
	test("scales a file by its test count, prices an unknown file at the record's rate, and ignores input order", () => {
		const record: Durations = { "a.spec.ts": { tests: 2, seconds: 100 }, "b.spec.ts": { tests: 1, seconds: 20 } }
		const specs = [
			{ file: "a.spec.ts", tests: 4 },
			{ file: "b.spec.ts", tests: 1 },
			{ file: "c.spec.ts", tests: 3 },
		]
		const expected = [
			{ files: ["a.spec.ts"], seconds: 200 },
			{ files: ["c.spec.ts", "b.spec.ts"], seconds: 140 },
		]
		expect(planShards(specs, 2, record)).toEqual(expected)
		expect(planShards([...specs].reverse(), 2, record)).toEqual(expected)
	})

	test("splits by test count when the record is empty, and refuses a bad shard count or a repeated file", () => {
		const specs = [
			{ file: "x.spec.ts", tests: 3 },
			{ file: "y.spec.ts", tests: 2 },
			{ file: "z.spec.ts", tests: 2 },
		]
		expect(planShards(specs, 2, {}).map((shard) => shard.files)).toEqual([["x.spec.ts"], ["y.spec.ts", "z.spec.ts"]])
		expect(() => planShards(specs, 0, {})).toThrow("not a shard count")
		expect(() => planShards([...specs, specs[0]!], 2, {})).toThrow("listed twice")
	})

	test("planFiles costs a recorded file its seconds and an unrecorded one a single test at the record's rate", () => {
		const record: Durations = { "a.test.ts": { tests: 4, seconds: 100 }, "b.test.ts": { tests: 1, seconds: 60 } }
		expect(planFiles(["c.test.ts", "b.test.ts", "a.test.ts"], 2, record)).toEqual([
			{ files: ["a.test.ts"], seconds: 100 },
			{ files: ["b.test.ts", "c.test.ts"], seconds: 92 },
		])
	})
})

describe("the bridge stack suite's shards", () => {
	const files = [...new Bun.Glob(STACK_FILES).scanSync(CORE)].sort()
	const record = JSON.parse(readFileSync(join(CORE, "test/integration/stack/shard-durations.json"), "utf8")) as Durations

	// The sequencer sees exactly the files vitest.stack.config.ts includes, keyed as this test keys them.
	test("plan every stack file into exactly one shard at any count, a file the record lacks included", () => {
		expect(readFileSync(join(CORE, "vitest.stack.config.ts"), "utf8")).toContain(`include: ["${STACK_FILES}"]`)
		expect(files.length).toBeGreaterThan(10)
		const suite = [...files, "test/integration/stack/unrecorded.stack.test.ts"]
		for (let total = 1; total <= suite.length + 1; total++) {
			const planned = planFiles(suite, total, record).flatMap((shard) => shard.files)
			expect(planned.toSorted(), `${total} shards`).toEqual(suite.toSorted())
		}
	})

	test("record no file the suite no longer has, nor one the shards leave out", () => {
		expect(Object.keys(record).filter((file) => !files.includes(file))).toEqual([])
		expect(Object.keys(record).filter((file) => EXPERIMENTAL_FILES.some((e) => e.file === file))).toEqual([])
	})
})
