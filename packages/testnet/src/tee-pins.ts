/**
 * What `tee-register` and `cosign-settle` hold the contracts they send to and read from: each one's runtime code at
 * the pinned build, with every immutable compared in place against the value the run expects; the image's PCR0 as
 * the committed `enclave/measurements.json` records it; and the PCR0 hash encoding `TeeRegistry` pins.
 */
import { spawnSync } from "node:child_process"
import { readFileSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { type Address, type Hex, isHex, keccak256, pad, size, slice, toHex } from "viem"

export const PINNED_RUNTIMES = ["TeeRegistry", "CertManager", "NitroValidator", "ProcessorPortalImpl"] as const
export type PinnedRuntime = (typeof PINNED_RUNTIMES)[number]

/** Where one reference to an immutable sits in the runtime code: its first byte and its length, always 32. */
export type CodeRange = readonly [start: number, length: number]

/**
 * A contract's runtime code at the pinned build, in the shape of bridge-core's `expected-code.json`: the code's length,
 * its keccak256 with every immutable zeroed, and each immutable's ranges. `runtime-pins.json` is a copy of that file's
 * entries for these contracts, which a unit test holds equal: the file itself also lists the local stack's mocks, which
 * nothing this package reaches may name.
 */
export type RuntimePin = { length: number; zeroedHash: Hex; immutables: Record<string, CodeRange[]> }

export const RUNTIME_PINS = JSON.parse(readFileSync(fileURLToPath(new URL("../runtime-pins.json", import.meta.url)), "utf8")) as Record<
	PinnedRuntime,
	RuntimePin
>

function zeroed(code: Hex, ranges: readonly CodeRange[]): Hex {
	const bytes = Buffer.from(code.slice(2), "hex")
	for (const [start, length] of ranges) bytes.fill(0, start, start + length)
	return toHex(bytes)
}

/** An address or a uint as the 32-byte word solc stores for an immutable. */
export const addressWord = (a: Address): Hex => pad(a.toLowerCase() as Hex, { size: 32 })
export const uintWord = (n: bigint): Hex => pad(toHex(n), { size: 32 })

/** Every immutable the pin names has an expected word, and the code holds it in each of its ranges. */
function immutablesProblem(name: PinnedRuntime, code: Hex, expected: Record<string, Hex>, pin: RuntimePin): string | undefined {
	const unchecked = Object.keys(pin.immutables).filter((k) => !(k in expected))
	if (unchecked.length) return `${name}'s immutable ${unchecked.join(", ")} has no expected value; nothing is masked unchecked`
	const unknown = Object.keys(expected).filter((k) => !(k in pin.immutables))
	if (unknown.length) return `${name} has no immutable ${unknown.join(", ")}`
	for (const [imm, ranges] of Object.entries(pin.immutables)) {
		const want = expected[imm] as Hex
		if (!isHex(want) || size(want) !== 32) return `${name}'s expected ${imm} is not a 32-byte word`
		const at = ranges.find(([start, length]) => slice(code, start, start + length).toLowerCase() !== want.toLowerCase())
		if (at !== undefined) return `${name}'s ${imm} at byte ${at[0]} is ${slice(code, at[0], at[0] + at[1])}, not ${want}`
	}
	return undefined
}

/**
 * What is wrong with `code` as `name`'s runtime holding `expected`, one 32-byte word per immutable; `undefined` when
 * nothing is. Every immutable the pin names must have an expected word and match it in each of its ranges, and the
 * code with those ranges zeroed must hash to the pin: an immutable with no check is a refusal, never a mask.
 */
export function runtimeProblem(
	name: PinnedRuntime,
	code: Hex,
	expected: Record<string, Hex>,
	pin: RuntimePin = RUNTIME_PINS[name],
): string | undefined {
	if (!isHex(code) || size(code) !== pin.length)
		return `${name}'s code is ${isHex(code) ? size(code) : "not"} bytes, the pin ${pin.length}`
	const wrong = immutablesProblem(name, code, expected, pin)
	if (wrong) return wrong
	const hash = keccak256(zeroed(code, Object.values(pin.immutables).flat()))
	return hash === pin.zeroedHash ? undefined : `${name}'s code hashes to ${hash} with its immutables zeroed, the pin ${pin.zeroedHash}`
}

/** `TeeRegistry.PCR0_HASH`: keccak256 of PCR0's 48 raw bytes, never of its hex text. */
export function pcr0Hash(pcr0: Hex): Hex {
	if (!isHex(pcr0) || size(pcr0) !== 48) throw new Error(`PCR0 ${pcr0} is not 48 bytes`)
	return keccak256(pcr0)
}

const MEASUREMENTS = "enclave/measurements.json"
const REPOSITORY = dirname(dirname(fileURLToPath(new URL("../../../enclave/measurements.json", import.meta.url))))

function pcr0Of(bytes: Buffer, path: string): Hex {
	const pcr0 = (JSON.parse(bytes.toString("utf8")) as { PCR0?: unknown }).PCR0
	if (typeof pcr0 !== "string" || !/^[0-9a-f]{96}$/.test(pcr0)) throw new Error(`${path} has no PCR0 of 96 lower-case hex digits`)
	return `0x${pcr0}`
}

/** `git <args>` in `repository`, with no GIT_* variable to name another repository, object store or replacement. */
function gitIn(repository: string, what: string, args: readonly string[]): Buffer {
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")))
	const run = spawnSync("git", ["--no-replace-objects", "-C", repository, ...args], { env, maxBuffer: 1 << 20 })
	if (run.error || run.status !== 0) throw new Error(`cannot read ${what}: ${run.error?.message ?? run.stderr.toString().trim()}`)
	return run.stdout
}

/**
 * The image's PCR0 as `HEAD:enclave/measurements.json` records it, 0x-prefixed: the measured image of every keyed
 * command. `repository` must be the top level of its own repository, never a directory inside another one. The working
 * file is read once, its bytes must equal HEAD's, and those same bytes are parsed.
 * @throws Error when `repository` is not a repository's top level, git cannot read the file at HEAD, or the working
 *   file differs from it, staged or not
 */
export function committedPcr0(repository = REPOSITORY): Hex {
	const top = gitIn(repository, `${repository}'s repository`, ["rev-parse", "--show-toplevel"]).toString().trim()
	if (realpathSync(top) !== realpathSync(repository)) throw new Error(`${repository} is inside the repository at ${top}, not its own`)
	const path = join(repository, MEASUREMENTS)
	const bytes = readFileSync(path)
	const head = gitIn(repository, `${MEASUREMENTS} at HEAD`, ["cat-file", "blob", `HEAD:${MEASUREMENTS}`])
	if (!bytes.equals(head)) throw new Error(`${path} is not the one committed at HEAD: commit the measurement first`)
	return pcr0Of(bytes, path)
}

/** A rehearsal fixture's PCR0, read from `path` as it is: never the measured image of a keyed command. */
export const fixturePcr0 = (path: string): Hex => pcr0Of(readFileSync(path), path)

/**
 * PCR0s no registry outside the local chain may pin: `@pp/tee-signer`'s `LOCAL_PCR0`, which names no image; the
 * TEST-ONLY image `contracts/bridge/evm/test/fixtures` was recorded from, which co-signs without checking; and a
 * debug-mode enclave's, all zeros. `guards.test.ts` checks this list against those sources.
 */
export const TEST_ONLY_PCR0S: readonly Hex[] = [
	"0x6c46ecfc3b40e750e6c4516eb40b17ef00cb78685849f0e3432a3b7c5bcb8081d1e00e3aec74472dced21dd1a44efba2",
	"0x629075aa5c28da0f347ca9c8eb28efec0ed5a6bcdfe624757efcf6bba48ada6bde91d5e95bdd58295a41999b1fa68bc4",
	`0x${"00".repeat(48)}`,
]

/** {@link pcr0Hash} of each TEST-ONLY PCR0, as a registry or a bridge pin records it. */
export const TEST_ONLY_PCR0_HASHES: readonly Hex[] = TEST_ONLY_PCR0S.map(pcr0Hash)
