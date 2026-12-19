import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { serializeStackManifest } from "../src/stack-manifest"
import { manifest } from "../src/test/client-fakes"
import { localStack } from "./record-fixtures"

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
})
