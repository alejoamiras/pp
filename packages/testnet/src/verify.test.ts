import { type Address, concat, encodeAbiParameters, type Hex, keccak256, maxUint256, numberToHex, type PublicClient, size } from "viem"
import { describe, expect, it, vi } from "vitest"

const meta = (seed: string): Hex => concat([keccak256(`0x${seed}`), numberToHex(32, { size: 2 })])
const BODY: Hex = "0x60806040526004361061"

vi.mock("./creation", async (actual) => {
	const real = await actual<typeof import("./creation")>()
	const code = concat([BODY, meta("01")])
	return { ...real, CREATION_CODES: { PortalFactory: { hash: real.creationCodeHash(code), size: size(code) } } }
})

const {
	checkDeployBlock,
	checkDepositDebit,
	checkEntries,
	checkFactoryCreation,
	checkHeadKept,
	checkPoolBindings,
	checkRecordRoot,
	OWN_ASSET,
} = await import("./verify")

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address
const CREATED_AT = 100n
const want = {
	deployer: a(1),
	registry: a(2),
	hub: `0x${"ab".repeat(32)}` as Hex,
	pool: a(3),
	guardian: a(4),
	deployBlock: CREATED_AT,
}
const FACTORY = a(5)
const TEE_REGISTRY = a(6)
const args = (o: typeof want) =>
	encodeAbiParameters(
		[{ type: "address" }, { type: "bytes32" }, { type: "address" }, { type: "address" }, { type: "address" }],
		[o.registry, o.hub, o.pool, TEE_REGISTRY, o.guardian],
	)
const l1 = (input: Hex, from: Address = want.deployer) =>
	({
		getTransaction: async () => ({ from, to: null, input }),
		getTransactionReceipt: async () => ({ contractAddress: FACTORY, blockNumber: CREATED_AT }),
	}) as unknown as PublicClient
const check = (client: PublicClient, expectation: Parameters<typeof checkFactoryCreation>[3] = want) =>
	checkFactoryCreation(client, `0x${"cd".repeat(32)}`, FACTORY, expectation)

describe("the factory's creation transaction", () => {
	it("passes with the committed code under other metadata and exactly the expected arguments", async () => {
		await expect(check(l1(concat([BODY, meta("02"), args(want)])))).resolves.toBeUndefined()
	})

	it("reads the arguments where the constructor does, at the pinned code's size, whatever metadata length the input claims", async () => {
		// The constructor reads `args(evil)` at the pinned size; the claimed metadata length hides it from a split from the end.
		const evil = args({ ...want, guardian: a(9) })
		const hidden = concat([meta("01"), evil])
		const input = concat([BODY, hidden, numberToHex(size(hidden), { size: 2 }), args(want)])
		await expect(check(l1(input))).rejects.toThrow(/^factory creation: the input is/)
	})

	it("refuses a creation carrying the four constructor arguments of the factory before the TEE registry", async () => {
		const four = encodeAbiParameters(
			[{ type: "address" }, { type: "bytes32" }, { type: "address" }, { type: "address" }],
			[want.registry, want.hub, want.pool, want.guardian],
		)
		await expect(check(l1(concat([BODY, meta("01"), four])))).rejects.toThrow(/^factory creation: the input is/)
	})

	it("holds the creation's TEE registry to the one a bridge pins, and to none for a bridge that pins none", async () => {
		const input = concat([BODY, meta("01"), args(want)])
		await expect(check(l1(input), { ...want, teeRegistry: TEE_REGISTRY })).resolves.toBeUndefined()
		await expect(check(l1(input), { ...want, teeRegistry: a(9) })).rejects.toThrow(/^factory tee registry:/)
	})

	it("refuses a bridge deploy block after the factory's creation, from which discovery misses PortalCreated", async () => {
		const input = concat([BODY, meta("01"), args(want)])
		await expect(check(l1(input), { ...want, deployBlock: CREATED_AT })).resolves.toBeUndefined()
		await expect(check(l1(input), { ...want, deployBlock: CREATED_AT + 1n })).rejects.toThrow(/^bridge deploy block/)
	})

	it("names the first field that differs: creator, code, then each argument", async () => {
		await expect(check(l1(concat([BODY, meta("01"), args(want)]), a(9)))).rejects.toThrow(/^factory creator/)
		await expect(check(l1(concat(["0x60806040526004361062", meta("01"), args(want)])))).rejects.toThrow(/^factory creation code/)
		await expect(check(l1(concat([BODY, meta("01"), args({ ...want, guardian: a(9) })])))).rejects.toThrow(/^factory guardian/)
		for (const [field, o] of [
			["registry", { registry: a(9) }],
			["hub", { hub: `0x${"cd".repeat(32)}` }],
			["pool", { pool: a(9) }],
		] as const)
			await expect(check(l1(concat([BODY, meta("01"), args({ ...want, ...o })])))).rejects.toThrow(new RegExp(`^factory ${field}:`))
		const created = (tx: object, receipt: object) =>
			({
				getTransaction: async () => ({ from: want.deployer, to: null, input: concat([BODY, meta("01"), args(want)]), ...tx }),
				getTransactionReceipt: async () => ({ contractAddress: FACTORY, blockNumber: CREATED_AT, ...receipt }),
			}) as unknown as PublicClient
		await expect(check(created({ to: a(8) }, {}))).rejects.toThrow(/^factory creation: .* is not a contract creation/)
		await expect(check(created({}, { contractAddress: null }))).rejects.toThrow(/^factory creation: .* is not a contract creation/)
		await expect(check(created({}, { contractAddress: a(8) }))).rejects.toThrow(/^factory address/)
	})
})

describe("the entries", () => {
	const HEAD = { number: 7n, hash: `0x${"11".repeat(32)}` as Hex }
	// Answers only at the head's hash, so a read at latest fails the test.
	const paused = (p: boolean) =>
		({ readContract: async ({ blockHash }: { blockHash?: Hex }) => (blockHash === HEAD.hash ? p : !p) }) as unknown as PublicClient

	it("are verified paused by default and open with --opened, at one head, and neither mode accepts the other state", async () => {
		await expect(checkEntries(paused(true), FACTORY, "paused", HEAD)).resolves.toBeUndefined()
		await expect(checkEntries(paused(false), FACTORY, "open", HEAD)).resolves.toBeUndefined()
		await expect(checkEntries(paused(false), FACTORY, "paused", HEAD)).rejects.toThrow(/^entries: open/)
		await expect(checkEntries(paused(true), FACTORY, "open", HEAD)).rejects.toThrow(/^entries: paused/)
	})

	it("hold only while the head they were read at is still canonical", async () => {
		const canonical = (hash: Hex) => ({ getBlock: async () => ({ number: HEAD.number, hash }) }) as unknown as PublicClient
		await expect(checkHeadKept(canonical(HEAD.hash), HEAD)).resolves.toBeUndefined()
		await expect(checkHeadKept(canonical(`0x${"22".repeat(32)}`), HEAD)).rejects.toThrow(/^l1 head: block 7 was reorged/)
	})
})

describe("the deploy block", () => {
	const D = 5_000_000n
	const pool = { poolVault: a(6), keystore: a(7), entrypoint: a(8), aspRegistry: a(9), asset: a(10), deployBlock: D }
	const ranges: [bigint, bigint][] = []
	const chain = (
		o: { codeAt?: Address; logsAt?: bigint | null; pruned?: boolean; head?: bigint; logsFail?: boolean; pendingFirst?: boolean } = {},
	) =>
		({
			getCode: async ({ address }: { address: Address }) => {
				if (o.pruned) throw new Error("pruned history unavailable")
				return address === o.codeAt ? "0x60806040" : address === pool.keystore ? "0x" : undefined
			},
			getBlockNumber: async () => o.head ?? D + 20_000n,
			getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
				ranges.push([fromBlock, toBlock])
				if (o.logsFail) throw new Error("range too large\nmore")
				if (o.logsAt === null || (o.pendingFirst && fromBlock === D)) return [{ blockNumber: null }]
				return o.logsAt !== undefined && o.logsAt >= fromBlock && o.logsAt <= toBlock ? [{ blockNumber: o.logsAt }] : []
			},
		}) as unknown as PublicClient

	it("passes when no pool contract predates it and the vault's Initialized log is served from it", async () => {
		await expect(checkDeployBlock(chain({ logsAt: D + 3n }), pool)).resolves.toBe(D + 3n)
	})

	it("looks for the Initialized log one log window at a time across 10,000 blocks, and stops at it", async () => {
		ranges.length = 0
		await expect(checkDeployBlock(chain({ logsAt: D + 1_500n }), pool)).resolves.toBe(D + 1_500n)
		expect(ranges).toEqual([
			[D, D + 999n],
			[D + 1_000n, D + 1_999n],
		])
		ranges.length = 0
		await expect(checkDeployBlock(chain({ logsAt: D + 10_000n }), pool)).rejects.toThrow(/in blocks 5000000 to 5009999$/)
		expect(ranges).toHaveLength(10)
		expect(ranges.at(-1)).toEqual([D + 9_000n, D + 9_999n])
	})

	it("refuses an older keystore, a pruned endpoint, a missing Initialized log and block 0", async () => {
		await expect(checkDeployBlock(chain({ codeAt: a(7), logsAt: D }), pool)).rejects.toThrow(/keystore .* has code at block 4999999/)
		await expect(checkDeployBlock(chain({ pruned: true }), pool)).rejects.toThrow(/serves no state at block 4999999/)
		await expect(checkDeployBlock(chain(), pool)).rejects.toThrow(/no Initialized log in blocks 5000000 to 5009999/)
		await expect(checkDeployBlock(chain({ logsAt: 1n }), { ...pool, deployBlock: 0n })).rejects.toThrow(/scan from genesis/)
		await expect(checkDeployBlock(chain({ logsFail: true }), pool)).rejects.toThrow(
			/serves no logs from block 5000000: range too large$/,
		)
		await expect(checkDeployBlock(chain({ logsAt: null }), pool)).rejects.toThrow(/no Initialized log/)
		// The first log found decides: one without a block number refuses, though a later window holds a mined one.
		await expect(checkDeployBlock(chain({ logsAt: D + 1_500n, pendingFirst: true }), pool)).rejects.toThrow(
			/no Initialized log in blocks 5000000 to 5000999$/,
		)
		await expect(checkDeployBlock(chain({ head: D + 10_000n }), pool)).rejects.toThrow(/in blocks 5000000 to 5009999$/)
		await expect(checkDeployBlock(chain({ head: D + 5n }), pool)).rejects.toThrow(/in blocks 5000000 to 5000005$/)
	})
})

describe("the deposit's debit", () => {
	const config = (o: { enabled?: boolean; minAmount?: bigint; vettingFeeBPS: bigint }) =>
		({ readContract: async () => ({ enabled: true, minAmount: 1n, maxRelayFee: 0n, ...o }) }) as unknown as PublicClient
	const check = (client: PublicClient, note: bigint, debit: bigint) => checkDepositDebit(client, a(1), a(2), { note, debit })

	it("is the note plus the vetting fee rounded down, on an enabled asset at or above its minimum", async () => {
		await expect(check(config({ vettingFeeBPS: 150n }), 100n, 101n)).resolves.toBeUndefined()
		await expect(check(config({ vettingFeeBPS: 150n }), 100n, 102n)).rejects.toThrow(/^deposit amounts: a note of 100 debits 101/)
		await expect(check(config({ vettingFeeBPS: 0n, enabled: false }), 100n, 100n)).rejects.toThrow(/enabled false/)
		await expect(check(config({ vettingFeeBPS: 0n, minAmount: 101n }), 100n, 100n)).rejects.toThrow(/minimum 101/)
	})
})

describe("the pool's bindings", () => {
	const P = { poolVault: a(11), entrypoint: a(12), aspRegistry: a(13), keystore: a(14), asset: a(15), accessRouter: a(16) }
	const WIRED = {
		[`${P.entrypoint}:poolVault`]: P.poolVault,
		[`${P.poolVault}:aspRegistry`]: P.aspRegistry,
		[`${P.poolVault}:keystore`]: P.keystore,
	}
	const client = (o: { wire?: Record<string, Address>; holds?: boolean; config?: object } = {}) =>
		({
			readContract: async ({ address, functionName }: { address: Address; functionName: string }) => {
				if (functionName === "hasRole") return o.holds ?? true
				if (functionName === "assets")
					return { enabled: true, minAmount: 1n, vettingFeeBPS: 0n, maxRelayFee: maxUint256, ...o.config }
				return { ...WIRED, ...o.wire }[`${address}:${functionName}`]
			},
		}) as never
	const bind = (c: never, postman: Address | undefined, asset = OWN_ASSET, p: object = P) =>
		checkPoolBindings(c, { ...P, ...p }, postman, asset)

	it("passes a pool wired as the file names, reading the postman's role only with a postman and a router", async () => {
		await bind(client(), a(17))
		await bind(client({ holds: false }), undefined)
		await bind(client({ holds: false }), a(17), OWN_ASSET, { accessRouter: undefined })
		await bind(client({ config: { maxRelayFee: 5n } }), a(17), { ...OWN_ASSET, maxRelayFee: undefined })
	})

	it("names the first binding that differs", async () => {
		const refused: [never, string][] = [
			[client({ wire: { [`${P.entrypoint}:poolVault`]: a(99) } }), "entrypoint.poolVault"],
			[client({ wire: { [`${P.poolVault}:aspRegistry`]: a(99) } }), "vault.aspRegistry"],
			[client({ wire: { [`${P.poolVault}:keystore`]: a(99) } }), "vault.keystore"],
			[client({ holds: false }), "postman role"],
			...[{ enabled: false }, { minAmount: 2n }, { vettingFeeBPS: 1n }, { maxRelayFee: 5n }].map(
				(config) => [client({ config }), "asset config"] as [never, string],
			),
		]
		for (const [c, check] of refused) await expect(bind(c, a(17))).rejects.toMatchObject({ check })
	})
})

describe("the record's root", () => {
	it("is the registry's latest root at the record's L1 block, and its time that block's", async () => {
		const at: unknown[] = []
		const l1 = {
			readContract: async (q: { blockNumber: bigint }) => at.push(q.blockNumber) && 7n,
			getBlock: async (q: { blockNumber: bigint }) => at.push(q.blockNumber) && { timestamp: 99n },
		} as never
		const r = { poolRoot: 7n, l1Block: 900n, rootTime: 99n }
		await checkRecordRoot(l1, a(6), r)
		await expect(checkRecordRoot(l1, a(6), { ...r, poolRoot: 8n })).rejects.toMatchObject({ check: "record root" })
		await expect(checkRecordRoot(l1, a(6), { ...r, rootTime: 98n })).rejects.toMatchObject({ check: "record time" })
		expect(new Set(at)).toEqual(new Set([900n]))
	})
})
