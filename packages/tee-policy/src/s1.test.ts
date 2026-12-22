import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import vectors from "@pp/bridge-spec/vectors/v1.json" with { type: "json" }
import { describe, expect, it, vi } from "vitest"
import { SYNTHETIC_CORE as CORE, privateLog, seededSigner, settleWorld } from "../fixtures/synthetic"
import { oneS1, s1Signer } from "./s1"

const decodes = vi.hoisted(() => ({ calls: 0 }))
vi.mock("@pp/bridge-spec/aztec/da", async (original) => {
	const da = await original<typeof import("@pp/bridge-spec/aztec/da")>()
	return {
		...da,
		decodeValidityLogsV1: (...args: Parameters<typeof da.decodeValidityLogsV1>) => {
			decodes.calls++
			return da.decodeValidityLogsV1(...args)
		},
	}
})

describe("oneS1", () => {
	it("tries only the split the headers' chunk counts name, however many logs a hostile transaction carries", async () => {
		const { validityLogsV1, validitySiloedTagV1 } = await import("@pp/bridge-spec/aztec/da")
		const { VALIDITY_V1 } = await import("@pp/bridge-spec/aztec/validity")
		const { s1 } = await settleWorld(CORE)
		const tag = await validitySiloedTagV1(CORE.token)
		const complete = (await validityLogsV1(s1)).map((l) => [tag, ...l.slice(1)])
		// A complete S1, then headers that each claim a full chunk run, up to a transaction's 64 private logs.
		const stray = Array.from({ length: 64 - complete.length }, () => [tag, BigInt(VALIDITY_V1), 15n, 0n, 0n])
		decodes.calls = 0
		expect(await oneS1([...complete, ...stray].map(privateLog), CORE.token)).toEqual({ problem: "malformed" })
		expect(decodes.calls).toBeLessThanOrEqual(3)
	})

	it("names a run that starts with two complete S1s many, and a run whose first S1 is broken malformed", async () => {
		const { validityLogsV1, validitySiloedTagV1 } = await import("@pp/bridge-spec/aztec/da")
		const { VALIDITY_V1 } = await import("@pp/bridge-spec/aztec/validity")
		const { s1 } = await settleWorld(CORE)
		const tag = await validitySiloedTagV1(CORE.token)
		const complete = (await validityLogsV1(s1)).map((l) => [tag, ...l.slice(1)])
		// A header and chunk of the right lengths whose payload hash is wrong, so only the S1 after them decodes.
		const broken = [
			[tag, BigInt(VALIDITY_V1), 1n, 1n, 0n],
			[tag, 5n],
		]
		const run = (logs: bigint[][]) => oneS1(logs.map(privateLog), CORE.token)
		expect(await run([...complete, ...complete, ...complete])).toEqual({ problem: "many" })
		expect(await run([...broken, ...complete])).toEqual({ problem: "malformed" })
	})

	it("finds the token's S1 behind another token's complete S1, reading each only under its own token's tag", async () => {
		const { validityLogsV1, validitySiloedTagV1 } = await import("@pp/bridge-spec/aztec/da")
		const { s1 } = await settleWorld(CORE)
		const under = async (x: ValidityV1, token: `0x${string}`) => {
			const tag = await validitySiloedTagV1(token)
			return (await validityLogsV1(x)).map((l) => [tag, ...l.slice(1)])
		}
		const theirs = await under({ ...s1, linkHash: `0x${"ab".repeat(32)}` }, `0x${"0c".repeat(32)}`)
		expect(await oneS1([...theirs, ...(await under(s1, CORE.token))].map(privateLog), CORE.token)).toEqual({ s1 })
	})

	it("takes S1's signature only as exactly 65 bytes r ‖ s ‖ v", async () => {
		const { s1 } = await settleWorld(CORE)
		const rs = s1.signature.slice(0, 130)
		const v = s1.signature.slice(130)
		expect(s1Signer(s1)).toBeDefined()
		// Each keeps a valid r ‖ s and puts more than one byte after it.
		for (const tail of [`00${v}`, `000000${v}`, `${v}zz`])
			expect(s1Signer({ ...s1, signature: `${rs}${tail}` as `0x${string}` }), tail).toBeUndefined()
	})

	it("checks S1's signature against the key it publishes, reading v only as 27 or 28", async () => {
		const { s1 } = await settleWorld(CORE)
		const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
		const rs = s1.signature.slice(0, 130)
		const r = BigInt(`0x${rs.slice(2, 66)}`)
		const s = BigInt(`0x${rs.slice(66)}`)
		const sig = (r: bigint, s: bigint, v: string) =>
			`0x${r.toString(16).padStart(64, "0")}${s.toString(16).padStart(64, "0")}${v}` as `0x${string}`
		const other = s1.signature.endsWith("1b") ? "1c" : "1b"
		expect(s1Signer({ ...s1, signature: sig(r, s, other) })?.publicKey.toString("hex")).toBe(s1.signerKey.slice(2))
		for (const [what, bad] of [
			["the high-s twin", sig(r, N - s, other)],
			["v 0", sig(r, s, "00")],
			["v 29", sig(r, s, "1d")],
			["r 0", sig(0n, s, "1b")],
			["s 0", sig(r, 0n, "1b")],
			["r at n", sig(N, s, "1b")],
		] as const)
			expect(s1Signer({ ...s1, signature: bad }), what).toBeUndefined()
	})

	it("takes exactly the S1 signatures the spec's vectors mark taken, as discovery does", () => {
		expect(vectors.validitySignature.length).toBe(10)
		for (const [i, { accepted, registrationLeafIndex, ...row }] of vectors.validitySignature.entries()) {
			const s1 = { ...row, registrationLeafIndex: BigInt(registrationLeafIndex) } as ValidityV1
			expect(s1Signer(s1) !== undefined, `validitySignature[${i}]`).toBe(accepted)
		}
	})

	it("takes S1 only when the key it publishes is the key that signed it", async () => {
		const { s1 } = await settleWorld(CORE)
		expect(s1Signer(s1)?.publicKey.toString("hex")).toBe(s1.signerKey.slice(2))
		const stranger = `0x${seededSigner("pp.fixture.settle.stranger.v1").publicKey.toString("hex")}` as const
		expect(s1Signer({ ...s1, signerKey: stranger })).toBeUndefined()
	})
})
