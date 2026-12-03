import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { Address, Hex, PublicClient } from "viem"
import { describe, expect, it } from "vitest"
import { GuardError } from "./guards"
import { scratchHome } from "./test-support"
import {
	archiveJournal,
	feeContracts,
	journalPath,
	mintCount,
	readJournal,
	recipientOf,
	type TopUpJournal,
	withJournalLock,
	writeJournal,
} from "./sponsor"

const guardOf = async (f: () => unknown) => {
	try {
		await f()
		return "passed"
	} catch (e) {
		return e instanceof GuardError ? e.guard : `error: ${(e as Error).message}`
	}
}
const A = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`
const W = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`

describe("mintCount", () => {
	it("defaults to 20, takes whole counts to 100, past it only with --many, and never past 1000", async () => {
		expect([mintCount(undefined, false), mintCount("100", false), mintCount("101", true), mintCount("1000", true)]).toEqual([
			20, 100, 101, 1000,
		])
		for (const [v, many] of [
			["101", false],
			["1001", true],
			["0", false],
			["2.5", false],
			["1e3", true],
			["-3", false],
		] as const)
			expect(await guardOf(() => mintCount(v, many)), v).toBe("argv")
	})
})

describe("recipientOf", () => {
	const FPC = W(0x2d)
	it("resolves sponsor to the file's FPC only when it is the canonical one, and takes a 32-byte address otherwise", async () => {
		expect(await recipientOf("sponsor", FPC, async () => FPC)).toBe(FPC)
		expect(await guardOf(() => recipientOf("sponsor", FPC, async () => W(7)))).toBe("contracts")
		expect(await recipientOf(W(0xab).toUpperCase().replace("0X", "0x"), FPC, async () => FPC)).toBe(W(0xab))
		// W(3) has no point on the curve.
		for (const bad of [undefined, A(5), `${W(1)}00`, "sponsors", W(0), `0x${Fr.MODULUS.toString(16).padStart(64, "0")}`, W(3)])
			expect(await guardOf(() => recipientOf(bad, FPC, async () => FPC)), bad).toBe("argv")
		const top = `0x${(Fr.MODULUS - 1n).toString(16).padStart(64, "0")}`
		expect(await recipientOf(top, FPC, async () => FPC)).toBe(top)
	})
})

describe("the journal", () => {
	const j: TopUpJournal = {
		chainId: 11155111,
		portal: A(1),
		deployer: A(2),
		to: W(1),
		mints: 3,
		amount: "3000",
		secret: W(2),
		secretHash: W(3),
		depositNonce: 4,
		fromBlock: "5",
	}

	it("is written whole at mode 600 with no file left beside it, read back as written, and archived aside", () => {
		const dir = scratchHome()
		const path = join(dir, "journal.json")
		expect(readJournal(path)).toBeUndefined()
		writeJournal(path, j)
		writeJournal(path, { ...j, depositNonce: 5 })
		expect([readJournal(path), statSync(path).mode & 0o777, readdirSync(dir)]).toEqual([
			{ ...j, depositNonce: 5 },
			0o600,
			["journal.json"],
		])
		expect(archiveJournal(path, "claimed-1")).toBe(join(dir, "journal-claimed-1.json"))
		expect([readJournal(path), readdirSync(dir)]).toEqual([undefined, ["journal-claimed-1.json"]])
		mkdirSync(join(path, "busy"), { recursive: true })
		expect(() => writeJournal(path, j)).toThrow()
		expect(readdirSync(dir).sort()).toEqual(["journal-claimed-1.json", "journal.json"])
	})

	it("is refused when its secret or secret hash is not lower-case 0x-prefixed 32-byte hex, naming neither", () => {
		const path = join(scratchHome(), "journal.json")
		const edits = [
			{ secret: undefined },
			{ secret: 7 },
			{ secret: `${j.secret.slice(0, 40)}(${j.secret.slice(41)}` },
			{ secretHash: `0X${j.secretHash.slice(2)}` },
			{ secretHash: j.secretHash.slice(0, 64) },
		]
		for (const file of [...edits.map((edit) => JSON.stringify({ ...j, ...edit })), "null"]) {
			writeFileSync(path, file)
			let caught: unknown
			try {
				readJournal(path)
			} catch (e) {
				caught = e
			}
			const why = file.slice(0, 120)
			expect(caught instanceof GuardError && caught.guard, why).toBe("journal")
			for (const v of [j.secret, j.secretHash]) expect((caught as Error).message, why).not.toContain(v.slice(2, 40))
		}
	})

	it("lives at one path per chain, portal and deployer, in a directory of mode 700", () => {
		const root = scratchHome()
		const path = journalPath(root, "fund-sponsor", j)
		expect(journalPath(root, "fund-sponsor", { ...j, portal: j.portal.toUpperCase() as Address })).toBe(path)
		expect(
			new Set(
				[j, { ...j, chainId: 1 }, { ...j, portal: A(9) }, { ...j, deployer: A(9) }].map((b) =>
					journalPath(root, "fund-sponsor", b),
				),
			).size,
		).toBe(4)
		expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700)
	})

	it("is held by one run at a time, and free again once that run ends, even by a throw", async () => {
		const path = join(scratchHome(), "journal.json")
		let release = () => {}
		const first = withJournalLock(path, () => new Promise<string>((r) => (release = () => r("first"))))
		await new Promise((r) => setTimeout(r, 50))
		expect(await guardOf(() => withJournalLock(path, async () => "second"))).toBe("journal")
		release()
		expect(await first).toBe("first")
		expect(await guardOf(() => withJournalLock(path, async () => Promise.reject(new Error("boom"))))).toBe("error: boom")
		expect(await withJournalLock(path, async () => "third")).toBe("third")
		// A run killed while it held the lock leaves its file behind; the next takes it rather than refusing.
		writeFileSync(`${path}.lock`, `k1:${encodeURIComponent(hostname())}:2147483646:00`)
		expect(await withJournalLock(path, async () => "after a crash")).toBe("after a crash")
	})
})

describe("feeContracts", () => {
	const [ROLLUP, INBOX, PORTAL, FEE, HANDLER] = [A(1), A(2), A(3), A(4), A(5)]
	const FEE_JUICE = W(5)
	/** Each answer keyed by the contract asked, the function and its arguments, so a read of the wrong one answers nothing. */
	type Chain = Record<string, unknown>
	const ok: Chain = {
		[`${ROLLUP}.getFeeAssetPortal()`]: PORTAL,
		[`${ROLLUP}.getFeeAsset()`]: FEE,
		[`${PORTAL}.UNDERLYING()`]: FEE,
		[`${PORTAL}.INBOX()`]: INBOX,
		[`${PORTAL}.L2_TOKEN_ADDRESS()`]: FEE_JUICE,
		[`${PORTAL}.ROLLUP()`]: ROLLUP,
		[`${PORTAL}.VERSION()`]: 7n,
		[`${HANDLER}.FEE_ASSET()`]: FEE,
		[`${FEE}.minters(${HANDLER})`]: true,
		[`${HANDLER}.mintAmount()`]: 1000n,
	}
	const client = (c: Chain) =>
		({
			readContract: async ({ address, functionName, args = [] }: { address: Address; functionName: string; args?: unknown[] }) => {
				const k = `${address}.${functionName}(${args.join(",")})`
				if (!(k in c)) throw new Error(`no answer for ${k}`)
				return c[k]
			},
		}) as unknown as PublicClient
	const node = { feeJuicePortal: PORTAL, feeJuice: FEE, feeAssetHandler: HANDLER }
	const file = { rollup: ROLLUP, inbox: INBOX, rollupVersion: 7 }

	it("reads every contract from a getter and the handler from the node, or from argv where there is no node", async () => {
		const want = { portal: PORTAL, fee: FEE, handler: HANDLER, inbox: INBOX, mintAmount: 1000n }
		expect(await feeContracts(client(ok), file, FEE_JUICE, node)).toEqual(want)
		expect(await feeContracts(client(ok), file, FEE_JUICE, undefined, HANDLER)).toEqual(want)
	})

	it("refuses any source that disagrees, and a handler from nowhere", async () => {
		const cases: [string, Chain, Partial<typeof node> | undefined, Address | undefined][] = [
			["rollup's asset", { ...ok, [`${ROLLUP}.getFeeAsset()`]: A(9) }, node, undefined],
			["inbox", { ...ok, [`${PORTAL}.INBOX()`]: A(9) }, node, undefined],
			["portal's rollup", { ...ok, [`${PORTAL}.ROLLUP()`]: A(9) }, node, undefined],
			["portal's version", { ...ok, [`${PORTAL}.VERSION()`]: 8n }, node, undefined],
			["L2 token", { ...ok, [`${PORTAL}.L2_TOKEN_ADDRESS()`]: W(9) }, node, undefined],
			["node's portal", ok, { ...node, feeJuicePortal: A(9) }, undefined],
			["node's asset", ok, { ...node, feeJuice: A(9) }, undefined],
			["argv's handler beside the node's", ok, node, A(9)],
			["handler's asset", { ...ok, [`${HANDLER}.FEE_ASSET()`]: A(9) }, node, undefined],
			["not a minter", { ...ok, [`${FEE}.minters(${HANDLER})`]: false }, node, undefined],
			["mints nothing", { ...ok, [`${HANDLER}.mintAmount()`]: 0n }, node, undefined],
			["no handler", ok, { feeJuicePortal: PORTAL, feeJuice: FEE }, undefined],
		]
		for (const [name, chain, n, arg] of cases)
			expect(await guardOf(() => feeContracts(client(chain), file, FEE_JUICE, n as typeof node | undefined, arg)), name).toBe(
				"contracts",
			)
	})
})
