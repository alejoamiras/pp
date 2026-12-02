import { afterAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { checkedTool, FOUNDRY, PLATFORM, pinnedToolBytes } from "./toolchain.ts"

const parent = join(homedir(), ".cache/pp/pp-env")
mkdirSync(parent, { recursive: true })
const dir = mkdtempSync(join(parent, "toolchain-test-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const ran = join(dir, "ran")
/** A stand-in binary that records any run of it. */
function fake(name: string): { bin: string; sha: string } {
	const bin = join(dir, name)
	writeFileSync(bin, `#!/bin/sh\necho ${name} >> '${ran}'\n`, { mode: 0o755 })
	return { bin, sha: createHash("sha256").update(readFileSync(bin)).digest("hex") }
}

test("refuses bytes off the pin, an unreadable path and an unpinned platform, naming the manual install", () => {
	const { bin, sha } = fake("pinned")
	expect(pinnedToolBytes("forge", bin, sha).toString()).toContain("pinned")
	const archive = FOUNDRY.platforms[PLATFORM]?.archive ?? `the ${PLATFORM} archive`
	expect(() => pinnedToolBytes("forge", bin, "0".repeat(64))).toThrow(`${bin} has sha256 ${sha}, the committed forge ${FOUNDRY.version}`)
	expect(() => pinnedToolBytes("forge", bin, "0".repeat(64))).toThrow(`unpack ${archive}`)
	expect(() => pinnedToolBytes("anvil", join(dir, "absent"), sha)).toThrow(/absent cannot be read \(ENOENT\); unpack/)
	// An empty digest stands for a platform the file pins nothing for.
	expect(() => pinnedToolBytes("forge", bin, "")).toThrow(`no committed forge digest for ${PLATFORM}`)
	expect(existsSync(ran)).toBe(false)
})

test("runs nothing it checks, and hands out one private copy per process of the first candidate on the pin", async () => {
	const [other, pinned] = [fake("other"), fake("pin")]
	const candidates = [other.bin, join(dir, "absent"), pinned.bin]
	const [a, b] = await Promise.all([checkedTool("anvil", candidates, pinned.sha), checkedTool("anvil", candidates, pinned.sha)])
	expect([a === b, a === pinned.bin, readFileSync(a, "utf8"), statSync(a).mode & 0o777, statSync(dirname(a)).mode & 0o777]).toEqual([
		true,
		false,
		readFileSync(pinned.bin, "utf8"),
		0o500,
		0o700,
	])
	expect(dirname(dirname(a))).toBe(join(homedir(), ".cache/pp/pp-env/checked"))
	await expect(checkedTool("anvil", [other.bin, join(dir, "absent")], pinned.sha)).rejects.toThrow(
		`no anvil ${FOUNDRY.version} among 2 candidates: ${other.bin} has sha256 ${other.sha}`,
	)
	expect(existsSync(ran)).toBe(false)
})

test("a process's copy is gone when it exits, and a dead process's is removed by the next check", async () => {
	const { bin, sha } = fake("exits")
	const script = `const { checkedTool } = await import(${JSON.stringify(join(import.meta.dir, "toolchain.ts"))}); console.log(await checkedTool("forge", [${JSON.stringify(bin)}], ${JSON.stringify(sha)}))`
	const child = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" })
	const copy = child.stdout.toString().trim()
	expect([child.exitCode, copy.length > 0, existsSync(dirname(copy))]).toEqual([0, true, false])
	// A copy left by a process killed outright: its pid no longer runs. Another, which cannot be removed,
	// must not block the check.
	const dead = Bun.spawnSync(["true"]).pid
	const [left, stuck] = ["left", "stuck"].map((n) => join(homedir(), ".cache/pp/pp-env/checked", `${dead}-${n}`)) as [string, string]
	mkdirSync(left, { recursive: true })
	mkdirSync(join(stuck, "inner"), { recursive: true })
	chmodSync(stuck, 0o500)
	try {
		await checkedTool("forge", [bin], sha)
		expect([existsSync(left), existsSync(stuck)]).toEqual([false, true])
	} finally {
		chmodSync(stuck, 0o700)
		rmSync(stuck, { recursive: true, force: true })
	}
})
