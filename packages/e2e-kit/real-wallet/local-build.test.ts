import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { LOCAL_WALLET_ENV, localWalletBuild } from "./local-build"

describe("localWalletBuild", () => {
	const dirs: string[] = []
	const unpacked = (manifest: boolean) => {
		const dir = mkdtempSync(join(tmpdir(), "local-wallet-"))
		dirs.push(dir)
		if (manifest) writeFileSync(join(dir, "manifest.json"), "{}")
		return dir
	}
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
	})

	it("is the pinned release when the variable is unset or empty", () => {
		expect(localWalletBuild({})).toBeUndefined()
		expect(localWalletBuild({ [LOCAL_WALLET_ENV]: "", CI: "true" })).toBeUndefined()
	})

	it("names the unpacked build on a local run", () => {
		const dir = unpacked(true)
		expect(localWalletBuild({ [LOCAL_WALLET_ENV]: dir })).toBe(dir)
	})

	it("refuses with CI set, naming the variable, before reading the directory", () => {
		expect(() => localWalletBuild({ [LOCAL_WALLET_ENV]: unpacked(true), CI: "true" })).toThrow(LOCAL_WALLET_ENV)
		expect(() => localWalletBuild({ [LOCAL_WALLET_ENV]: "/nonexistent", CI: "" })).toThrow(/CI set/)
	})

	it("refuses a directory with no manifest.json", () => {
		expect(() => localWalletBuild({ [LOCAL_WALLET_ENV]: unpacked(false) })).toThrow(/no manifest\.json/)
	})
})
