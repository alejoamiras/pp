import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { aztecPin, requireToolchain, toolchainRoot } from "./aztec-toolchain.ts"

const PIN = JSON.parse(readFileSync(join(import.meta.dir, "../../bridge-core/package.json"), "utf8")).dependencies["@aztec-labs/aztec.js"]

// On real disk, as every run's scratch is: a killed run's tmpfs files would stay in memory.
const parent = join(homedir(), ".cache/pp/run-isolation")
mkdirSync(parent, { recursive: true })
const scratch = mkdtempSync(join(parent, "aztec-toolchain-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** A directory holding each of `tools` as an executable file. */
function stubRoot(name: string, tools: string[]): string {
	const root = join(scratch, name)
	for (const tool of tools) {
		mkdirSync(dirname(join(root, tool)), { recursive: true })
		writeFileSync(join(root, tool), "#!/bin/sh\n", { mode: 0o755 })
	}
	mkdirSync(root, { recursive: true })
	return root
}

describe("toolchainRoot", () => {
	test("is AZTEC_HOME when set, absolute and without . or .. segments; an empty AZTEC_HOME counts as unset", () => {
		expect(toolchainRoot({ env: { AZTEC_HOME: "/opt/aztec" }, home: "/h" })).toBe("/opt/aztec")
		// `/opt/link/../aztec` is another directory to the kernel than to a lexical join when `link` is a symlink.
		for (const bad of ["rel/aztec", "/opt/link/../aztec", "/opt/./aztec"])
			expect(() => toolchainRoot({ env: { AZTEC_HOME: bad }, home: "/h" })).toThrow(
				`AZTEC_HOME must be an absolute path without . or .. segments, not ${JSON.stringify(bad)}`,
			)
		expect(toolchainRoot({ env: { AZTEC_HOME: "" }, home: "/h" })).toBe(`/h/.aztec/versions/${PIN}`)
	})

	test("is ~/.aztec/versions/<bridge-core's @aztec-labs/aztec.js pin> when AZTEC_HOME is unset", () => {
		expect(aztecPin()).toBe(PIN)
		expect(toolchainRoot({ env: {}, home: "/h" })).toBe(`/h/.aztec/versions/${PIN}`)
	})
})

describe("requireToolchain", () => {
	test("returns the root once every tool is there, and otherwise names the path tried and AZTEC_HOME", () => {
		const full = stubRoot("full", ["bin/aztec-nargo"])
		expect(requireToolchain(["bin/aztec-nargo"], { env: { AZTEC_HOME: full } })).toBe(full)

		const home = join(scratch, "empty-home")
		const fallback = join(home, ".aztec/versions", PIN)
		expect(() => requireToolchain(["bin/aztec-nargo"], { env: {}, home })).toThrow(
			`no Aztec toolchain at ${fallback} (AZTEC_HOME is unset, so this is the default for the pinned ${PIN}); set AZTEC_HOME to a ${PIN} toolchain root`,
		)
		// A tool that is absent, not executable, or a directory is missing alike.
		writeFileSync(join(full, "bin/bb"), "", { mode: 0o644 })
		mkdirSync(join(full, "bin/aztec"))
		expect(() =>
			requireToolchain(["bin/aztec-nargo", "bin/aztec-anvil", "bin/bb", "bin/aztec"], { env: { AZTEC_HOME: full } }),
		).toThrow(`the Aztec toolchain at ${full} lacks bin/aztec-anvil, bin/bb, bin/aztec (AZTEC_HOME is ${full})`)
		// An aztec-up install home, which holds the toolchain under versions/<pin>.
		const install = stubRoot("install", [`versions/${PIN}/bin/aztec-nargo`])
		expect(() => requireToolchain(["bin/aztec-nargo"], { env: { AZTEC_HOME: install } })).toThrow(
			`point AZTEC_HOME at ${join(install, "versions", PIN)}, the toolchain inside it`,
		)
	})

	test("its CLI prints the root, or exits 1 with the reason, for the shell scripts that read it", () => {
		const full = stubRoot("cli", ["bin/aztec-anvil"])
		const cli = (env: Record<string, string>, ...tools: string[]) =>
			Bun.spawnSync(["bun", join(import.meta.dir, "aztec-toolchain-cli.ts"), ...tools], {
				env: { PATH: process.env.PATH ?? "", HOME: scratch, ...env },
			})
		const ok = cli({ AZTEC_HOME: full }, "bin/aztec-anvil")
		expect([ok.exitCode, ok.stdout.toString()]).toEqual([0, `${full}\n`])
		const missing = cli({ AZTEC_HOME: join(scratch, "nowhere") }, "bin/aztec-anvil")
		expect([missing.exitCode, missing.stdout.toString()]).toEqual([1, ""])
		expect(missing.stderr.toString()).toContain(`no Aztec toolchain at ${join(scratch, "nowhere")} (AZTEC_HOME is`)
		expect(cli({ AZTEC_HOME: full }).exitCode).toBe(2)
	})
})
