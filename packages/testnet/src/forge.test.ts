import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { pinnedForge, withPinnedForge } from "./forge"
import { scratchHome } from "./test-support"

const sha256 = (b: string) => createHash("sha256").update(b).digest("hex")
const refused = (pattern: RegExp) =>
	expect.objectContaining({ name: "GuardError", guard: "forge", message: expect.stringMatching(pattern) })

describe("the pinned forge", () => {
	it("hashes the binary's bytes against the pin and refuses any other, or none", () => {
		const src = join(scratchHome(), "forge")
		const bytes = "#!/bin/sh\necho pinned\n"
		writeFileSync(src, bytes, { mode: 0o755 })
		expect(pinnedForge(src, sha256(bytes)).toString()).toBe(bytes)
		expect(() => pinnedForge(src, sha256("another build"))).toThrow(refused(/has sha256 [0-9a-f]{64}, the committed/))
		expect(() => pinnedForge(join(dirname(src), "absent"), sha256(bytes))).toThrow(refused(/cannot be read \(ENOENT\)/))
	})

	it("hands the body a 0500 copy of those bytes in a fresh directory and removes it when the body returns or throws", async () => {
		const parent = join(scratchHome(), "runs")
		const bytes = Buffer.from("#!/bin/sh\n")
		const seen: string[] = []
		await withPinnedForge(bytes, parent, async (forge) => {
			seen.push(forge)
			expect([readFileSync(forge, "utf8"), statSync(forge).mode & 0o777, statSync(dirname(forge)).mode & 0o777]).toEqual([
				"#!/bin/sh\n",
				0o500,
				0o700,
			])
		})
		const failing = async (forge: string) => {
			seen.push(forge)
			throw new Error("deploy failed")
		}
		await expect(withPinnedForge(bytes, parent, failing)).rejects.toThrow("deploy failed")
		expect([seen.length, new Set(seen).size]).toEqual([2, 2])
		for (const forge of seen)
			expect([dirname(forge), existsSync(dirname(forge))]).toEqual([expect.stringMatching(/\/runs\/forge-\w+$/), false])
		expect(readdirSync(parent)).toEqual([])
	})
})
