import { renameSync, rmSync, writeFileSync } from "node:fs"
import type { BotConfig } from "@pp/asp-bot"
import { LOCAL_CHAIN_ID } from "@pp/bridge-core"
import { type SignedAspLists, serializeSignedAspLists } from "@pp/bridge-core/asp-record"
import { LOCAL_ASP, LOCAL_ASP_KEY } from "@pp/bridge-core/sandbox"

/** The file, beside the manifest, that holds the latest record the stack's bot signed. */
export const ASP_RECORD_FILE = "asp-record.json"

/**
 * The bot's signing settings for the local ASP key on the node `info` describes.
 * @throws Error off chain 31337: the key is public, so a registry elsewhere would accept roots anyone signs
 */
export function localAspSigning(info: { l1ChainId: number; rollupVersion: number }): NonNullable<BotConfig["asp"]> {
	if (info.l1ChainId !== LOCAL_CHAIN_ID)
		throw new Error(`the local ASP key signs on chain ${LOCAL_CHAIN_ID} only, and the node reports ${info.l1ChainId}`)
	return { privateKey: LOCAL_ASP_KEY, windowSec: LOCAL_ASP.aspWindowSec, chainId: info.l1ChainId, rollupVersion: info.rollupVersion }
}

/**
 * Writes each record to `path`, mode 0600, through a sibling temp file and `rename`, so a reader sees a whole record or
 * the one before. Synchronous, so the file always holds the last record handed in.
 */
export function aspRecordWriter(path: string): (r: SignedAspLists) => void {
	const tmp = `${path}.tmp-${process.pid}`
	return (r) => {
		try {
			rmSync(tmp, { force: true })
			writeFileSync(tmp, serializeSignedAspLists(r), { flag: "wx", mode: 0o600 })
			renameSync(tmp, path)
		} catch (e) {
			rmSync(tmp, { force: true })
			throw e
		}
	}
}
