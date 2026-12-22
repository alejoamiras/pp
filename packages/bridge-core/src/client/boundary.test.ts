import { inspect } from "node:util"
import { BN254_P, SpecRangeError } from "@pp/bridge-spec"
import { PoolClientError, type PoolClientErrorCode } from "@pp/pool-client"
import { BaseError, ContractFunctionExecutionError, ContractFunctionRevertedError, type Hex, toHex, UserRejectedRequestError } from "viem"
import { describe, expect, it, vi } from "vitest"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { CLAIM_KEY, foreignError, SIGNATURE } from "../test/client-fakes"
import { guarded, innermostSource, isUserRejection, translate } from "./boundary"
import { BridgeClientError, rebuildError } from "./errors"
import { PolicySignerRefused, SignerUnreachable } from "./policy-signer"
import { SettleRequestError } from "./settle-request"

const MAPPED: Record<PoolClientErrorCode, object> = {
	SIGNATURE_INVALID: { code: "SPEND_MISMATCH", source: "SIGNATURE_INVALID" },
	CHAIN_MISMATCH: { code: "CHAIN_MISMATCH" },
	STATE_ROOT_STALE: { code: "STALE", stale: "STATE_ROOT_STALE" },
	KEYSTORE_ROOT_STALE: { code: "STALE", stale: "KEYSTORE_ROOT_STALE" },
	ASP_ROOT_STALE: { code: "STALE", stale: "ASP_ROOT_STALE" },
	NOTE_NOT_FOUND: { code: "NOTE_NOT_FOUND" },
	NOTE_NOT_APPROVED: { code: "SPEND_MISMATCH", source: "NOTE_NOT_APPROVED" },
	AMOUNT_OUT_OF_RANGE: { code: "SPEND_MISMATCH", source: "AMOUNT_OUT_OF_RANGE" },
	ASSET_MISMATCH: { code: "SPEND_MISMATCH", source: "ASSET_MISMATCH" },
	ARTIFACT_MISMATCH: { code: "SPEND_MISMATCH", source: "ARTIFACT_MISMATCH" },
	SPEND_CHECK_FAILED: { code: "SPEND_MISMATCH", check: "context" },
	NULLIFIER_NOT_FOUND: { code: "NOTE_NOT_FOUND" },
	KEYSTORE_MISMATCH: { code: "DEPLOYMENT_MISMATCH" },
	REGISTERED_TO_OTHER_KEYS: { code: "SPEND_MISMATCH", source: "REGISTERED_TO_OTHER_KEYS" },
	ASSET_NOT_ENABLED: { code: "SPEND_MISMATCH", source: "ASSET_NOT_ENABLED" },
	DEPOSIT_CHECK_FAILED: { code: "SPEND_MISMATCH", source: "DEPOSIT_CHECK_FAILED" },
}

// Values that must never surface: the signature, the claim key, a salt and an opening, in hex and decimal.
const SALT = 0x5a17_5a17_5a17_5a17_5a17n
const OPENING = 0x0be7_0be7_0be7_0be7_0be7n
const KEY_HEX = toHex(CLAIM_KEY)
const SENTINELS = [SIGNATURE, KEY_HEX, toHex(SALT), SALT.toString(), toHex(OPENING), OPENING.toString()].flatMap((s) => [
	s,
	s.replace(/^0x/, ""),
])
const HASH_AB = `0x${"ab".repeat(32)}` as const

function expectClean(views: readonly string[]): void {
	for (const view of views) for (const s of SENTINELS) expect(view.toLowerCase()).not.toContain(s.toLowerCase())
}

const leaky = (): unknown[] => [
	new PoolClientError("SPEND_CHECK_FAILED", `opening ${OPENING} salt ${SALT}`, { check: "change" }),
	new PoolClientError("SIGNATURE_INVALID", `bad ${SIGNATURE}`),
	new SpecRangeError("SecretHashOutOfRange", "secretHash", toHex(SALT)),
	new ContractFunctionExecutionError(new BaseError(`reverted with ${KEY_HEX}`), {
		abi: PROCESSOR_PORTAL_ABI,
		functionName: "bridgeFromPool",
		args: [SALT, OPENING],
	}),
	new ContractFunctionRevertedError({
		abi: PROCESSOR_PORTAL_ABI,
		functionName: "bridgeFromPool",
		data: `0xdeadbeef${SALT.toString(16)}` as Hex,
	}),
	new UserRejectedRequestError(new Error(`user rejected signing ${SIGNATURE}`)),
	new TypeError(`cannot read ${OPENING}`),
	Object.assign(new Error(`rpc ${KEY_HEX}`), { name: `${SIGNATURE}` }),
	// Bare hex that starts with a letter is identifier-shaped.
	Object.assign(new TypeError("x"), { name: toHex(OPENING).slice(2) }),
	`thrown string ${SALT}`,
	// A caller's callback can throw the client's own error type, decorated.
	Object.assign(new BridgeClientError("UNCERTAIN"), { cause: new Error(`salt ${SALT}`), opening: OPENING, message: `${KEY_HEX}` }),
	new BridgeClientError("RPC_FAILED", { source: "x", extra: SIGNATURE } as never),
]

describe("error boundary", () => {
	it.each(Object.entries(MAPPED))("maps pool-client's %s", (code, expected) => {
		const e = new PoolClientError(code as PoolClientErrorCode, "x", code === "SPEND_CHECK_FAILED" ? { check: "context" } : {})
		expect(translate(e)).toMatchObject(expected)
	})

	it("keeps no sentinel in any translated error, its JSON, its inspection, or the console", async () => {
		const out: string[] = []
		const capture = (...a: unknown[]) => void out.push(a.map((x) => (typeof x === "string" ? x : inspect(x, { depth: 10 }))).join(" "))
		const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(capture))
		const translated = await Promise.all(leaky().map((thrown) => guarded(() => Promise.reject(thrown)).catch((x: unknown) => x)))
		for (const e of translated) console.error(e)
		for (const s of spies) s.mockRestore()
		for (const e of translated) {
			expectClean([String(e), JSON.stringify(e), inspect(e, { depth: 10, showHidden: true }), (e as Error).stack ?? ""])
			expect(e).not.toHaveProperty("cause")
		}
		expectClean(out)
	})

	it("reads a revert by shape from an error another copy of viem built, names only the client's contract errors, and ends on a cyclic chain", () => {
		const reverted = (errorName: string) =>
			foreignError(["ContractFunctionExecutionError"], ["ContractFunctionRevertedError", { data: { errorName } }])
		expect(reverted("ExceedsReserve")).not.toBeInstanceOf(BaseError)
		expect(translate(reverted("ExceedsReserve"))).toMatchObject({ code: "SIMULATION_REVERTED", revert: "ExceedsReserve" })
		const forged = translate(reverted("PrivateOpening_12345"))
		expect([forged.code, forged.revert]).toEqual(["SIMULATION_REVERTED", undefined])
		const callable = foreignError(["ContractFunctionRevertedError", { data: Object.assign(() => {}, { errorName: "ExceedsReserve" }) }])
		expect(translate(callable).revert).toBeUndefined()
		const cyclic = foreignError(["TransactionExecutionError"])
		Object.assign(cyclic, { cause: cyclic })
		expect([isUserRejection(cyclic), translate(cyclic).code]).toEqual([false, "RPC_FAILED"])
	})

	it("names an unknown error by its `name` before its class, which a minifier renames; a bare Error names nothing", () => {
		class XE extends Error {
			constructor() {
				super("x")
				this.name = "ProofGenerationFailed"
			}
		}
		class Unnamed extends Error {}
		const named = [new XE(), new Unnamed(), new Error("x")].map((e) => translate(e)).map((t) => [t.code, t.source])
		expect(named).toEqual([
			["RPC_FAILED", "ProofGenerationFailed"],
			["RPC_FAILED", "Unnamed"],
			["RPC_FAILED", undefined],
		])
	})

	it("takes a kind only from an identifier that is not a bare hex run, and from a class only through a function", () => {
		const named = (name: unknown) => translate(Object.assign(new Error("x"), { name })).source
		expect(named("has space")).toBeUndefined()
		expect(named(["Abc"])).toBeUndefined()
		expect(named("abcdef0123456789")).toBeUndefined()
		expect(named("Fail0123456789abcdef")).toBe("Fail0123456789abcdef")
		expect(named("abcdef0123456789Zz")).toBe("abcdef0123456789Zz")
		expect(innermostSource({ constructor: { name: "Forged" } })).toEqual({})
		expect(translate("thrown string").source).toBeUndefined()
	})

	it("reads at most 32 links of a cause chain", () => {
		const links = Array.from({ length: 33 }, (_, i) => Object.assign(new Error("x"), { name: `N${i}` }))
		for (let i = 0; i < 32; i++) Object.assign(links[i]!, { cause: links[i + 1] })
		expect(innermostSource(links[0])).toEqual({ source: "N31" })
	})

	it("names a revert only by a contract error, and a lower code only when it is an identifier", () => {
		const reverted = foreignError(["ContractFunctionRevertedError", { data: { errorName: "bridgeFromPool" } }])
		expect([translate(reverted).code, translate(reverted).revert]).toEqual(["SIMULATION_REVERTED", undefined])
		expect(translate(new PoolClientError("BRAND_NEW" as never, "x"))).toMatchObject({ code: "RPC_FAILED", source: "BRAND_NEW" })
		expect(translate(new PoolClientError("brand new" as never, "x"))).toMatchObject({ code: "RPC_FAILED", source: "PoolClientError" })
		expect(translate(new SpecRangeError("bad code" as never, "f"))).toMatchObject({ code: "SPEND_MISMATCH", source: "SpecRangeError" })
	})

	it("carries a policy signer's refusal code as the source, so the page can say it in plain words", () => {
		expect(translate(new PolicySignerRefused("CAP_REACHED"))).toMatchObject({ code: "RPC_FAILED", source: "CAP_REACHED" })
		expect(translate(new PolicySignerRefused("not an identifier"))).toMatchObject({ code: "RPC_FAILED", source: "PolicySignerRefused" })
		expect(translate(new SignerUnreachable())).toMatchObject({ code: "RPC_FAILED", source: "SignerUnreachable" })
	})

	it("carries a settle request's failure code as the source, and only a code of its list", () => {
		expect(translate(new SettleRequestError("S1_MISSING"))).toMatchObject({ code: "RPC_FAILED", source: "S1_MISSING" })
		expect(translate(new SettleRequestError("BRAND_NEW" as never))).toMatchObject({ code: "RPC_FAILED", source: "SettleRequestError" })
	})

	it("refuses detail values outside each field's allowed set, and translate still never throws", () => {
		expect(() => new BridgeClientError("REVERTED", { l1TxHash: "0x12" as Hex })).toThrow(TypeError)
		expect(() => new BridgeClientError("REVERTED", { l1TxHash: `0x${"1".repeat(65)}` })).toThrow(TypeError)
		expect(() => new BridgeClientError("SPEND_MISMATCH", { check: "opening" as never })).toThrow(TypeError)
		expect(() => new BridgeClientError("NOPE" as never)).toThrow(TypeError)
		const forged = Object.assign(new BridgeClientError("UNCERTAIN"), { code: "NOPE", l1TxHash: `${SALT}` })
		expect(translate(forged)).toMatchObject({ code: "RPC_FAILED", source: "BridgeClientError" })
		const unknownCheck = new PoolClientError("SPEND_CHECK_FAILED", "x", { check: "brandNew" as never })
		expect(translate(unknownCheck)).toMatchObject({ code: "SPEND_MISMATCH", source: "SPEND_CHECK_FAILED" })
	})

	it("carries a nullifier below the field modulus as a hidden field; no printed view shows its value", () => {
		for (const n of [0n, BN254_P - 1n, 0x1d2c3b4a5968776655443322110f9e8d7c6b5a4n]) {
			const own = new BridgeClientError("MINED_UNREAD", { l1TxHash: HASH_AB, nullifier: n })
			for (const r of [own, translate(own)]) expectHiddenNullifier(r, n)
		}
		for (const r of [new BridgeClientError("MINED_UNREAD", { l1TxHash: HASH_AB }), translate(new BridgeClientError("UNCERTAIN"))])
			expect(Object.hasOwn(r, "nullifier")).toBe(false)
		for (const bad of [BN254_P, -1n, 1, "0x01", null])
			expect(() => new BridgeClientError("UNCERTAIN", { nullifier: bad as never })).toThrow(TypeError)
	})

	it("reads each detail field once, so the value kept is the value checked", () => {
		let reads = 0
		const shifting = {
			get nullifier() {
				reads++
				return reads === 1 ? 1n : -1n
			},
		}
		const e = new BridgeClientError("UNCERTAIN", shifting as never)
		expect([reads, e.nullifier]).toEqual([1, 1n])
	})

	it("checks the code, then each field as it is read, so nothing after a refused value is read", () => {
		let reads = 0
		const later = {
			check: "opening",
			get nullifier() {
				reads++
				throw new Error(`${SALT}`)
			},
		}
		expect(() => new BridgeClientError("UNCERTAIN", later as never)).toThrow(TypeError)
		expect(
			() =>
				new BridgeClientError(
					"NOPE" as never,
					{
						get check() {
							reads++
							return "shape"
						},
					} as never,
				),
		).toThrow(TypeError)
		expect(reads).toBe(0)
	})

	it("rebuilds an error whose field throws when read as the client's own failure, never the thrown value", () => {
		const trapped = Object.defineProperty(new BridgeClientError("UNCERTAIN"), "nullifier", {
			get() {
				throw new Error(`${SALT}`)
			},
		})
		expect(rebuildError(trapped)).toMatchObject({ code: "RPC_FAILED", source: "BridgeClientError" })
	})
})

/** `r` holds `n` as a non-enumerable field that its message, JSON, default inspection and stack never print. */
function expectHiddenNullifier(r: BridgeClientError, n: bigint): void {
	expect([r.nullifier, r.message]).toEqual([n, `MINED_UNREAD (l1TxHash=${HASH_AB})`])
	expect(Object.getOwnPropertyDescriptor(r, "nullifier")).toMatchObject({ value: n, enumerable: false, writable: false })
	expect([Object.keys(r), Object.keys(JSON.parse(JSON.stringify(r)))].flat()).not.toContain("nullifier")
	// 0n prints as a digit every stack holds; the checks above cover it.
	if (n === 0n) return
	const views = [String(r), JSON.stringify(r), inspect(r, { depth: 10 }), r.stack ?? ""].join("\n").toLowerCase()
	for (const form of [n.toString(), n.toString(16), n.toString(16).padStart(64, "0")]) expect(views).not.toContain(form)
}
