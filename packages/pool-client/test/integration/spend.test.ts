import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type Address, type Hex, hexToBigInt, parseSignature, serializeCompactSignature, signatureToCompactSignature, toHex } from "viem"
import { afterAll, beforeAll, describe, expect, inject, it, onTestFinished, vi } from "vitest"
import { deriveKeys } from "../../src/keys.ts"
import {
	type ChangeOpening,
	openPoolClient,
	type PoolClient,
	type PoolConfig,
	type PreparedSpend,
	type SpendRequest,
	spendRevertCode,
} from "../../src/index.ts"
import { TransactOrchestrator } from "../../src/sdk.ts"
import { poolConfig, type UpEnv } from "../support/env.ts"
import { circuitsDir, scratchDir } from "../support/paths.ts"
import { type Seeder, seeder } from "@pp/pool-client/testing"

const env = JSON.parse(inject("poolEnv")) as UpEnv
const pool = poolConfig(env)
/** Not the note's owner: the proof binds the processor, not the sender. */
const SUBMITTER = 11
const DATA: Hex = "0xc0ffee"

const open = (address: Address, signature: Hex, over: Partial<PoolConfig> = {}, circuits = circuitsDir()): Promise<PoolClient> =>
	openPoolClient({ pool: { ...pool, ...over }, l1Address: address, signature, artifacts: { kind: "dir", path: circuits } })

type Prepared = Awaited<ReturnType<TransactOrchestrator["prepareTransact"]>>

const withSignal = (s: PreparedSpend, row: number, v: bigint): PreparedSpend => ({
	...s,
	proof: { ...s.proof, pubSignals: s.proof.pubSignals.map((r, i) => (i === row ? [v] : r)) },
})
const flipNoteByte = (s: PreparedSpend): PreparedSpend => {
	const d = s.noteData[0]!.data
	const i = d.length - 2
	return {
		...s,
		noteData: [
			{ ...s.noteData[0]!, data: `${d.slice(0, i)}${(Number.parseInt(d.slice(i), 16) ^ 1).toString(16).padStart(2, "0")}` as Hex },
		],
	}
}

/** The inclusive block range of a JSON-RPC body that asks the vault for logs. */
function vaultLogRange(body: unknown): [bigint, bigint] | undefined {
	if (typeof body !== "string") return undefined
	const { method, params } = JSON.parse(body) as { method?: string; params?: [{ address?: string; fromBlock: Hex; toBlock: Hex }] }
	const [filter] = params ?? []
	if (method !== "eth_getLogs" || filter?.address?.toLowerCase() !== pool.poolVault.toLowerCase()) return undefined
	return [hexToBigInt(filter.fromBlock), hexToBigInt(filter.toBlock)]
}

type User = Awaited<ReturnType<Seeder["user"]>>

describe("pool-client against pp-env up", () => {
	const t0 = performance.now()
	const consoleCalls: unknown[][] = []
	const aspRequests: string[] = []
	/** Each `eth_getLogs` range asked of the vault, inclusive. */
	const vaultLogRanges: [bigint, bigint][] = []
	let seed: Seeder
	let stubA: Address
	let stubB: Address
	let u13: User
	let u12: User
	let note13: { label: bigint; commitment: bigint }
	let note12: { label: bigint; commitment: bigint }
	let client13: PoolClient
	let first: PreparedSpend
	let late: { label: bigint; commitment: bigint }
	let reloaded: PoolClient
	let rest: ChangeOpening

	async function refused(stub: Address, spend: PreparedSpend, errorName: string): Promise<Hex | undefined> {
		const sim = await seed.simulate(stub, spend, SUBMITTER)
		expect(sim).toMatchObject({ ok: false, errorName })
		return sim.ok ? undefined : sim.raw
	}

	beforeAll(async () => {
		for (const m of ["log", "info", "warn", "error", "debug"] as const)
			vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void consoleCalls.push(args))
		const realFetch = globalThis.fetch
		vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.startsWith(env.aspUrl) && !url.includes("/admin/")) aspRequests.push(new URL(url).pathname)
			const range = new URL(url, "http://_").href === new URL(pool.l1Rpc).href ? vaultLogRange(init?.body) : undefined
			if (range) vaultLogRanges.push(range)
			return realFetch(input, init)
		})
		seed = seeder(env)
		u13 = await seed.user(13)
		u12 = await seed.user(12)
		for (const u of [u13, u12]) await seed.mint(u.address, 1_000n)
		stubA = await seed.deployStub()
		stubB = await seed.deployStub()
	})

	afterAll(() => {
		vi.restoreAllMocks()
		console.log(`[pool-client] integration suite on ${"Bun" in globalThis ? "bun" : "node"}: ${Math.round(performance.now() - t0)} ms`)
	})

	it("1. lists a seeded, approved note from both signature encodings", async () => {
		await u13.register()
		await u12.register()
		note13 = await u13.deposit(100n)
		note12 = await u12.deposit(10n)
		await seed.approveLabel(note13.label)
		await seed.approveLabel(note12.label)
		const compact = serializeCompactSignature(signatureToCompactSignature(parseSignature(u13.signature)))
		for (const signature of [u13.signature, compact]) {
			const notes = await (await open(u13.address, signature)).notes()
			expect(notes).toContainEqual(
				expect.objectContaining({ commitment: note13.commitment, label: note13.label, value: 100n, status: "approved" }),
			)
		}
	})

	it("2. prepares a spend that a fresh client can recover before it is sent, pays the stub, and finds its change at once", async () => {
		client13 = await open(u13.address, u13.signature)
		first = await client13.prepareSpend({ note: note13.commitment, amount: 70n, processor: stubA, data: DATA })
		expect(Object.isFrozen(first.proof.pubSignals)).toBe(true)

		const fresh = await open(u13.address, u13.signature)
		await fresh.assertRecoverable(first)
		await expect(fresh.assertRecoverable(flipNoteByte(first))).rejects.toMatchObject({ code: "SPEND_CHECK_FAILED", check: "change" })
		expect(await fresh.nullifierOf(note13.commitment)).toBe(first.proof.pubSignals[0]![0])
		await expect(fresh.nullifierOf(note12.commitment)).rejects.toMatchObject({ code: "NOTE_NOT_FOUND" })

		// The sync reads the head of the block before the spend's, and viem caches it for 4 s. With `Date`
		// stopped that head stays cached however slow the run, so only a fresh read finds the spend.
		vi.useFakeTimers({ toFake: ["Date"] })
		try {
			await client13.notes()
			expect(await seed.submit(stubA, first, SUBMITTER)).toMatchObject({
				nullifier: first.nullifier,
				changeCommitment: first.change.commitment,
				amount: 70n,
				data: DATA,
			})
			expect(await client13.changeOpening(first.nullifier)).toEqual(first.change)
		} finally {
			vi.useRealTimers()
		}
		expect(await seed.stubState(stubA)).toEqual({ balance: 70n, spends: 1n })
		const notes = await client13.notes()
		expect(notes).toContainEqual(expect.objectContaining({ commitment: note13.commitment, status: "spent" }))
		expect(notes).toContainEqual(
			expect.objectContaining({ commitment: first.change.commitment, value: 30n, label: note13.label, status: "approved" }),
		)
	})

	it("3. the vault refuses a mutated spend, and one sent through another processor", async () => {
		const s = await client13.prepareSpend({ note: first.change.commitment, amount: 10n, processor: stubA, data: DATA })
		await refused(stubA, { ...s, data: "0xc0ffef" }, "PoolVault_ProofContextMismatch")
		await refused(stubA, flipNoteByte(s), "PoolVault_ProofContextMismatch")
		await refused(stubA, withSignal(s, 5, 11n), "PoolVault_InvalidTransactProof")
		await refused(stubB, s, "PoolVault_InvalidProcessor")
		const half = { note: first.change.commitment, amount: 10n, processor: stubA, data: "0xabc" as Hex }
		await expect(client13.prepareSpend(half)).rejects.toThrow("whole bytes")
	})

	it("4. a fresh client recovers the change opening from chain logs alone", async () => {
		const fresh = await open(u13.address, u13.signature)
		const opening = await fresh.changeOpening(first.nullifier)
		expect(opening).toEqual(first.change)
	})

	it("5. reports stale ASP and keystore roots before sending, and maps the reverts", async () => {
		const client12 = await open(u12.address, u12.signature)
		const stale = await client12.prepareSpend({ note: note12.commitment, amount: 4n, processor: stubA, data: DATA })
		const u10 = await seed.user(10)
		await seed.mint(u10.address, 10n)
		await u10.register()
		await seed.approveLabel((await u10.deposit(1n)).label)
		await expect(client12.assertFresh(stale)).rejects.toMatchObject({ code: "ASP_ROOT_STALE" })
		expect(spendRevertCode((await refused(stubA, stale, "PoolVault_InvalidASPRoot"))!)).toBe("ASP_ROOT_STALE")

		const reproved = await client12.prepareSpend({ note: note12.commitment, amount: 4n, processor: stubA, data: DATA })
		await client12.assertFresh(reproved)
		await seed.submit(stubA, reproved, SUBMITTER)

		const later = await client12.prepareSpend({ note: reproved.change.commitment, amount: 2n, processor: stubA, data: DATA })
		await (await seed.user(9)).register()
		await client12.assertFresh(later)
		await seed.advance(1201)
		await expect(client12.assertFresh(later)).rejects.toMatchObject({ code: "KEYSTORE_ROOT_STALE" })
		expect(spendRevertCode((await refused(stubA, later, "PoolVault_UnknownKeystoreRoot"))!)).toBe("KEYSTORE_ROOT_STALE")
	})

	it("6. spends a whole note, leaving a recoverable zero-value change", async () => {
		const upper = `0x${DATA.slice(2).toUpperCase()}` as Hex
		const s = await client13.prepareSpend({ note: first.change.commitment, amount: 30n, processor: stubA, data: upper })
		expect(s.change.value).toBe(0n)
		await (await open(u13.address, u13.signature)).assertRecoverable(s)
		expect(await seed.submit(stubA, s, SUBMITTER)).toMatchObject({ amount: 30n, data: DATA })
		expect(await client13.notes()).toContainEqual(
			expect.objectContaining({ commitment: s.change.commitment, value: 0n, status: "approved" }),
		)
	})

	it("7. refuses a request or block number it cannot read, another account's signature, and an RPC on another chain", async () => {
		const ok = { note: first.change.commitment, amount: 1n, processor: stubA, data: DATA }
		for (const bad of [
			{ ...ok, note: 1 },
			{ ...ok, amount: 1 },
		])
			await expect(client13.prepareSpend(bad as unknown as SpendRequest)).rejects.toThrow(/^note and amount must be bigints$/)
		await expect(client13.prepareSpend({ ...ok, data: "0xzz" })).rejects.toThrow(/^data must be hex of whole bytes$/)
		for (const after of [-1n, 1])
			await expect(client13.registrationStep(after as bigint)).rejects.toThrow(/^after must be a block number$/)
		expect(await client13.registrationStep(0n)).toEqual({ status: "registered" })
		await expect(open(u13.address, u12.signature)).rejects.toMatchObject({ code: "SIGNATURE_INVALID" })
		await expect(open(u13.address, u13.signature, { chainId: pool.chainId + 1 })).rejects.toMatchObject({ code: "CHAIN_MISMATCH" })
	})

	it("8. refuses a note until the ASP approves it, then on the same client an amount outside (0, value], and a note in another asset", async () => {
		late = await u13.deposit(5n)
		const ask = (c: PoolClient, amount: bigint) => c.prepareSpend({ note: late.commitment, amount, processor: stubA, data: DATA })
		await expect(ask(client13, 1n)).rejects.toMatchObject({ code: "NOTE_NOT_APPROVED" })
		await seed.approveLabel(late.label)
		// The approval check runs first, so an amount refusal shows the client that synced the note pending now reads it approved.
		for (const amount of [0n, 6n]) await expect(ask(client13, amount)).rejects.toMatchObject({ code: "AMOUNT_OUT_OF_RANGE" })
		reloaded = await open(u13.address, u13.signature)
		expect(await ask(reloaded, 1n)).toMatchObject({ amount: 1n, spentCommitment: late.commitment })
		await expect(ask(await open(u13.address, u13.signature, { asset: stubA }), 1n)).rejects.toMatchObject({ code: "ASSET_MISMATCH" })
	})

	it("9. refuses a spend whose change the SDK altered or left out, and a circuit file that differs from its pin", async () => {
		const ask = (c: PoolClient) => c.prepareSpend({ note: late.commitment, amount: 2n, processor: stubA, data: DATA })
		const honest = TransactOrchestrator.prototype.prepareTransact
		const sdk = vi.spyOn(TransactOrchestrator.prototype, "prepareTransact")
		onTestFinished(() => sdk.mockRestore())
		const answer = (edit: (r: Prepared) => Prepared) =>
			sdk.mockImplementationOnce(async function (this: TransactOrchestrator, p) {
				return edit(await honest.call(this, p))
			})
		answer((r) => ({ ...r, changePendingNotes: r.changePendingNotes.map((c) => ({ ...c, value: toHex(BigInt(c.value) + 1n) })) }))
		await expect(ask(reloaded)).rejects.toMatchObject({ code: "SPEND_CHECK_FAILED" })
		answer((r) => ({ ...r, changePendingNotes: [] }))
		await expect(ask(reloaded)).rejects.toMatchObject({ code: "SPEND_CHECK_FAILED", check: "shape" })
		expect(sdk).toHaveBeenCalledTimes(2)

		// The circuit's own files, but for one byte of its verification key.
		const altered = scratchDir("altered-circuit")
		onTestFinished(altered.remove)
		const [from, to] = [join(circuitsDir(), "transact_1x1"), join(altered.path, "transact_1x1")]
		mkdirSync(to)
		for (const f of readdirSync(from)) if (f !== "groth16_vkey.json") symlinkSync(join(from, f), join(to, f))
		const vkey = readFileSync(join(from, "groth16_vkey.json"))
		vkey[0]! ^= 1
		writeFileSync(join(to, "groth16_vkey.json"), vkey)
		const client = await open(u13.address, u13.signature, {}, altered.path)
		await expect(ask(client)).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH", circuit: "transact_1x1", file: "verificationKey" })
	})

	it("10. finds a spend's change through log windows of at most 10,000 blocks up to the head, and only a change of its own", async () => {
		await expect(client13.changeOpening(1n)).rejects.toMatchObject({ code: "NULLIFIER_NOT_FOUND" })
		const client12 = await open(u12.address, u12.signature)
		await expect(client12.changeOpening(first.nullifier)).rejects.toMatchObject({ code: "NULLIFIER_NOT_FOUND" })

		await seed.mine(10_000)
		const s = await reloaded.prepareSpend({ note: late.commitment, amount: 3n, processor: stubA, data: DATA })
		await seed.submit(stubA, s, SUBMITTER)
		rest = s.change
		const head = hexToBigInt(await seed.client.request({ method: "eth_blockNumber" }))
		// Nothing mines unasked, so the spend is the head block, which opens the second window.
		const windowed = await open(u13.address, u13.signature, { deployBlock: head - 10_000n })
		vaultLogRanges.length = 0
		expect(await windowed.changeOpening(s.nullifier)).toEqual(s.change)
		expect(vaultLogRanges).toEqual([
			[head - 10_000n, head - 1n],
			[head, head],
		])
	})

	it("11. reads the chain again before proving, so a note its owner spent from another client reads as spent", async () => {
		const other = await open(u13.address, u13.signature)
		expect(await other.notes()).toContainEqual(expect.objectContaining({ commitment: rest.commitment, status: "approved" }))
		const request = { note: rest.commitment, amount: 1n, processor: stubA, data: DATA }
		await seed.submit(stubA, await reloaded.prepareSpend(request), SUBMITTER)
		await expect(other.prepareSpend(request)).rejects.toMatchObject({ code: "NOTE_NOT_APPROVED" })
	})

	it("12. logged nothing secret, and never asked the ASP about one label", () => {
		const secrets = [u13, u12].flatMap((u) => {
			const { keystore } = deriveKeys(u.address, u.signature)
			return [
				u.signature,
				parseSignature(u.signature).r,
				keystore.getPrivateNullifyingKey(),
				keystore.getPrivateRevocableKey(),
				keystore.getViewingKeyPair().privateKey,
			]
		})
		// JSON skips an Error's message, stack and cause (not enumerable), where a leaked secret would sit.
		const logged = JSON.stringify(consoleCalls, (_k, v) =>
			typeof v === "bigint" ? toHex(v) : v instanceof Error ? { ...v, message: v.message, stack: v.stack, cause: v.cause } : v,
		).toLowerCase()
		for (const s of secrets) expect(logged).not.toContain(s.slice(2).toLowerCase())
		expect(aspRequests.length).toBeGreaterThan(0)
		expect(aspRequests.filter((p) => p.includes("/labels/"))).toEqual([])
	})
})
