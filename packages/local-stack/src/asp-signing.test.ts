import { statSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { parseSignedAspLists, type SignedAspLists } from "@pp/bridge-core/asp-record"
import { LOCAL_ASP } from "@pp/bridge-core/sandbox"
import { privateKeyToAddress } from "viem/accounts"
import { afterAll, describe, expect, test } from "vitest"
import { ASP_RECORD_FILE, aspRecordWriter, localAspSigning } from "./asp-signing.ts"
import { RUNS_DIR } from "./run-dir.ts"

await mkdir(join(RUNS_DIR, ".."), { recursive: true })
const scratch = await mkdtemp(join(RUNS_DIR, "..", "local-stack-unit-asp-"))
afterAll(() => rm(scratch, { recursive: true, force: true }))

/** A record over `pool`, in the version-1 ranges; its roots and signature are placeholders, as the writer checks none. */
function record(pool: bigint[], sequence = 3n): SignedAspLists {
	const r = { sequence, poolRoot: 5n, birthRoot: 0n, l1Block: 9n, rootTime: 100n, root: 7n, priorRoot: 0n }
	return { signed: { record: r, signedAt: 124n, signature: `0x${"1b".repeat(65)}` }, lists: { pool, birth: [] } }
}

describe("the local ASP key", () => {
	test("signs for the stack's chain alone, as the address its registries pin", () => {
		const asp = localAspSigning({ l1ChainId: 31337, rollupVersion: 7 })
		expect(asp).toMatchObject({ chainId: 31337, rollupVersion: 7, windowSec: LOCAL_ASP.aspWindowSec })
		expect(privateKeyToAddress(asp.privateKey).toLowerCase()).toBe(LOCAL_ASP.aspSigner)
		for (const l1ChainId of [1, 11155111, 31338])
			expect(() => localAspSigning({ l1ChainId, rollupVersion: 7 }), String(l1ChainId)).toThrow(
				`the local ASP key signs on chain 31337 only, and the node reports ${l1ChainId}`,
			)
	})

	test("lands each record whole at mode 0600, the latest kept and no temp file left; a failed rename leaves none", async () => {
		const path = join(scratch, ASP_RECORD_FILE)
		const write = aspRecordWriter(path)
		const read = async () => parseSignedAspLists(JSON.parse(await readFile(path, "utf8")))
		// The first record of a fresh stack is signed before the registry's first post, at its sequence 0.
		write(record([1n], 0n))
		expect(await read()).toEqual(record([1n], 0n))
		write(record([1n, 2n]))
		expect(statSync(path).mode & 0o777).toBe(0o600)
		expect(await read()).toEqual(record([1n, 2n]))
		expect(await readdir(scratch)).toEqual([ASP_RECORD_FILE])
		// A directory in the record's place: the temp file is written, then the rename over it fails.
		const occupied = join(scratch, "occupied")
		await mkdir(occupied)
		expect(() => aspRecordWriter(occupied)(record([1n]))).toThrow("EISDIR")
		expect((await readdir(scratch)).sort()).toEqual([ASP_RECORD_FILE, "occupied"])
	})
})
