import { readFileSync } from "node:fs"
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
	ENCLAVE_SEALED_REFUSALS,
	MAX_ASP_RECORD_BYTES,
	registerWalletSchema,
	SEALED_SEND_REFUSALS,
	SealSpendRequestSchema,
	SealSpendResultSchema,
	SendSealedSpendResultSchema,
	SendSealedSpendSchema,
	SPEND_SEAL_REQUEST,
	SPEND_SEND_MESSAGES,
	SPEND_SEND_SEALED,
	SPEND_WALLET_REFUSALS,
	SpendIntentV1Schema,
	TRANSIENT_SEALED_SEND_REFUSALS,
	WALLET_REFUSALS,
} from "./wallet-schema"

const ok = { ok: true, payload: `0x${"ab".repeat(80)}`, handle: `0x${"cd".repeat(16)}` }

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

	it("takes a sealed spend or one listed code, and nothing beside either", async () => {
		const { wire } = await spendOk()
		expect(SealSpendResultSchema.safeParse(wire).success).toBe(true)
		expect(SealSpendResultSchema.parse({ ok: false, refusal: "CONSENT_DENIED" })).toEqual({ ok: false, refusal: "CONSENT_DENIED" })
		const { payload, handle } = ok
		const refused = [
			{ ...wire, note: "x" },
			{ ok: false, refusal: "CONSENT_DENIED", detail: "x" },
			{ ok: false, refusal: "EVIDENCE_MISSING" },
			{ ok: false, refusal: "consent_denied" },
			{ ...wire, payload: payload.toUpperCase().replace("0X", "0x") },
			{ ...wire, payload: "0x" },
			{ ...wire, payload: `${payload}a` },
			{ ...wire, handle: `0x${"cd".repeat(15)}` },
			{ ...wire, handle: `0x${"cd".repeat(17)}` },
			// The key that opens the enclave's answer never crosses to the page.
			{ ...wire, responseKey: handle },
			{ ok: true, payload, handle },
			{ ...wire, ok: "true" },
		]
		for (const r of refused) expect(SealSpendResultSchema.safeParse(r).success, JSON.stringify(r).slice(0, 120)).toBe(false)
	})

	it("adds only its own methods to a schema, once, and nothing when another patch holds either name", () => {
		const other = z.function({ input: z.tuple([]), output: z.void() })
		const schema: Record<string, unknown> = { getAccounts: other }
		registerWalletSchema(schema)
		// Frozen: registering again writes nothing.
		registerWalletSchema(Object.freeze(schema))
		expect(schema).toEqual({
			getAccounts: other,
			[SPEND_SEAL_REQUEST]: SealSpendRequestSchema,
			[SPEND_SEND_SEALED]: SendSealedSpendSchema,
		})
		expect(schema.getAccounts).toBe(other)
		for (const name of [SPEND_SEAL_REQUEST, SPEND_SEND_SEALED]) {
			const held: Record<string, unknown> = { [name]: other }
			expect(() => registerWalletSchema(held)).toThrow(/another patch/)
			expect(held).toEqual({ [name]: other })
		}
	})

	it("is one method the SDK validates on both sides once registered, and the SDK has no way to seal a page's draft", async () => {
		expect(schemaHasMethod(WalletSchema, SPEND_SEAL_REQUEST)).toBe(false)
		registerWalletSchema(WalletSchema)
		expect(schemaHasMethod(WalletSchema, SPEND_SEAL_REQUEST)).toBe(true)
		expect(schemaHasMethod(WalletSchema, "sealValidityRequest")).toBe(false)
		const entry = (WalletSchema as unknown as Record<string, typeof SealSpendRequestSchema>)[SPEND_SEAL_REQUEST]!
		await expect(parseWithOptionals(["{}", "0x01"], getSchemaParameters(entry))).resolves.toEqual(["{}", "0x01"])
		await expect(parseWithOptionals([{}, "0x01"], getSchemaParameters(entry))).rejects.toThrow()
		await expect(getSchemaReturnType(entry).parseAsync((await spendOk()).wire)).resolves.toBeDefined()
		await expect(getSchemaReturnType(entry).parseAsync({ ok: false, refusal: "NOT_A_CODE" })).rejects.toThrow()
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

describe("sendSealedSpend", () => {
	it("answers a transaction hash or one code: the enclave's, then the wallet's check, then the send's", () => {
		expect(SEALED_SEND_REFUSALS).toEqual([
			...ENCLAVE_SEALED_REFUSALS,
			"ENCLAVE_REFUSED",
			"RESPONSE_MALFORMED",
			"S1_INVALID",
			"SIGNER_UNREGISTERED",
			"SIGNER_NOT_IN_ANCHOR",
			"NODE_INCONSISTENT",
			"L1_UNAVAILABLE",
			"SPEND_UNKNOWN",
			...SPEND_SEND_MESSAGES,
		])
		expect(ENCLAVE_SEALED_REFUSALS.slice(-5)).toEqual(["REQUEST_MALFORMED", "METHOD_REFUSED", "BUSY", "UNAVAILABLE", "CAP_REACHED"])
		const txHash = word(0x7a5n)
		expect(SendSealedSpendResultSchema.parse({ ok: true, txHash })).toEqual({ ok: true, txHash })
		const refused = [
			{ ok: true, txHash, offchainEffects: [] },
			{ ok: true, txHash: txHash.toUpperCase().replace("0X", "0x") },
			{ ok: true, txHash: word(BN254_P) },
			{ ok: false, refusal: "BUSY", detail: "x" },
			{ ok: false, refusal: "Simulation error: x" },
		]
		for (const r of refused) expect(SendSealedSpendResultSchema.safeParse(r).success, JSON.stringify(r)).toBe(false)
	})
})

describe("sealSpendRequest", () => {
	it("refuses with the wallet's codes, then the build's own", () => {
		expect(SPEND_WALLET_REFUSALS).toEqual([
			...WALLET_REFUSALS,
			"SPEND_NOT_BUILT",
			"SIMULATION_FAILED",
			"SPEND_BUSY",
			"SPEND_ENDED",
			"ASP_RECORD_STALE",
			"ASP_RECORD_UNFIT",
			"ASP_RECORD_UNTRUSTED",
			"ASP_LABEL_UNLISTED",
		])
		expect(SealSpendResultSchema.parse({ ok: false, refusal: "SPEND_BUSY" })).toEqual({ ok: false, refusal: "SPEND_BUSY" })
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
			{ ok: false, refusal: "SPEND_BUSY", detail: "x" },
			{ ok: false, refusal: "NOT_A_CODE" },
		]
		for (const r of refused) expect(SealSpendResultSchema.safeParse(r).success, JSON.stringify(r)).toBe(false)
	})
})

describe("WALLET.md's refusal table", () => {
	// Fails if a row names a code its call's list does not hold or names one twice, if a call lacks its one row for every
	// other code, or if the rows that keep the spend are not the transient refusals.
	it("puts each seal and sealed-send refusal in one row, and keeps the spend only for the transient ones", () => {
		const doc = readFileSync(new URL("../WALLET.md", import.meta.url), "utf8")
		const rows = doc
			.split("\n")
			.filter((l) => /^\| (seal|send) \|/.test(l))
			.map((l) => l.split("|").map((c) => c.trim()))
		const codes = (r: string[]) => [...(r[2] ?? "").matchAll(/`([A-Z0-9_]+)`/g)].map((m) => m[1])
		for (const [call, list] of [
			["seal", SPEND_WALLET_REFUSALS],
			["send", SEALED_SEND_REFUSALS],
		] as const) {
			const own = rows.filter((r) => r[1] === call)
			const named = own.flatMap(codes)
			expect(
				named.filter((c) => !(list as readonly string[]).includes(c ?? "")),
				call,
			).toEqual([])
			expect(new Set(named).size, call).toBe(named.length)
			expect(
				own.filter((r) => r[2] === "every other code"),
				call,
			).toHaveLength(1)
		}
		const kept = rows.filter((r) => r[1] === "send" && r[4] === "kept").flatMap(codes)
		expect(kept).toEqual([...TRANSIENT_SEALED_SEND_REFUSALS])
	})
})
