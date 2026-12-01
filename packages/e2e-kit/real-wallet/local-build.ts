/**
 * An unpacked wallet build to run in place of the pinned release, for trying an unreleased wallet on a
 * local run. The build is neither hashed nor attested, so a run with CI set refuses it.
 */
import { existsSync } from "node:fs"
import { join } from "node:path"

export const LOCAL_WALLET_ENV = "PP_REAL_WALLET_EXTENSION_DIR"

/**
 * The directory `PP_REAL_WALLET_EXTENSION_DIR` names, or `undefined` for the pinned release.
 * @throws Error naming the variable when CI is set, or when the directory has no `manifest.json`
 */
export function localWalletBuild(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const dir = env[LOCAL_WALLET_ENV]
	if (!dir) return undefined
	if (env.CI !== undefined) throw new Error(`${LOCAL_WALLET_ENV} names an unattested wallet build, which a run with CI set refuses`)
	if (!existsSync(join(dir, "manifest.json"))) throw new Error(`${LOCAL_WALLET_ENV} names no unpacked extension: no manifest.json`)
	return dir
}
