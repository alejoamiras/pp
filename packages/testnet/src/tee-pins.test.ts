import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { type Hex, keccak256, pad } from "viem"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import {
	addressWord,
	committedPcr0,
	fixturePcr0,
	PINNED_RUNTIMES,
	pcr0Hash,
	RUNTIME_PINS,
	type RuntimePin,
	runtimeProblem,
	uintWord,
} from "./tee-pins"
import { scratchHome } from "./test-support"

// A 128-byte runtime: OWNER at bytes 0 and 64, VERSION at 32, code after.
const W = (h: Hex) => h.slice(2)
const ZERO = `0x${"00".repeat(32)}` as Hex
const CODE = "60".repeat(32)
const runtime = (owner: Hex, version: Hex, code = CODE) => `0x${W(owner)}${W(version)}${W(owner)}${code}` as Hex
const pin: RuntimePin = {
	length: 128,
	zeroedHash: keccak256(runtime(ZERO, ZERO)),
	immutables: {
		OWNER: [
			[0, 32],
			[64, 32],
		],
		VERSION: [[32, 32]],
	},
}
const owner = addressWord("0x00000000000000000000000000000000000000a1")
const version = uintWord(7n)
const expected = { OWNER: owner, VERSION: version }

describe("runtime pins", () => {
	it("hold a runtime whose every immutable is the expected word", () => {
		expect(runtimeProblem("TeeRegistry", runtime(owner, version), expected, pin)).toBeUndefined()
	})

	it("refuse a runtime whose immutable differs, in any of its ranges", () => {
		const other = addressWord("0x00000000000000000000000000000000000000b2")
		expect(runtimeProblem("TeeRegistry", runtime(other, version), expected, pin)).toMatch(/OWNER at byte 0 is/)
		const once = `0x${W(owner)}${W(version)}${W(other)}${CODE}` as Hex
		expect(runtimeProblem("TeeRegistry", once, expected, pin)).toMatch(/OWNER at byte 64 is/)
	})

	it("refuse an immutable with no expected value, and an expected value for no immutable", () => {
		expect(runtimeProblem("TeeRegistry", runtime(owner, version), { OWNER: owner }, pin)).toMatch(/VERSION has no expected value/)
		expect(runtimeProblem("TeeRegistry", runtime(owner, version), { ...expected, EXTRA: version }, pin)).toMatch(/no immutable EXTRA/)
	})

	it("refuse other code under the right immutables, and code of another length", () => {
		expect(runtimeProblem("TeeRegistry", runtime(owner, version, `61${CODE.slice(2)}`), expected, pin)).toMatch(/hashes to .* the pin/)
		expect(runtimeProblem("TeeRegistry", runtime(owner, version, `${CODE}60`), expected, pin)).toMatch(/129 bytes, the pin 128/)
	})

	// bridge-core's file is the one its CI job holds to forge's build; this copy may not drift from it.
	it("equal bridge-core's expected-code.json for every pinned contract, none of them a mock", () => {
		const url = new URL("../../bridge-core/src/client/expected-code.json", import.meta.url)
		const bridgeCore = JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as Record<string, RuntimePin & { localOnly?: true }>
		expect(Object.keys(RUNTIME_PINS).sort()).toEqual([...PINNED_RUNTIMES].sort())
		for (const name of PINNED_RUNTIMES) expect(RUNTIME_PINS[name], name).toEqual(bridgeCore[name])
		expect(PINNED_RUNTIMES.filter((n) => bridgeCore[n]?.localOnly)).toEqual([])
	})
})

it("hashes PCR0's raw bytes, and reads the committed measurement", () => {
	const pcr0 = committedPcr0()
	expect(pcr0).toMatch(/^0x[0-9a-f]{96}$/)
	expect(pcr0Hash(pcr0)).toBe(keccak256(pcr0))
	expect(pcr0Hash(pcr0)).not.toBe(keccak256(new TextEncoder().encode(pcr0.slice(2))))
	expect(() => pcr0Hash(pad("0x01", { size: 32 }))).toThrow(/not 48 bytes/)
})

describe("committedPcr0", () => {
	const measurement = (pcr0: string) => `${JSON.stringify({ PCR0: pcr0 }, null, "\t")}\n`
	const [A, B] = ["ab".repeat(48), "cd".repeat(48)]
	// No account or system config reaches these repositories: no hook, no signing.
	const git = (dir: string, ...args: string[]) => {
		const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
			encoding: "utf8",
			env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
		})
		if (r.status !== 0) throw new Error(r.stderr)
	}
	const write = (dir: string, pcr0: string) => {
		mkdirSync(join(dir, "enclave"), { recursive: true })
		writeFileSync(join(dir, "enclave/measurements.json"), measurement(pcr0))
	}
	const committed = (pcr0: string) => {
		const dir = scratchHome()
		git(dir, "init", "-q")
		write(dir, pcr0)
		git(dir, "add", "enclave/measurements.json")
		git(dir, "commit", "-q", "-m", "measure")
		return dir
	}

	it("reads the measurement committed at HEAD, and refuses one changed, staged or not", () => {
		const dir = committed(A)
		expect(committedPcr0(dir)).toBe(`0x${A}`)
		write(dir, B)
		expect(() => committedPcr0(dir)).toThrow(/is not the one committed at HEAD/)
		git(dir, "add", "enclave/measurements.json")
		expect(() => committedPcr0(dir)).toThrow(/is not the one committed at HEAD/)
		git(dir, "commit", "-q", "-m", "remeasure")
		expect(committedPcr0(dir)).toBe(`0x${B}`)
	})

	it("reads its own repository's HEAD whatever GIT_DIR names", () => {
		const [own, other] = [committed(A), committed(B)]
		vi.stubEnv("GIT_DIR", join(other, ".git"))
		onTestFinished(() => {
			vi.unstubAllEnvs()
		})
		expect(committedPcr0(own)).toBe(`0x${A}`)
	})

	it("refuses a copy nested inside another checkout that commits the same measurement", () => {
		const outer = committed(A)
		const copy = join(outer, "copy")
		write(copy, A)
		expect(() => committedPcr0(copy)).toThrow(/is inside the repository at .*, not its own/)
	})

	it("reads a repository through a linked path", () => {
		const dir = committed(A)
		const link = join(scratchHome(), "linked")
		symlinkSync(dir, link)
		expect(committedPcr0(link)).toBe(`0x${A}`)
	})

	it("refuses when git cannot read the file at HEAD", () => {
		const loose = scratchHome()
		write(loose, A)
		expect(() => committedPcr0(loose)).toThrow(/cannot read .*'s repository|is inside the repository at/)
		const untracked = scratchHome()
		git(untracked, "init", "-q")
		git(untracked, "commit", "-q", "--allow-empty", "-m", "empty")
		write(untracked, A)
		expect(() => committedPcr0(untracked)).toThrow(/cannot read enclave\/measurements.json at HEAD/)
	})

	it("reads a rehearsal fixture as it is", () => {
		const loose = scratchHome()
		write(loose, A)
		expect(fixturePcr0(join(loose, "enclave/measurements.json"))).toBe(`0x${A}`)
	})
})
