import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { type Hash, type Hex, keccak256, zeroHash } from "viem"
import { describe, expect, it } from "vitest"
import { attestedEnclave } from "./tee-attestation"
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

/** A reader over CertManager's cache, its root and NitroValidator's staged attestation. */
function reader(o: { cached?: Hex[]; root?: Hex; staged?: boolean; leaf?: Hex }) {
	const cached = new Set((o.cached ?? []).map((c) => keccak256(c)))
	const answers: Record<string, (args: readonly unknown[]) => unknown> = {
		verified: ([h]) => (cached.has(h as Hex) ? "0x01" : "0x"),
		ROOT_CA_CERT_HASH: () => o.root ?? keccak256(a.cabundle[0] as Hex),
		attestationSha384: () => (o.staged ? "0x01" : "0x"),
		verifiedAttestationLeaf: () => o.leaf ?? zeroHash,
	}
	return {
		readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) =>
			answers[functionName]?.(args ?? []),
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
		const txs = await planRegistration(reader({ cached: [...a.cabundle.slice(1, 3)], staged: true, leaf }), t, e)
		expect(txs.map((x) => x.step)).toEqual(["ca-cert-3", "client-cert", "register"])
	})

	it.each([
		["a root other than CertManager's", { root: zeroHash.replace(/0$/, "1") as Hex }, /pinned root/],
		["an attestation staged against another leaf", { staged: true, leaf: `0x${"ab".repeat(32)}` as Hex }, /against leaf/],
	])("refuses %s", async (_, o, why) => {
		await expect(planRegistration(reader(o), t, e)).rejects.toMatchObject({ guard: "attestation", message: expect.stringMatching(why) })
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
		expect(await registeredConfirmed(e.l1, t.registry, tee, 0)).toBe(false)
		expect(e.at).toEqual([h(8)])
		const waits = endpoint(false, true, 2)
		expect(await registeredConfirmed(waits.l1, t.registry, tee, 0), "a missing link is waited for").toBe(true)
	})

	it("reads after a send at the confirmed receipt's canonical block hash, which a stale fork's number does not reach", async () => {
		const e = endpoint(false, true)
		expect(await isRegistered(e.l1, t.registry, tee, { blockHash: h(9) })).toBe(true)
		expect(e.at).toEqual([h(9)])
	})
})
