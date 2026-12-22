import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { encodeAbiParameters, maxUint256, type PublicClient } from "viem"
import { describe, expect, it } from "vitest"
import { treeTokenClassId } from "./class-pins"
import { checkCanaryFunds, checkClassIds, checkForge, checkPoolOnChain, checkTokenClass, probeL1, probeNode, treeCheck } from "./inputs"
import { parseDeployment } from "./schema"
import { scratchHome } from "./test-support"

const committed = (name: string) =>
	parseDeployment(JSON.parse(readFileSync(fileURLToPath(new URL(`../deployments/${name}`, import.meta.url)), "utf8")))
const [own, pool1] = [committed("testnet-own.json"), committed("testnet-pool1.json")]

describe("the forge binary", () => {
	it("fails with the pin's refusal or a copy reporting another release, and passes the pinned release's copy", () => {
		const dir = join(scratchHome(), "bin")
		mkdirSync(dir)
		const reporting = (version: string) => {
			const copy = join(dir, `forge-${version}`)
			writeFileSync(copy, `#!/bin/sh\necho 'forge Version: ${version}'\n`)
			chmodSync(copy, 0o755)
			return copy
		}
		const refusal = "/x/forge has sha256 0, the committed forge 1.7.1 is 1; unpack the archive"
		expect(checkForge(new Error(refusal))).toEqual({ name: "forge", ok: false, detail: refusal })
		const unrunnable = join(dir, "forge-noexec")
		writeFileSync(unrunnable, "#!/bin/sh\n", { mode: 0o600 })
		expect(checkForge(unrunnable)).toMatchObject({ ok: false, detail: expect.stringMatching(/did not run: .*EACCES/) })
		expect(checkForge(reporting("1.8.5"))).toMatchObject({
			ok: false,
			detail: expect.stringMatching(/ reports forge Version: 1\.8\.5$/),
		})
		expect(checkForge(reporting("1.7.1"))).toMatchObject({ ok: true, detail: expect.stringMatching(/: forge Version: 1\.7\.1$/) })
	})
})

describe("the working tree", () => {
	it("passes clean at HEAD, and fails on any staged, unstaged or untracked path", () => {
		const head = "1".repeat(40)
		expect(treeCheck("", head)).toEqual({ name: "tree", ok: true, detail: `clean at ${head}` })
		expect(treeCheck(" M bun.lock\n?? scratch.ts\n", head)).toMatchObject({
			ok: false,
			detail: `2 uncommitted paths at ${head}, the first bun.lock`,
		})
		expect(treeCheck("?? scratch.ts\n", head).ok).toBe(false)
	})
})

const HASH = `0x${"ab".repeat(32)}` as const

function fakeL1(rollup: string, calls: unknown[], finalized = 999_900n) {
	return {
		getBlockNumber: async () => 1_000_000n,
		getLogs: async (a: unknown) => {
			calls.push(["logs", a])
			return []
		},
		getBlock: async (a: { blockNumber?: bigint; blockTag?: string }) =>
			a.blockTag === "finalized" ? { number: finalized, hash: HASH } : { number: a.blockNumber, hash: HASH },
		request: async (a: unknown) => {
			calls.push(["call", a])
			return encodeAbiParameters([{ type: "address" }], [rollup as `0x${string}`])
		},
	} as unknown as PublicClient
}

describe("the endpoint probes", () => {
	it("L1: asks for 1,000 blocks of logs ending five behind head and calls by canonical block hash", async () => {
		const calls: unknown[] = []
		expect(await probeL1(fakeL1(own.network.rollup, calls), own)).toMatchObject({ ok: true })
		expect(calls).toEqual([
			["logs", { address: own.network.inbox, fromBlock: 998_996n, toBlock: 999_995n }],
			["call", expect.objectContaining({ params: [expect.anything(), { blockHash: HASH, requireCanonical: true }] })],
		])
		expect(await probeL1(fakeL1("0x000000000000000000000000000000000000dEaD", []), own)).toMatchObject({
			ok: false,
			detail: expect.stringMatching(/canonical rollup is 0x0+dEaD/i),
		})
	})

	it("Aztec node: reads the latest block back by its hash and storage at it; a different block fails", async () => {
		const block = (hash: string) => ({ blockHash: { toString: () => hash }, header: { globalVariables: { blockNumber: 7 } } })
		const reads: unknown[] = []
		const node = (byHash: string) => ({
			getBlockData: async (p: unknown) => (p === "latest" ? block("0x01") : block(byHash)),
			getPublicStorageAt: async (b: unknown) => {
				reads.push(b)
				return { toString: () => "0x0" } as never
			},
		})
		expect(await probeNode(node("0x01"), own)).toMatchObject({ ok: true })
		expect(reads).toHaveLength(1)
		expect(await probeNode(node("0x02"), own)).toMatchObject({ ok: false, detail: expect.stringMatching(/came back as 0x02/) })
	})

	it("L1: takes finalized at head, fails it past head, and reports a failed read by its first line", async () => {
		expect(await probeL1(fakeL1(own.network.rollup, [], 1_000_000n), own)).toMatchObject({ ok: true })
		expect(await probeL1(fakeL1(own.network.rollup, [], 1_000_001n), own)).toEqual({
			name: "l1-probe",
			ok: false,
			detail: "finalized 1000001 is past head 1000000",
		})
		const failing = (reason: unknown) => ({ getBlockNumber: () => Promise.reject(reason) }) as unknown as PublicClient
		expect((await probeL1(failing(new Error("down\nmore")), own)).detail).toBe("down")
		expect((await probeL1(failing("refused"), own)).detail).toBe("refused")
	})

	it("Aztec node: fails with no latest block, a block not found by hash, or a failed read by its first line", async () => {
		const latest = { blockHash: { toString: () => "0x01" }, header: { globalVariables: { blockNumber: 7 } } }
		const node = (data: (p: unknown) => Promise<unknown>) => ({ getBlockData: data, getPublicStorageAt: async () => ({}) }) as never
		expect(
			(
				await probeNode(
					node(async () => undefined),
					own,
				)
			).detail,
		).toBe("the node returned no latest block")
		expect(
			(
				await probeNode(
					node(async (p) => (p === "latest" ? latest : undefined)),
					own,
				)
			).detail,
		).toBe("block 0x01 read by hash came back as nothing")
		expect(
			(
				await probeNode(
					node(() => Promise.reject(new Error("down\nmore"))),
					own,
				)
			).detail,
		).toBe("down")
		expect(
			(
				await probeNode(
					node(() => Promise.reject("refused")),
					own,
				)
			).detail,
		).toBe("refused")
	})
})

describe("the class ids", () => {
	it("the committed class ids are the ones the labelled token, hub and ASP registry artifacts derive", async () => {
		expect(await checkClassIds()).toEqual({ name: "class-ids", ok: true, detail: "3 classes" })
	})

	it("fails a file whose expected.tokenClassId is an older generation's, naming both classes, and passes this tree's", async () => {
		const g7 = parseDeployment(
			JSON.parse(readFileSync(fileURLToPath(new URL("../deployments/testnet-own-g7.json", import.meta.url)), "utf8")),
		)
		const [older, tree] = [g7.expected?.tokenClassId as `0x${string}`, (await treeTokenClassId()) as `0x${string}`]
		expect(BigInt(older)).not.toBe(BigInt(tree))
		const named = (tokenClassId: `0x${string}`) => ({ ...g7, expected: { ...g7.expected!, tokenClassId } })
		expect(await checkTokenClass(named(older))).toEqual({
			name: "token-class",
			ok: false,
			detail: `expected.tokenClassId ${older} is not this tree's LabelledToken class ${tree}, the class deploy creates`,
		})
		expect(await checkTokenClass(named(tree))).toEqual({ name: "token-class", ok: true, detail: tree })
		const { expected: _none, ...bare } = g7
		expect(await checkTokenClass(bare)).toEqual({ name: "token-class", ok: false, detail: "the file has no expected section" })
	})
})

describe("the pool", () => {
	it("fails a pool whose entrypoint routes to another vault, or an operator file without one, and passes one wired as the file names", async () => {
		const p = { ...own.pool!, deployBlock: 1n }
		// Off Sepolia, so no build is held against the pool's code.
		const local = { ...own, network: { ...own.network, l1ChainId: 31337 as const }, pool: p }
		const l1 = (vault: string) => {
			const reads: Record<string, unknown> = {
				[`${p.entrypoint}:poolVault`]: vault,
				[`${p.poolVault}:aspRegistry`]: p.aspRegistry,
				[`${p.poolVault}:keystore`]: p.keystore,
				[`${p.accessRouter}:hasRole`]: true,
				[`${p.entrypoint}:assets`]: { enabled: true, minAmount: 1n, vettingFeeBPS: 0n, maxRelayFee: maxUint256 },
			}
			return {
				readContract: async (q: { address: string; functionName: string }) => reads[`${q.address}:${q.functionName}`],
				getCode: async () => "0x",
				getBlockNumber: async () => 16n,
				getLogs: async () => [{ blockNumber: 1n }],
			} as never
		}
		expect(await checkPoolOnChain(l1(p.poolVault), local)).toEqual({
			name: "pool",
			ok: true,
			detail: `pool-bindings entrypoint=${p.entrypoint} asset=${p.asset}; deploy-block deployBlock=1 initializedAt=1`,
		})
		const other = "0x0000000000000000000000000000000000000063"
		expect(await checkPoolOnChain(l1(other), local)).toEqual({
			name: "pool",
			ok: false,
			detail: `entrypoint.poolVault: ${other}, the file names ${p.poolVault}`,
		})
		// An operator's pool is the operator's, so a file without one cannot be checked yet.
		const { pool: _none, ...bare } = pool1
		expect(await checkPoolOnChain(l1(p.poolVault), bare)).toEqual({ name: "pool", ok: false, detail: "the file has no pool section" })
	})
})

describe("the canary owner's funds", () => {
	const reads: { functionName: string; address?: string; args?: unknown[] }[] = []
	/** The pool's asset config at `bps`, which a note of the file's debits exactly when `bps` is the file's, and `held` of the asset. */
	const holding = (held: bigint, bps: bigint) =>
		({
			readContract: async (q: { functionName: string }) => {
				reads.push(q)
				return q.functionName === "assets" ? { enabled: true, minAmount: 1n, vettingFeeBPS: bps, maxRelayFee: maxUint256 } : held
			},
		}) as never
	const [owner, asset, debit] = [own.expected!.canaryOwner, own.pool!.asset, own.expected!.amounts.debit]

	it("passes saying how many deposits the balance covers, and that seed --demo makes the second", async () => {
		expect(await checkCanaryFunds(holding(2n * debit + 1n, 0n), own, true)).toEqual({
			name: "canary-funds",
			ok: true,
			detail: `${owner} holds ${2n * debit + 1n} of ${asset}, enough for 2 deposits of ${debit}; seed makes one and seed --demo a second`,
		})
		expect(reads.at(-1)).toMatchObject({ address: asset, functionName: "balanceOf", args: [owner] })
	})

	it("fails short of one deposit, offering the test token's mint only once the pool check has passed", async () => {
		const short = `${owner} holds ${debit - 1n} of ${asset}, 1 short of the deposit's debit ${debit}`
		expect((await checkCanaryFunds(holding(debit - 1n, 0n), own, true)).detail).toBe(
			`${short}; the test token's mint is open: mint the shortfall to ${owner}`,
		)
		expect(await checkCanaryFunds(holding(debit - 1n, 0n), own, false)).toEqual({ name: "canary-funds", ok: false, detail: short })
	})

	it("fails a debit the pool's asset config does not charge, before the balance", async () => {
		expect(await checkCanaryFunds(holding(10n * debit, 1n), own, true)).toMatchObject({
			ok: false,
			detail: expect.stringMatching(/^deposit amounts: a note of \d+ debits \d+ at 1 bps/),
		})
	})

	it("reports an operator's shortfall without failing, naming what must arrive before seed", async () => {
		const [o, oAsset, oDebit] = [pool1.expected!.canaryOwner, pool1.pool!.asset, pool1.expected!.amounts.debit]
		expect(await checkCanaryFunds(holding(0n, 100n), pool1, true)).toEqual({
			name: "canary-funds",
			ok: true,
			detail: `${o} holds 0 of ${oAsset}, ${oDebit} short of the deposit's debit ${oDebit}; ${oDebit} of ${oAsset} must arrive at ${o} before seed`,
		})
	})

	it("fails an own file with no pool yet whose amounts the own pool cannot take", async () => {
		const { pool: _none, bridge: _first, ...bare } = own
		const e = bare.expected as NonNullable<typeof bare.expected>
		const amounts = (a: { note: bigint; debit: bigint }) => ({ ...bare, expected: { ...e, amounts: { ...e.amounts, ...a } } })
		const huge = maxUint256 / 5n + 1n
		const cases: [{ note: bigint; debit: bigint }, RegExp][] = [
			[{ note: 0n, debit: 0n }, /a note of 0 is below the own pool's minimum of 1/],
			[{ note: 100n, debit: 101n }, /the own pool charges no fee, so a note of 100 debits 100; the file expects 101/],
			[{ note: huge, debit: huge }, /past a uint256/],
		]
		for (const [a, why] of cases) {
			const r = await checkCanaryFunds(holding(0n, 0n), amounts(a), false)
			expect([r.ok, why.test(r.detail)], r.detail).toEqual([false, true])
		}
	})

	it("passes an own file with no pool yet, for this check and the pool's, and fails one whose bridge outlived it", async () => {
		const { pool: _none, bridge: _first, ...bare } = own
		const yet = "no pool yet: deploy-pool makes it and mints to the canary owner"
		expect(await checkCanaryFunds(holding(0n, 0n), bare, false)).toEqual({ name: "canary-funds", ok: true, detail: yet })
		expect(await checkPoolOnChain(holding(0n, 0n), bare)).toEqual({ name: "pool", ok: true, detail: yet })
		const bridged = { ...bare, bridge: own.bridge }
		const none = "the file has no pool section"
		expect(await checkCanaryFunds(holding(0n, 0n), bridged, false)).toEqual({ name: "canary-funds", ok: false, detail: none })
		expect(await checkPoolOnChain(holding(0n, 0n), bridged)).toEqual({ name: "pool", ok: false, detail: none })
	})
})
