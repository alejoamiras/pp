/**
 * The one place a local run finds the Aztec toolchain: `AZTEC_HOME` when set, else the pinned version
 * under `~/.aztec/versions`. Never `~/.aztec/current`, which other tools repoint.
 */
import { accessSync, constants, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

/** bridge-core's manifest holds the pin; `scripts/ci-cd/aztec-line.test.ts` holds every other Aztec declaration to it. */
const PIN_MANIFEST = new URL("../../bridge-core/package.json", import.meta.url)

/** The pin becomes a path segment, so only an exact version passes: no range, separator or `..`. */
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/

/**
 * The Aztec line this repository pins: bridge-core's `@aztec-labs/aztec.js` version.
 * @throws Error when that manifest pins no exact version
 */
export function aztecPin(): string {
	const pkg = JSON.parse(readFileSync(PIN_MANIFEST, "utf8")) as { dependencies?: Record<string, unknown> }
	const pin = pkg.dependencies?.["@aztec-labs/aztec.js"]
	if (typeof pin !== "string" || !EXACT.test(pin))
		throw new Error(`packages/bridge-core/package.json pins no exact @aztec-labs/aztec.js (${JSON.stringify(pin)})`)
	return pin
}

export interface ToolchainOptions {
	/** Read for `AZTEC_HOME`; `process.env` by default. */
	env?: Readonly<Record<string, string | undefined>>
	/** `os.homedir()` by default. */
	home?: string
}

/**
 * The toolchain root: `AZTEC_HOME` when set and non-empty (as the shell's `${AZTEC_HOME:-…}` reads it),
 * else `<home>/.aztec/versions/<aztecPin()>`. Resolves only; {@link requireToolchain} checks.
 * @throws Error when `AZTEC_HOME` is relative, since children inherit it and resolve it from their own
 *   directory, or holds a `.` or `..` segment, since `join` collapses `link/..` where the kernel follows
 *   the link (and Bun's realpath collapses it too), so the tool checked would not be the tool run
 */
export function toolchainRoot({ env = process.env, home = homedir() }: ToolchainOptions = {}): string {
	const set = env.AZTEC_HOME
	if (set && (!isAbsolute(set) || set.split("/").some((s) => s === "." || s === "..")))
		throw new Error(`AZTEC_HOME must be an absolute path without . or .. segments, not ${JSON.stringify(set)}`)
	return set || join(home, ".aztec", "versions", aztecPin())
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory()
	} catch {
		return false
	}
}

function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK)
		return statSync(path).isFile()
	} catch {
		return false
	}
}

/** Each of `tools`, paths relative to `root`, that is not an executable file there. */
export function missingTools(root: string, tools: readonly string[]): string[] {
	return tools.filter((tool) => !isExecutableFile(join(root, tool)))
}

function refusal(root: string, missing: string[], env: Readonly<Record<string, string | undefined>>): string {
	const pin = aztecPin()
	const what = isDirectory(root) ? `the Aztec toolchain at ${root} lacks ${missing.join(", ")}` : `no Aztec toolchain at ${root}`
	const why = env.AZTEC_HOME ? `AZTEC_HOME is ${env.AZTEC_HOME}` : `AZTEC_HOME is unset, so this is the default for the pinned ${pin}`
	// An aztec-up install home holds the toolchain one level down, a likely value to have set by mistake.
	const nested = join(root, "versions", pin)
	const next = isDirectory(nested)
		? `point AZTEC_HOME at ${nested}, the toolchain inside it`
		: `set AZTEC_HOME to a ${pin} toolchain root`
	return `${what} (${why}); ${next}`
}

/**
 * {@link toolchainRoot}, once each of `tools` (paths relative to it) is an executable file there.
 * @throws Error naming the root tried, what is missing and the `AZTEC_HOME` it came from or its absence
 */
export function requireToolchain(tools: readonly string[], options: ToolchainOptions = {}): string {
	if (tools.length === 0) throw new TypeError("requireToolchain needs at least one tool to check")
	const root = toolchainRoot(options)
	const missing = missingTools(root, tools)
	if (missing.length > 0) throw new Error(refusal(root, missing, options.env ?? process.env))
	return root
}
