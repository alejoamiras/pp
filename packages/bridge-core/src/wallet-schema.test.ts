import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { getSchemaParameters, getSchemaReturnType, parseWithOptionals, schemaHasMethod } from "@aztec-labs/foundation/schemas"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { BN254_P, U128_MAX } from "@pp/bridge-spec"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import { tokenBridgeHubArtifact } from "./artifacts"
import { callPayload, sponsored } from "./client/payload"
import { outputSeedCapsule } from "./output-seed"
import {
	registerWalletSchema,
	SEAL_VALIDITY_REQUEST,
	SealSpendRequestSchema,
	SealSpendResultSchema,
	SealValidityRequestSchema,
	SealValidityResultSchema,
	SPEND_SEAL_REQUEST,
	SPEND_WALLET_REFUSALS,
	MAX_ASP_RECORD_BYTES,
	SpendIntentV1Schema,
	WALLET_REFUSALS,
} from "./wallet-schema"

const ok = { ok: true, payload: `0x${"ab".repeat(80)}`, responseKey: `0x${"cd".repeat(16)}` }

describe("wallet schema", () => {
	it("refuses with one closed list, the wallet's own checks in order and the pin's codes in between", () => {
		expect(WALLET_REFUSALS).toEqual([
			"INVALID_REQUEST",
			"PIN_MISSING",
			"L1_UNAVAILABLE",
			"DEPLOYMENT_MISMATCH",
			"CODE_MISMATCH",
			"PCR0_REFUSED",
			"TEE_NOT_REGISTERED",
			"ENC_KEY_INVALID",
			"CONSENT_DENIED",
			"ACCOUNT_NOT_HELD",
			"ACCOUNT_NOT_DEDICATED",
		])
	})

	it("takes a sealed request or one listed code, and nothing beside either", () => {
		expect(SealValidityResultSchema.parse(ok)).toEqual(ok)
		expect(SealValidityResultSchema.parse({ ok: false, refusal: "CONSENT_DENIED" })).toEqual({ ok: false, refusal: "CONSENT_DENIED" })
		const refused = [
			{ ...ok, note: "x" },
			{ ok: false, refusal: "CONSENT_DENIED", detail: "x" },
			{ ok: false, refusal: "EVIDENCE_MISSING" },
			{ ok: false, refusal: "consent_denied" },
			{ ...ok, payload: ok.payload.toUpperCase().replace("0X", "0x") },
			{ ...ok, payload: "0x" },
			{ ...ok, payload: `${ok.payload}a` },
			{ ...ok, responseKey: `0x${"cd".repeat(15)}` },
			{ ...ok, responseKey: `0x${"cd".repeat(17)}` },
			{ ok: true, payload: ok.payload },
			{ ok: "true", payload: ok.payload, responseKey: ok.responseKey },
			{ payload: ok.payload, responseKey: ok.responseKey },
		]
		for (const r of refused) expect(SealValidityResultSchema.safeParse(r).success, JSON.stringify(r)).toBe(false)
	})

	it("adds only its own two methods to a schema, once, and adds neither when another patch holds either name", () => {
		const other = z.function({ input: z.tuple([]), output: z.void() })
		const schema: Record<string, unknown> = { getAccounts: other }
		registerWalletSchema(schema)
		// Frozen: registering again writes nothing.
		registerWalletSchema(Object.freeze(schema))
		expect(schema).toEqual({
			getAccounts: other,
			[SEAL_VALIDITY_REQUEST]: SealValidityRequestSchema,
			[SPEND_SEAL_REQUEST]: SealSpendRequestSchema,
		})
		expect(schema.getAccounts).toBe(other)
		for (const name of [SEAL_VALIDITY_REQUEST, SPEND_SEAL_REQUEST]) {
			const held: Record<string, unknown> = { [name]: other }
			expect(() => registerWalletSchema(held)).toThrow(/another patch/)
			expect(held).toEqual({ [name]: other })
		}
	})

	it("is two methods the SDK validates on both sides once registered", async () => {
		expect(schemaHasMethod(WalletSchema, SEAL_VALIDITY_REQUEST)).toBe(false)
		expect(schemaHasMethod(WalletSchema, SPEND_SEAL_REQUEST)).toBe(false)
		registerWalletSchema(WalletSchema)
		const { wire: spent } = await spendOk()
		for (const [name, answer] of [
			[SEAL_VALIDITY_REQUEST, ok],
			[SPEND_SEAL_REQUEST, spent],
		] as const) {
			expect(schemaHasMethod(WalletSchema, name)).toBe(true)
			const entry = (WalletSchema as unknown as Record<string, typeof SealValidityRequestSchema>)[name]!
			await expect(parseWithOptionals(["{}", "0x01"], getSchemaParameters(entry))).resolves.toEqual(["{}", "0x01"])
			await expect(parseWithOptionals([{}, "0x01"], getSchemaParameters(entry))).rejects.toThrow()
			await expect(getSchemaReturnType(entry).parseAsync(answer)).resolves.toBeDefined()
			await expect(getSchemaReturnType(entry).parseAsync({ ok: false, refusal: "NOT_A_CODE" })).rejects.toThrow()
		}
	})
})

const word = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`
const PAYEE = EthAddress.random().toChecksumString()
const intent = {
	v: 1,
	kind: "ragequit",
	from: AztecAddress.fromBigIntUnsafe(0xa11ce5n).toString(),
	exits: [{ payee: PAYEE, amount: "25", label: word(0x1abe1n) }],
	outputSeed: word(0x5eedn),
}
const withExit = (change: Record<string, unknown>) => ({ ...intent, exits: [{ ...intent.exits[0]!, ...change }] })

/** A wallet's answer to `sealSpendRequest`, as the SDK carries it: `jsonStringify` on one side, JSON on the other. */
async function spendOk() {
	const token = AztecAddress.fromBigIntUnsafe(0x70c3n)
	const args = [token, EthAddress.fromString(PAYEE), 25n, new Fr(0x1abe1n)]
	const hub = AztecAddress.fromBigIntUnsafe(0x4b0bn)
	const tx = await sponsored(
		await callPayload(tokenBridgeHubArtifact, hub, "ragequit", args, [outputSeedCapsule(token, new Fr(0x5eedn))]),
	)
	const answer = { ...ok, anchor: { number: 7, hash: word(0xb10cn) }, tx }
	return { tx, wire: JSON.parse(jsonStringify(answer)) as Record<string, unknown> }
}

describe("sealSpendRequest", () => {
	it("refuses with the seal's codes, then the build's own, and leaves the seal's list as it was", () => {
		expect(SPEND_WALLET_REFUSALS).toEqual([
			...WALLET_REFUSALS,
			"SPEND_NOT_BUILT",
			"SIMULATION_FAILED",
			"SPEND_BUSY",
			"ASP_RECORD_STALE",
			"ASP_RECORD_UNFIT",
			"ASP_RECORD_UNTRUSTED",
			"ASP_LABEL_UNLISTED",
		])
		expect(SealSpendResultSchema.parse({ ok: false, refusal: "SPEND_BUSY" })).toEqual({ ok: false, refusal: "SPEND_BUSY" })
		expect(SealValidityResultSchema.safeParse({ ok: false, refusal: "SPEND_BUSY" }).success).toBe(false)
	})

	it("takes one ragequit of one exit, each word in its one spelling and range", () => {
		const parsed = SpendIntentV1Schema.parse(intent)
		expect(parsed).toEqual({ ...intent, exits: [{ ...intent.exits[0], amount: 25n }] })
		const accepted = [
			withExit({ amount: "1" }),
			withExit({ amount: U128_MAX.toString() }),
			withExit({ payee: PAYEE.toLowerCase() }),
			withExit({ label: word(BN254_P - 1n) }),
			{ ...intent, outputSeed: word(1n) },
			{ ...intent, from: word(BN254_P - 1n) },
		]
		for (const a of accepted) expect(SpendIntentV1Schema.safeParse(a).success, JSON.stringify(a)).toBe(true)
		const refused: unknown[] = [
			{ ...intent, extra: 1 },
			{ ...intent, v: 2 },
			{ ...intent, kind: "exit" },
			{ ...intent, exits: [] },
			{ ...intent, exits: [intent.exits[0], intent.exits[0]] },
			{ ...intent, from: intent.from.toUpperCase().replace("0X", "0x") },
			{ ...intent, from: intent.from.slice(0, -2) },
			{ ...intent, from: word(BN254_P) },
			{ ...intent, outputSeed: word(0n) },
			{ ...intent, outputSeed: word(BN254_P) },
			withExit({ note: "x" }),
			withExit({ payee: PAYEE.slice(0, -2) }),
			withExit({ payee: `0x${"00".repeat(20)}` }),
			withExit({ amount: "0" }),
			withExit({ amount: "025" }),
			withExit({ amount: (U128_MAX + 1n).toString() }),
			withExit({ amount: 25 }),
			withExit({ amount: "2.5" }),
			withExit({ label: word(0n) }),
			withExit({ label: word(BN254_P) }),
			withExit({ label: 0x1abe1 }),
		]
		for (const r of refused) expect(SpendIntentV1Schema.safeParse(r).success, JSON.stringify(r)).toBe(false)
	})

	it("takes one screened transfer, each word in its one spelling and range, and a record up to its bound", () => {
		const transfer = {
			v: 1,
			kind: "screened",
			from: intent.from,
			to: AztecAddress.fromBigIntUnsafe(0xb0bn).toString(),
			amount: "10",
			label: word(0x1abe1n),
			outputSeed: word(0x5eedn),
			record: '{"version":1}',
		}
		expect(SpendIntentV1Schema.parse(transfer)).toEqual({ ...transfer, amount: 10n })
		const accepted = [
			{ ...transfer, amount: U128_MAX.toString() },
			{ ...transfer, record: "x".repeat(MAX_ASP_RECORD_BYTES) },
			{ ...transfer, label: word(BN254_P - 1n) },
		]
		for (const a of accepted) expect(SpendIntentV1Schema.safeParse(a).success, a.amount).toBe(true)
		const refused: unknown[] = [
			{ ...transfer, extra: 1 },
			{ ...transfer, exits: intent.exits },
			{ ...intent, kind: "screened" },
			{ ...transfer, kind: "ragequit" },
			{ ...transfer, to: word(0n) },
			{ ...transfer, to: word(BN254_P) },
			{ ...transfer, label: word(0n) },
			{ ...transfer, amount: "0" },
			{ ...transfer, amount: (U128_MAX + 1n).toString() },
			{ ...transfer, outputSeed: word(0n) },
			{ ...transfer, record: "x".repeat(MAX_ASP_RECORD_BYTES + 1) },
			{ ...transfer, record: { version: 1 } },
		]
		for (const r of refused) expect(SpendIntentV1Schema.safeParse(r).success, JSON.stringify(r).slice(0, 120)).toBe(false)
	})

	it("takes a screened send of 2 to 8 labels and a screened exit of 1 or 2, labels ascending, an exit's sum in range", () => {
		const part = (label: bigint, amount = "10") => ({ label: word(label), amount })
		const parts = (n: number) => Array.from({ length: n }, (_, i) => part(BigInt(i + 1)))
		const labels = {
			v: 1,
			kind: "screened-labels",
			from: intent.from,
			to: AztecAddress.fromBigIntUnsafe(0xb0bn).toString(),
			parts: parts(2),
			outputSeed: word(0x5eedn),
			record: '{"version":1}',
		}
		const { to: _, ...rest } = labels
		const exit = { ...rest, kind: "screened-exit", payee: PAYEE, parts: parts(1) }
		expect(SpendIntentV1Schema.parse(labels)).toEqual({ ...labels, parts: labels.parts.map((p) => ({ ...p, amount: 10n })) })
		const half = (U128_MAX / 2n).toString()
		const accepted = [
			{ ...labels, parts: parts(8) },
			exit,
			{ ...exit, parts: parts(2) },
			{ ...exit, parts: [part(1n, half), part(2n, (U128_MAX - U128_MAX / 2n).toString())] },
			{ ...exit, payee: PAYEE.toLowerCase() },
		]
		for (const a of accepted) expect(SpendIntentV1Schema.safeParse(a).success, JSON.stringify(a)).toBe(true)
		const refused: unknown[] = [
			{ ...labels, parts: parts(1) },
			{ ...labels, parts: parts(9) },
			{ ...labels, parts: [part(2n), part(1n)] },
			{ ...labels, parts: [part(1n), part(1n)] },
			{ ...labels, parts: [part(0n), part(1n)] },
			{ ...labels, parts: [part(1n), part(BN254_P)] },
			{ ...labels, parts: [{ label: "not-hex", amount: "10" }, part(2n)] },
			{ ...labels, parts: [part(1n), { label: 2, amount: "10" }] },
			{ ...exit, parts: [{ label: `0x${"zz".repeat(32)}`, amount: "10" }] },
			{ ...labels, parts: [part(1n), part(2n, "0")] },
			{ ...labels, parts: [part(1n), { ...part(2n), path: [] }] },
			{ ...labels, to: word(0n) },
			{ ...labels, v: 2 },
			{ ...labels, payee: PAYEE },
			{ ...exit, parts: [] },
			{ ...exit, parts: parts(3) },
			{ ...exit, parts: [part(2n), part(1n)] },
			{ ...exit, parts: [part(1n, half), part(2n, (U128_MAX - U128_MAX / 2n + 1n).toString())] },
			{ ...exit, payee: `0x${"00".repeat(20)}` },
			{ ...exit, payee: PAYEE.slice(0, -2) },
			{ ...exit, to: labels.to },
			{ ...exit, kind: "screened-labels" },
			{ ...exit, record: "x".repeat(MAX_ASP_RECORD_BYTES + 1) },
		]
		for (const r of refused) expect(SpendIntentV1Schema.safeParse(r).success, JSON.stringify(r).slice(0, 160)).toBe(false)
	})

	it("takes the sealed request, its anchor and the payload in the SDK's own schema, and nothing beside them", async () => {
		const { tx, wire } = await spendOk()
		const parsed = SealSpendResultSchema.parse(wire)
		expect(parsed.ok && jsonStringify(parsed.tx)).toBe(jsonStringify(tx))
		const anchor = wire.anchor as { number: number; hash: string }
		const refused = [
			{ ...wire, note: "x" },
			{ ...wire, anchor: { ...anchor, note: "x" } },
			{ ...wire, anchor: { ...anchor, number: 0 } },
			{ ...wire, anchor: { ...anchor, number: 1.5 } },
			{ ...wire, anchor: { ...anchor, number: Number.MAX_SAFE_INTEGER + 1 } },
			{ ...wire, anchor: { ...anchor, hash: anchor.hash.slice(0, -2) } },
			{ ...wire, anchor: { ...anchor, hash: word(BN254_P) } },
			{ ...wire, tx: undefined },
			{ ...wire, tx: { ...(wire.tx as object), calls: "x" } },
			{ ...wire, responseKey: `0x${"cd".repeat(15)}` },
			{ ok: false, refusal: "SPEND_BUSY", detail: "x" },
			{ ok: false, refusal: "NOT_A_CODE" },
		]
		for (const r of refused) expect(SealSpendResultSchema.safeParse(r).success, JSON.stringify(r)).toBe(false)
	})
})
