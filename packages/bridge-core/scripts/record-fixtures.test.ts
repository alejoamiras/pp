import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { serializeStackManifest } from "../src/stack-manifest"
import { manifest } from "../src/test/client-fakes"
import { FIXTURES_DIR } from "@pp/tee-policy/fixtures"
import { folderProblems, LIVE_CASES, liveFilter, localStack } from "./record-fixtures"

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

describe("record-fixtures", () => {
	it("reads only the local chain's manifest, whose every endpoint is on this host", () => {
		expect(localStack(manifestFile("local.json", 31337, LOCAL)).chainId).toBe(31337)
		expect(() => localStack(undefined)).toThrow("PP_STACK_MANIFEST is not set")
		expect(() => localStack(manifestFile("other.json", 11155111, "https://rpc.example"))).toThrow("local chain 31337 only")
		expect(() => localStack(manifestFile("remote.json", 31337, "https://rpc.example"))).toThrow("loopback")
	})

	it("filters the live cases by their recordings' names, which start exactly one record case's title each", () => {
		const source = readFileSync(join(import.meta.dirname, "../test/integration/stack/policy.record.test.ts"), "utf8")
		const titles = [...source.matchAll(/\bit\("([^"]+)"/g)].map((m) => m[1] ?? "")
		const filter = new RegExp(liveFilter())
		expect(titles.filter((t) => filter.test(t))).toEqual(LIVE_CASES.map((names) => expect.stringMatching(`^${names.join(", ")}: `)))
		expect(() => liveFilter([["s1-transfer-pair", "s1-transfer-renamed"]])).toThrow("not a recording: s1-transfer-renamed")
	})

	it("holds a live run's folder to fixtures:check, and to exactly the recordings asked for", async () => {
		const out = join(dir, "live")
		mkdirSync(out)
		copyFileSync(join(FIXTURES_DIR, "s2-ragequit.json"), join(out, "s2-ragequit.json"))
		expect(await folderProblems(out, ["s2-ragequit"])).toEqual([])
		expect(await folderProblems(out, ["s2-ragequit", "s1-claim"])).toEqual(["s1-claim was not recorded"])
		const misfiled = readFileSync(join(out, "s2-ragequit.json"), "utf8").replace('"name": "s2-ragequit"', '"name": "s2-unrelated-logs"')
		writeFileSync(join(out, "s2-unrelated-logs.json"), misfiled)
		expect(await folderProblems(out, ["s2-ragequit"])).toEqual([
			"s2-unrelated-logs was not asked for",
			"s2-unrelated-logs does not carry its scenario: the settle of a ragequit whose transaction also carries another token's S1",
		])
	})
})
