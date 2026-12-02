/**
 * The Foundry binaries every run executes, checked against `toolchain.json` before they run. Each is
 * hashed once per process and run from a private copy of the bytes that hashed to the pin, so a binary
 * that lands at the resolved path after the check never runs. Aztec's bundled anvil is another binary,
 * pinned by the Aztec version, and is not checked here.
 */
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

type Platform = { archive: string; archiveSha256: string; forge: string; anvil: string }

/** The pinned release: per platform, its archive's digest and each binary's, as unpacked from that archive. */
export const FOUNDRY = JSON.parse(readFileSync(new URL("../../toolchain.json", import.meta.url), "utf8")) as {
	version: string
	release: string
	platforms: Record<string, Platform>
}

export type FoundryTool = "forge" | "anvil"

export const PLATFORM = `${process.platform}-${process.arch}`

/** Where the pinned release is unpacked by hand; nothing in the repository writes it. */
export const TOOLS_DIR = join(homedir(), `.cache/pp/tools/foundry-${FOUNDRY.version}`)

/**
 * The forge a run resolves, as an absolute path: `PP_FORGE`, else the tools cache. A bare `PP_FORGE=forge`
 * would be read from the working directory but run from `PATH`; an empty `PP_FORGE` counts as unset.
 */
export function forgeBin(): string {
	return process.env.PP_FORGE ? resolve(process.env.PP_FORGE) : join(TOOLS_DIR, "forge")
}

/** This platform's pinned digest of `tool`, if the release is pinned here. */
export const foundryDigest = (tool: FoundryTool): string | undefined => FOUNDRY.platforms[PLATFORM]?.[tool]

/** The documented manual step, ending every refusal. */
function howToInstall(): string {
	const p = FOUNDRY.platforms[PLATFORM]
	const archive = p ? `${p.archive} (sha256 ${p.archiveSha256})` : `the ${PLATFORM} archive`
	return `unpack ${archive} from ${FOUNDRY.release} into ${TOOLS_DIR}/, or set PP_FORGE to its forge`
}

/**
 * The bytes read from `src`, once they hash to `want`.
 * @throws Error naming `src` when no digest is pinned for this platform, `src` cannot be read, or its bytes
 *   hash to anything else, each with the manual step that installs the pinned release
 */
export function pinnedToolBytes(tool: FoundryTool, src: string, want: string | undefined = foundryDigest(tool)): Buffer {
	if (!want)
		throw new Error(
			`no committed ${tool} digest for ${PLATFORM}; Foundry ${FOUNDRY.version} is pinned for ${Object.keys(FOUNDRY.platforms).join(", ")}`,
		)
	let bytes: Buffer
	try {
		bytes = readFileSync(src)
	} catch (e) {
		throw new Error(`${src} cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"}); ${howToInstall()}`)
	}
	const got = createHash("sha256").update(bytes).digest("hex")
	if (got !== want) throw new Error(`${src} has sha256 ${got}, the committed ${tool} ${FOUNDRY.version} is ${want}; ${howToInstall()}`)
	return bytes
}

/** Writes `bytes` to `name` in a fresh 0700 directory under `parent` (created 0700), exclusively and mode 0500. */
export function writePrivateCopy(bytes: Buffer, parent: string, prefix: string, name: string): string {
	mkdirSync(parent, { recursive: true, mode: 0o700 })
	const dir = mkdtempSync(join(parent, prefix))
	const path = join(dir, name)
	writeFileSync(path, bytes, { mode: 0o500, flag: "wx" })
	return path
}

/** Copies live on real disk, never tmpfs: a killed holder would pin one in memory. */
const CHECKED_DIR = join(homedir(), ".cache/pp/pp-env/checked")
const made: string[] = []
let exitHooked = false
const checked = new Map<string, string>()

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0)
		return true
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM"
	}
}

/**
 * Removes the copies of processes that are gone: one killed outright cannot remove its own. A pid past
 * Linux's 2^22 ceiling is not one of ours, and an entry that cannot be removed is left for a later reap.
 */
function reapDead(): void {
	let entries: string[]
	try {
		entries = readdirSync(CHECKED_DIR)
	} catch {
		return
	}
	for (const entry of entries) {
		const pid = Number(/^([1-9]\d{0,6})-/.exec(entry)?.[1])
		if (!pid || pid === process.pid || alive(pid)) continue
		try {
			rmSync(join(CHECKED_DIR, entry), { recursive: true, force: true })
		} catch {}
	}
}

/** Removes every copy this process made; runs at exit, and from a `bun test` preload, whose runner runs no exit listener. */
export function removeCheckedCopies(): void {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
	checked.clear()
}

function copyOf(tool: FoundryTool, bytes: Buffer): string {
	reapDead()
	const path = writePrivateCopy(bytes, CHECKED_DIR, `${process.pid}-`, tool)
	if (!exitHooked) process.once("exit", removeCheckedCopies)
	exitHooked = true
	made.push(dirname(path))
	return path
}

/**
 * A private copy of `tool`'s pinned bytes, taken from the first of `candidates` that holds them; memoised
 * per process, tool, digest and resolved candidates. The copy exists when this returns, and is removed when
 * this process exits; one killed outright leaves it, and the next process to check a tool removes it. A
 * refusal is not memoised.
 * @throws Error from {@link pinnedToolBytes}: for one candidate its own refusal, for several each one's
 */
export function checkedTool(
	tool: FoundryTool,
	candidates: readonly string[],
	want: string | undefined = foundryDigest(tool),
): Promise<string> {
	const paths = candidates.map((c) => resolve(c))
	const key = [tool, want, ...paths].join("\0")
	try {
		let copy = checked.get(key)
		if (copy === undefined) {
			copy = copyOf(tool, firstPinned(tool, paths, want))
			checked.set(key, copy)
		}
		return Promise.resolve(copy)
	} catch (e) {
		return Promise.reject(e)
	}
}

function firstPinned(tool: FoundryTool, candidates: readonly string[], want: string | undefined): Buffer {
	if (candidates.length === 0) throw new Error(`no ${tool} to check; ${howToInstall()}`)
	const refusals: string[] = []
	for (const src of candidates) {
		try {
			return pinnedToolBytes(tool, src, want)
		} catch (e) {
			refusals.push((e as Error).message)
		}
	}
	if (refusals.length === 1) throw new Error(refusals[0])
	throw new Error(`no ${tool} ${FOUNDRY.version} among ${candidates.length} candidates: ${refusals.join(" | ")}`)
}

/** The forge every pp-env run executes: {@link forgeBin}'s, checked and copied. */
export const checkedForge = (): Promise<string> => checkedTool("forge", [forgeBin()])
