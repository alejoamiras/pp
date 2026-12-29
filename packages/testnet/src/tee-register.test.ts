import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { type Hash, type Hex, keccak256, zeroHash } from "viem"
import { describe, expect, it } from "vitest"
import { type AttestedEnclave, attestedEnclave } from "./tee-attestation"
import { assertDeadline, FINISH_BY_S, isRegistered, PER_TX_S, planRegistration, registeredConfirmed, START_BY_S } from "./tee-register"
import type { TeeTargets } from "./tee-targets"

const rpc = JSON.parse(readFileSync(fileURLToPath(new URL("../fixtures/nitro-run3.rpc-result.json", import.meta.url)), "utf8"))
const e = attestedEnclave(rpc, new Uint8Array(Buffer.from(rpc.attestation, "base64")))
const a = e.attestation
const t: TeeTargets = {
	portal: "0x0000000000000000000000000000000000000001",
	implementation: "0x0000000000000000000000000000000000000002",
	registry: "0x0000000000000000000000000000000000000003",
	certManager: "0x0000000000000000000000000000000000000004",
	nitroValidator: "0x0000000000000000000000000000000000000005",
}

/**
 * A reader over CertManager's cache, its root and NitroValidator's staged attestation, whose signature is verified under
 * each leaf hash in `pairs`, recording where each read is pinned.
 */
function reader(o: { cached?: Hex[]; root?: Hex; staged?: boolean; pairs?: Hex[]; at?: unknown[]; flaky?: number }) {
	let flaky = o.flaky ?? 0
	const cached = new Set((o.cached ?? []).map((c) => keccak256(c)))
	const answers: Record<string, (args: readonly unknown[]) => unknown> = {
		verified: ([h]) => (cached.has(h as Hex) ? "0x01" : "0x"),
		ROOT_CA_CERT_HASH: () => o.root ?? keccak256(a.cabundle[0] as Hex),
		attestationSha384: () => (o.staged ? "0x01" : "0x"),
		verifiedAttestationLeaf: ([tbs, leaf]) => tbs === keccak256(a.tbs) && (o.pairs ?? []).includes(leaf as Hex),
	}
	return {
		readContract: async (q: { functionName: string; args?: readonly unknown[]; blockHash?: Hash; requireCanonical?: boolean }) => {
			o.at?.push(q.blockHash && q.requireCanonical ? q.blockHash : "latest")
			if (flaky-- > 0) throw new Error(`block not found: hash ${q.blockHash}`)
			return answers[q.functionName]?.(q.args ?? [])
		},
	} as unknown as Parameters<typeof planRegistration>[0]
}

describe("tee-register's plan", () => {
	it("stages every uncached certificate, the attestation's hash and signature, then registers", async () => {
		const txs = await planRegistration(reader({}), t, e)
		expect(txs.map((x) => x.step)).toEqual([
			"ca-cert-1",
			"ca-cert-2",
			"ca-cert-3",
			"client-cert",
			"attestation-hash",
			"attestation-sig",
			"register",
		])
		expect(txs.every((x) => x.to === t.registry)).toBe(true)
	})

	it("skips what a run before it left on chain", async () => {
		const leaf = keccak256(a.certificate)
		const txs = await planRegistration(reader({ cached: [...a.cabundle.slice(1, 3)], staged: true, pairs: [leaf] }), t, e)
		expect(txs.map((x) => x.step)).toEqual(["ca-cert-3", "client-cert", "register"])
	})

	it("stages the signature under the document's own leaf when only another leaf's pair is staged", async () => {
		const other: Hex = `0x${"ab".repeat(32)}`
		const txs = await planRegistration(reader({ cached: [...a.cabundle.slice(1), a.certificate], staged: true, pairs: [other] }), t, e)
		expect(txs.map((x) => [x.step, x.data.includes(keccak256(a.certificate).slice(2))])).toEqual([
			["attestation-sig", true],
			["register", false],
		])
	})

	it("reads every on-chain answer at the confirmed block it is given, re-reading one a lagging backend misses", async () => {
		const at: unknown[] = []
		const C: Hash = `0x${"c9".repeat(32)}`
		const txs = await planRegistration(reader({ at, flaky: 1 }), t, e, C, 0)
		expect(txs.map((x) => x.step).at(-1)).toBe("register")
		expect(new Set(at)).toEqual(new Set([C]))
	})

	/** The fixture with a cabundle of `n` certificates. */
	const bundleOf = (n: number): AttestedEnclave => ({
		...e,
		attestation: { ...a, cabundle: Array.from({ length: n }, (_, i) => a.cabundle[Math.min(i, a.cabundle.length - 1)] as Hex) },
	})

	it("plans a cabundle of 4 certificates", async () => {
		const txs = await planRegistration(reader({}), t, bundleOf(4))
		expect(txs).toHaveLength(7)
	})

	it("refuses a cabundle of 5 certificates before any read, naming the count and the limit", async () => {
		const at: unknown[] = []
		await expect(planRegistration(reader({ at }), t, bundleOf(5))).rejects.toMatchObject({
			guard: "attestation",
			message: expect.stringMatching(/holds 5 certificates, over the limit of 4/),
		})
		expect(at).toEqual([])
	})

	it("refuses a root other than CertManager's", async () => {
		const o = { root: zeroHash.replace(/0$/, "1") as Hex }
		await expect(planRegistration(reader(o), t, e)).rejects.toMatchObject({
			guard: "attestation",
			message: expect.stringMatching(/pinned root/),
		})
	})
})

describe("tee-register's deadline", () => {
	const t0 = 1_797_775_974n
	it.each([
		["a start at +30 min", t0 + START_BY_S, 1, true, true],
		["a start a second later", t0 + START_BY_S + 1n, 1, true, false],
		["a last transaction ending at +55 min", t0 + FINISH_BY_S - PER_TX_S, 1, false, true],
		["three transactions that would end past it", t0 + FINISH_BY_S - 2n * PER_TX_S, 3, false, false],
	] as const)("%s: %s", (_, latest, left, first, holds) => {
		const run = () => assertDeadline(t0, latest, left, first)
		if (holds) expect(run).not.toThrow()
		else expect(run).toThrow(expect.objectContaining({ guard: "time" }))
	})
})

describe("tee-register's registration read", () => {
	const tee = "0x00000000000000000000000000000000000000ee"
	const h = (n: number): Hash => `0x${n.toString(16).padStart(64, "0")}`
	/**
	 * A load-balanced endpoint: its head and the parents it serves by hash are the canonical chain's (hashes h(10), h(9),
	 * h(8)), while reads by number reach a backend on a stale fork that answers `stale`; by hash, the canonical answer is
	 * `canonical`, given only for a canonical block.
	 */
	const endpoint = (stale: boolean, canonical: boolean, missing = 0) => {
		const at: unknown[] = []
		const l1 = {
			getBlockNumber: async () => 10n,
			getBlock: async (q: { blockHash?: Hash; blockTag?: string }) => {
				if (q.blockHash === undefined) return { number: 10n, hash: h(10), parentHash: h(9) }
				if (q.blockHash === h(9) && missing-- > 0) throw new Error("block not found")
				const n = Number(BigInt(q.blockHash))
				return { number: BigInt(n), hash: q.blockHash, parentHash: h(n - 1) }
			},
			readContract: async (q: { blockNumber?: bigint; blockHash?: Hash; requireCanonical?: boolean }) => {
				at.push(q.blockHash ?? q.blockNumber)
				return q.blockHash === undefined ? stale : canonical && q.requireCanonical === true
			},
		}
		return { l1: l1 as never, at }
	}

	it("counts a registration only at the canonical block two below the head, linked by hash, never a stale fork's", async () => {
		const e = endpoint(true, false)
		expect(await registeredConfirmed(e.l1, t.registry, tee, 0n, 0)).toEqual({ registered: false, at: h(8), block: 8n })
		expect(e.at).toEqual([h(8)])
		const waits = endpoint(false, true, 2)
		expect((await registeredConfirmed(waits.l1, t.registry, tee, 0n, 0)).registered, "a missing link is waited for").toBe(true)
	})

	it("never counts a confirmed block below the ledger's floor: a head a lagging backend serves is read again", async () => {
		const heads = [10, 10, 11]
		const at: unknown[] = []
		const l1 = {
			getBlock: async (q: { blockHash?: Hash }) => {
				const n = q.blockHash === undefined ? (heads.shift() ?? 11) : Number(BigInt(q.blockHash))
				return { number: BigInt(n), hash: h(n), parentHash: h(n - 1) }
			},
			readContract: async (q: { blockHash?: Hash }) => {
				at.push(q.blockHash)
				return true
			},
		}
		expect(await registeredConfirmed(l1 as never, t.registry, tee, 9n, 0)).toEqual({ registered: true, at: h(9), block: 9n })
		expect(at).toEqual([h(9)])
		const behind = { ...l1, getBlock: async (q: { blockHash?: Hash }) => ({ ...(await l1.getBlock(q)), number: 10n }) }
		heads.push(10)
		await expect(registeredConfirmed(behind as never, t.registry, tee, 99n, 0)).rejects.toMatchObject({ guard: "gas" })
	})

	it("re-reads at a block hash only on a block or header a backend lacks, never on any other error", async () => {
		const tries = { n: 0 }
		const once = (err: Error) => ({
			readContract: async () => {
				if (tries.n++ === 0) throw err
				return true
			},
		})
		const nested = Object.assign(new Error("RPC Request failed."), { cause: new Error("header not found") })
		for (const err of [
			new Error("block not found: hash 0x01"),
			nested,
			Object.assign(new Error("x"), { name: "BlockNotFoundError" }),
		]) {
			tries.n = 0
			expect(await isRegistered(once(err) as never, t.registry, tee, { blockHash: h(9) }, 0)).toBe(true)
			expect(tries.n).toBe(2)
		}
		tries.n = 0
		await expect(isRegistered(once(new Error("execution reverted")) as never, t.registry, tee, { blockHash: h(9) }, 0)).rejects.toThrow(
			/execution reverted/,
		)
		expect(tries.n).toBe(1)
	})

	it("reads after a send at the confirmed receipt's canonical block hash, which a stale fork's number does not reach", async () => {
		const e = endpoint(false, true)
		expect(await isRegistered(e.l1, t.registry, tee, { blockHash: h(9) })).toBe(true)
		expect(e.at).toEqual([h(9)])
	})
})
