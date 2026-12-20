import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { type Hex, keccak256, zeroHash } from "viem"
import { describe, expect, it } from "vitest"
import { attestedEnclave } from "./tee-attestation"
import { assertDeadline, confirmedBlock, FINISH_BY_S, isRegistered, PER_TX_S, planRegistration, START_BY_S } from "./tee-register"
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
	it("reads at the latest confirmed block, never below genesis", () => {
		expect([0n, 1n, 2n, 3n].map(confirmedBlock)).toEqual([0n, 0n, 0n, 1n])
	})

	it("reads at a confirmed receipt's block when given one, which a lagging head's confirmed block does not reach", async () => {
		// Registered from block 9; the endpoint's head lags at 10, two confirmations short of 9 + 2.
		const at: (bigint | undefined)[] = []
		const l1 = {
			getBlockNumber: async () => 10n,
			readContract: async ({ blockNumber }: { blockNumber?: bigint }) => {
				at.push(blockNumber)
				return (blockNumber ?? 0n) >= 9n
			},
		}
		const tee = "0x00000000000000000000000000000000000000ee"
		expect([await isRegistered(l1 as never, t.registry, tee), await isRegistered(l1 as never, t.registry, tee, 9n)]).toEqual([
			false,
			true,
		])
		expect(at).toEqual([8n, 9n])
	})
})
