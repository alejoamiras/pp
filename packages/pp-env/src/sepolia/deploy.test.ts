import { expect, test } from "bun:test"
import { join } from "node:path"
import { REFUSED } from "../../test/no-fetched-code.ts"
import { deployPoolOn } from "./deploy.ts"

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

test("the deploy entry loads no fetched code, and verifies the checkout before any read, build or key use", () => {
	const options = JSON.stringify({ ...o, mint: { ...o.mint, amount: "1" }, checkBuild: undefined, forge: "/pinned/forge" })
	expect(underPreload("deploy.ts", `await m.deployPoolOn(${options})`)).toContain(REFUSED)
	// The whole Sepolia entry evaluates the fetched SDKs as it loads: with no checkout, it cannot load at all.
	expect(underPreload("index.ts", "")).toMatch(/loaded fetched code|Cannot find (module|package)/)
})
