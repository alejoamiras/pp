import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { serializeStackManifest } from "../src/stack-manifest"
import { manifest } from "../src/test/client-fakes"
import { FIXTURES_DIR } from "@pp/tee-policy/fixtures"
import { LIVE_CASES } from "./live-cases"
import { folderProblems, liveFilter, localStack } from "./record-fixtures"

const dir = mkdtempSync(join(tmpdir(), "record-fixtures-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const LOCAL = "http://127.0.0.1:8545"

/** A manifest file for `chainId` whose every endpoint is `rpc`, its URLs swapped in after serializing. */
function manifestFile(name: string, chainId: number, rpc: string): string {
	const path = join(dir, name)
	const m = { ...manifest(), chainId, l1Rpc: LOCAL, aztecNode: LOCAL, pool: { ...manifest().pool, aspApiUrl: LOCAL } }
	writeFileSync(path, serializeStackManifest(m).replaceAll(LOCAL, rpc))
	return path
}

/** Bun's transpiler: this package's unit tests run only on Bun, and its types are Node's. */
const transpiler = (globalThis as unknown as { Bun: { Transpiler: new (o: { loader: "ts" }) => { transformSync(s: string): string } } }).Bun

/** A string literal with no escape and no substitution, the whole argument: its text. */
const LITERAL = /^(?:"([^"\\]*)"|'([^'\\]*)'|`([^`\\$]*)`)\s*[,)]/

/**
 * The titles in `source` of its one describe and of its tests; vitest's `-t` matches the two joined by a space. Comments
 * are gone and white space is even once the transpiler has printed it. A test called through a modifier such as
 * `it.each`, or on a title that is not a literal, throws, as does any number of describes but one.
 */
function titles(source: string): { suite: string; tests: string[] } {
	const code = new transpiler.Transpiler({ loader: "ts" }).transformSync(source)
	const title = (at: string) => {
		const m = LITERAL.exec(at)
		if (!m) throw new Error(`not a literal title: ${at.slice(0, 40)}`)
		return m[1] ?? m[2] ?? m[3] ?? ""
	}
	const suites = [...code.matchAll(/^\s*describe(?:\.\w+\([^\n]*?\))?\(([^\n]*)/gm)].map((m) => title(m[1] ?? ""))
	if (suites.length !== 1) throw new Error(`expects one describe, found ${suites.length}`)
	const tests = [...code.matchAll(/^\s*(?:it|test)([.(])([^\n]*)/gm)].map((m) => {
		if (m[1] === ".") throw new Error(`a test through a modifier: ${m[0].trim().slice(0, 40)}`)
		return title(m[2] ?? "")
	})
	return { suite: suites[0]!, tests }
}

describe("record-fixtures", () => {
	it("reads only the local chain's manifest, whose every endpoint is on this host", () => {
		expect(localStack(manifestFile("local.json", 31337, LOCAL)).chainId).toBe(31337)
		expect(() => localStack(undefined)).toThrow("PP_STACK_MANIFEST is not set")
		expect(() => localStack(manifestFile("other.json", 11155111, "https://rpc.example"))).toThrow("local chain 31337 only")
		expect(() => localStack(manifestFile("remote.json", 31337, "https://rpc.example"))).toThrow("loopback")
	})

	it("filters the live cases by their recordings' names, which start exactly one record case's title each", () => {
		// Every file `vitest.record.config.ts` includes.
		const stack = join(import.meta.dirname, "../test/integration/stack")
		const files = readdirSync(stack, { recursive: true, encoding: "utf8" })
			.filter((f) => f.endsWith(".record.test.ts"))
			.sort()
		const filter = new RegExp(liveFilter())
		const matched = files.flatMap((f) => {
			const { suite, tests } = titles(readFileSync(join(stack, f), "utf8"))
			return tests.filter((t) => filter.test(`${suite} ${t}`))
		})
		expect(matched).toEqual(LIVE_CASES.map((c) => expect.stringMatching(`^${c.join(", ")}: `)))
		expect(() => liveFilter([["s1-transfer-pair", "s1-transfer-renamed"]])).toThrow("not a recording: s1-transfer-renamed")
	})

	it("reads a test title in any quote and spacing, and refuses a form it cannot read", () => {
		const suite = (body: string) => `describe.skipIf(false)('d', () => {\n${body}\n})`
		const read = titles(suite("test (\n `a: x`, () => {}) // it(\"c\", () => {})\n it( 'b', () => {})"))
		expect(read).toEqual({ suite: "d", tests: ["a: x", "b"] })
		expect(() => titles(suite('it.each([1])("e", () => {})'))).toThrow("a test through a modifier")
		expect(() => titles(suite('for (const t of ["a"]) it(t, () => {})'))).toThrow("not a literal title")
		expect(() => titles(suite('it("a: " + "b", () => {})'))).toThrow("not a literal title")
		expect(() => titles(suite('describe("inner", () => {})'))).toThrow("expects one describe, found 2")
	})

	it("holds a live run's folder to fixtures:check, and to exactly the recordings asked for", async () => {
		const out = join(dir, "live")
		mkdirSync(out)
		const pair = ["s1-ragequit", "s2-ragequit"]
		for (const n of pair) copyFileSync(join(FIXTURES_DIR, `${n}.json`), join(out, `${n}.json`))
		expect(await folderProblems(out, pair)).toEqual([])
		expect(await folderProblems(out, [...pair, "s1-claim"])).toEqual(["s1-claim was not recorded"])
		const misfiled = readFileSync(join(out, "s2-ragequit.json"), "utf8").replace('"name": "s2-ragequit"', '"name": "s2-unrelated-logs"')
		writeFileSync(join(out, "s2-unrelated-logs.json"), misfiled)
		expect(await folderProblems(out, pair)).toEqual([
			"s2-unrelated-logs was not asked for",
			"s2-unrelated-logs does not carry its scenario: the settle of a ragequit whose transaction also carries a complete S1 under another tag",
			"s2-unrelated-logs settles s1-unrelated-logs, which is not here",
		])
		// A file cut short is one problem of its own, beside every other.
		writeFileSync(join(out, "s1-claim.json"), "{")
		expect(await folderProblems(out, [...pair, "s1-claim"])).toEqual([
			"s2-unrelated-logs was not asked for",
			"s1-claim does not parse as a recording",
			"s2-unrelated-logs does not carry its scenario: the settle of a ragequit whose transaction also carries a complete S1 under another tag",
			"s2-unrelated-logs settles s1-unrelated-logs, which is not here",
		])
	})
})
