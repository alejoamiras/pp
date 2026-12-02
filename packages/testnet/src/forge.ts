/**
 * The forge check `deploy-pool` makes before it reads any key: pp-env's pinned bytes at `forgeBin`
 * (`PP_FORGE`, else the tools cache), copied privately under the run root for the keyed run. pp-env's
 * `deployPoolOn` checks that copy against the pin again and runs only a private copy of its own, the
 * keyed script included. Every other forge run takes pp-env's `checkedForge` copy.
 */
import { rmSync } from "node:fs"
import { dirname } from "node:path"
import { foundryDigest, forgeBin, pinnedToolBytes, writePrivateCopy } from "@pp/pp-env/toolchain"
import { CleanupStack } from "@pp/run-isolation/process"
import { GuardError } from "./errors"

export { forgeBin }

/**
 * The bytes read from `src`, once they hash to pp-env's pinned forge.
 * @throws GuardError `forge` when no digest is committed for this platform, `src` cannot be read, or its
 *   bytes hash to anything else, naming the manual step that installs the pinned release
 */
export function pinnedForge(src: string = forgeBin(), want: string | undefined = foundryDigest("forge")): Buffer {
	try {
		return pinnedToolBytes("forge", src, want)
	} catch (e) {
		throw new GuardError("forge", (e as Error).message)
	}
}

/**
 * Runs `body` with `bytes`, from {@link pinnedForge}, written to `forge` (created exclusively, mode 0500)
 * in a fresh 0700 directory under `parent`, on real disk, and removes that directory once `body` settles
 * or this process takes SIGINT or SIGTERM. A process killed outright leaves it.
 */
export async function withPinnedForge<T>(bytes: Buffer, parent: string, body: (forge: string) => Promise<T>): Promise<T> {
	const copy = writePrivateCopy(bytes, parent, "forge-", "forge")
	const cleanup = new CleanupStack()
	cleanup.push(async () => rmSync(dirname(copy), { recursive: true, force: true }))
	try {
		return await body(copy)
	} finally {
		await cleanup.run()
	}
}
