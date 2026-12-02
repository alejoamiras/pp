import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { encodeAbiParameters, type PublicClient } from "viem"
import { describe, expect, it } from "vitest"
import { checkClassIds, checkForge, probeL1, probeNode, treeCheck } from "./inputs"
import { parseDeployment } from "./schema"
import { scratchHome } from "./test-support"

const own = parseDeployment(JSON.parse(readFileSync(fileURLToPath(new URL("../deployments/testnet-own.json", import.meta.url)), "utf8")))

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
