/**
 * The forge a keyed run spawns. `verify-inputs` and the keyed run resolve it the same way, pp-env's
 * `forgeBin` (`PP_FORGE`, else the tools cache). The keyed run hashes it before reading a key and later
 * spawns only a private copy of the bytes it hashed, so a binary that lands at the resolved path after the
 * check never receives a key.
 */
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { forgeBin } from "@pp/pp-env/tools"
import { CleanupStack } from "@pp/run-isolation/process"
import { GuardError } from "./errors"
import { FORGE } from "./pins"

export { forgeBin }

const PLATFORM = `${process.platform}-${process.arch}`

/**
 * The bytes read from `src`, once they hash to `want`.
 * @throws GuardError `forge` when no digest is committed for this platform, `src` cannot be read, or its
 *   bytes hash to anything else
 */
export function pinnedForge(src: string = forgeBin(), want: string | undefined = FORGE.sha256[PLATFORM]): Buffer {
	if (!want) throw new GuardError("forge", `no committed forge digest for ${PLATFORM}`)
	let bytes: Buffer
	try {
		bytes = readFileSync(src)
	} catch (e) {
		throw new GuardError("forge", `${src} cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})`)
	}
	const got = createHash("sha256").update(bytes).digest("hex")
	if (got !== want) throw new GuardError("forge", `${src} has sha256 ${got}, the committed ${FORGE.version} is ${want}`)
	return bytes
}

/**
 * Runs `body` with `bytes`, from {@link pinnedForge}, written to `forge` (created exclusively, mode 0500)
 * in a fresh 0700 directory under `parent`, on real disk, and removes that directory once `body` settles
 * or this process takes SIGINT or SIGTERM. A process killed outright leaves it.
 */
export async function withPinnedForge<T>(bytes: Buffer, parent: string, body: (forge: string) => Promise<T>): Promise<T> {
	mkdirSync(parent, { recursive: true, mode: 0o700 })
	const dir = mkdtempSync(join(parent, "forge-"))
	const cleanup = new CleanupStack()
	cleanup.push(async () => rmSync(dir, { recursive: true, force: true }))
	try {
		const copy = join(dir, "forge")
		writeFileSync(copy, bytes, { mode: 0o500, flag: "wx" })
		return await body(copy)
	} finally {
		await cleanup.run()
	}
}
