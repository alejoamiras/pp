import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { encodeAbiParameters, type PublicClient } from "viem"
import { describe, expect, it } from "vitest"
import { checkClassIds, checkForge, probeL1, probeNode, resolveForge, treeCheck } from "./inputs"
import { parseDeployment } from "./schema"
import { scratchHome } from "./test-support"

const own = parseDeployment(JSON.parse(readFileSync(fileURLToPath(new URL("../deployments/testnet-own.json", import.meta.url)), "utf8")))

describe("the forge binary", () => {
	it("prefers PP_FORGE, else walks PATH, and refuses a binary that is not the committed release", () => {
		const dir = join(scratchHome(), "bin")
		mkdirSync(dir)
		const fake = join(dir, "forge")
		writeFileSync(fake, "#!/bin/sh\necho 'forge Version: 1.7.1'\n")
		chmodSync(fake, 0o755)
		expect(resolveForge({ PP_FORGE: "/elsewhere/forge", PATH: dir })).toBe("/elsewhere/forge")
		expect(resolveForge({ PATH: `/nonexistent:${dir}` })).toBe(fake)
		expect(resolveForge({})).toBeUndefined()
		expect(checkForge(fake)).toMatchObject({
			ok: false,
			detail: expect.stringMatching(/has sha256 [0-9a-f]{64}, the committed forge Version: 1\.7\.1/),
		})
		expect(checkForge(undefined)).toMatchObject({ ok: false, detail: "no forge on PATH and PP_FORGE unset" })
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
	it("L1: asks for 10,000 blocks of logs ending five behind head and calls by canonical block hash", async () => {
		const calls: unknown[] = []
		expect(await probeL1(fakeL1(own.network.rollup, calls), own)).toMatchObject({ ok: true })
		expect(calls).toEqual([
			["logs", { address: own.network.inbox, fromBlock: 989_996n, toBlock: 999_995n }],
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
})
