import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { REFUSED } from "../../test/no-fetched-code-refused.ts"
import { forgeBin, pinnedToolBytes } from "../env/toolchain.ts"
import { deployPoolOn } from "./deploy.ts"

/** This host's pinned forge, which the deploy checks before anything else; CI's unit job installs it. */
const PINNED = [forgeBin(), Bun.which("forge")].find((p): p is string => {
	try {
		return !!p && !!pinnedToolBytes("forge", p)
	} catch {
		return false
	}
})
if (!PINNED && process.env.PP_TESTNET_PINNED_FORGE === "required") throw new Error("no pinned forge on this host")

const parent = join(homedir(), ".cache/pp/pp-env")
mkdirSync(parent, { recursive: true })
const dir = mkdtempSync(join(parent, "sepolia-deploy-test-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const o = {
	rpcUrl: "http://127.0.0.1:1",
	sendRpcUrl: "http://127.0.0.1:1",
	chainId: 11155111,
	deployerKey: `0x${"11".repeat(32)}`,
	mint: { to: `0x${"22".repeat(20)}`, amount: 1n },
	runDir: "",
	checkBuild: () => {
		throw new Error("checkBuild ran")
	},
} as const

test("refuses a relative forge before any read, build or key use", async () => {
	await expect(deployPoolOn({ ...o, forge: "forge" })).rejects.toThrow("forge must be an absolute path, not forge")
	await expect(deployPoolOn({ ...o, forge: "./bin/forge" })).rejects.toThrow("forge must be an absolute path, not ./bin/forge")
})

/** Loads `entry` under the no-fetched-code preload and runs `call` on it, printing what it threw. */
function underPreload(entry: string, call: string): string {
	const script = `try { const m = await import(${JSON.stringify(join(import.meta.dir, entry))}); ${call} } catch (e) { console.log(e.message) }`
	const preload = join(import.meta.dir, "../../test/no-fetched-code.ts")
	const r = Bun.spawnSync([process.execPath, "--preload", preload, "-e", script], { stdout: "pipe", stderr: "pipe" })
	return r.stdout.toString() + r.stderr.toString()
}

test("runs no forge whose bytes are off the pin, whatever path names it, before any read, build or key use", async () => {
	const other = join(dir, "forge")
	writeFileSync(other, "#!/bin/sh\n", { mode: 0o755 })
	await expect(deployPoolOn({ ...o, forge: other })).rejects.toThrow(`${other} has sha256`)
})

test.skipIf(!PINNED)("the deploy entry loads no fetched code, and verifies the checkout before any read, build or key use", () => {
	const options = JSON.stringify({ ...o, mint: { ...o.mint, amount: "1" }, checkBuild: undefined, forge: PINNED })
	expect(underPreload("deploy.ts", `await m.deployPoolOn(${options})`)).toContain(REFUSED)
	// The whole Sepolia entry evaluates the fetched SDKs as it loads: with no checkout, it cannot load at all.
	expect(underPreload("index.ts", "")).toMatch(/loaded fetched code|Cannot find (module|package)/)
})
