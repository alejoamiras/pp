import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { pinnedForgeCopy, withPinnedForge } from "./forge"
import { scratchHome } from "./test-support"

const sha256 = (b: string) => createHash("sha256").update(b).digest("hex")
const refused = (pattern: RegExp) =>
	expect.objectContaining({ name: "GuardError", guard: "forge", message: expect.stringMatching(pattern) })

describe("the pinned forge", () => {
	it("copies exactly the bytes that hashed to the pin, 0500 and never over an existing file, and refuses any other", () => {
		const home = scratchHome()
		const src = join(scratchHome(), "forge")
		const bytes = "#!/bin/sh\necho pinned\n"
		writeFileSync(src, bytes, { mode: 0o755 })
		const copy = pinnedForgeCopy(home, src, sha256(bytes))
		expect([copy, readFileSync(copy, "utf8"), statSync(copy).mode & 0o777]).toEqual([join(home, "forge"), bytes, 0o500])
		const elsewhere = scratchHome()
		expect(readFileSync(pinnedForgeCopy(elsewhere, src, sha256(bytes)), "utf8")).toBe(bytes)
		expect(() => pinnedForgeCopy(elsewhere, src, sha256(bytes))).toThrow(/EEXIST/)
		expect(() => pinnedForgeCopy(scratchHome(), src, sha256("another build"))).toThrow(
			refused(/has sha256 [0-9a-f]{64}, the committed/),
		)
		expect(() => pinnedForgeCopy(scratchHome(), join(home, "absent"), sha256(bytes))).toThrow(refused(/cannot be read \(ENOENT\)/))
	})

	it("hands the body a copy in a fresh directory and removes it when the body returns or throws; a mismatch never runs it", async () => {
		const parent = scratchHome()
		const src = join(parent, "src-forge")
		writeFileSync(src, "#!/bin/sh\n", { mode: 0o755 })
		const o = { src, want: sha256("#!/bin/sh\n"), parent }
		const seen: string[] = []
		await withPinnedForge(async (forge) => void seen.push(forge), o)
		const failing = async (forge: string) => {
			seen.push(forge)
			throw new Error("deploy failed")
		}
		await expect(withPinnedForge(failing, o)).rejects.toThrow("deploy failed")
		let ran = false
		const marks = async () => {
			ran = true
		}
		await expect(withPinnedForge(marks, { ...o, want: sha256("other") })).rejects.toEqual(refused(/has sha256/))
		expect([ran, seen.length, new Set(seen).size]).toEqual([false, 2, 2])
		for (const forge of seen)
			expect([dirname(forge), existsSync(dirname(forge))]).toEqual([expect.stringMatching(/\/forge-\w+$/), false])
		expect(readdirSync(parent)).toEqual(["src-forge"])
	})
})
