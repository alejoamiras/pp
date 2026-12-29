import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import { TEE_PIN_REFUSALS, type TeePinResult } from "@pp/bridge-core/tee-pin"
import { SealValidityResultSchema, type WalletRefusal } from "@pp/bridge-core/wallet-schema"
import { syntheticValidityDraft } from "@pp/tee-policy/fixtures/synthetic"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import type { Hex } from "viem"
import { beforeAll, describe, expect, it } from "vitest"
import { VALIDITY_REQUEST_BUCKETS } from "@pp/tee-seal"
import { BridgeKeys, type SealValidityDeps, sealValidity } from "./seal-validity"

const TEE = "0x00000000000000000000000000000000000000e1"
const word = (b: string) => `0x${b.repeat(32)}` as Hex
const KEY: TeePinResult = { ok: true, encKey: { x: word("11"), y: word("22") }, at: { number: 7n, hash: word("33") }, local: true }
const PIN = {
	deployment: { chainId: 31337, factory: TEE, portal: TEE, asset: TEE, hub: word("01"), poolVault: TEE },
	pin: { teeRegistry: TEE, pcr0Hash: word("02"), teeL2Recipient: word("03") },
	l1Rpc: "http://127.0.0.1:8545",
} as const

let owner: CompleteAddress
let draft: Record<string, unknown>
const secretKey = new Fr(5n)
beforeAll(async () => {
	owner = await CompleteAddress.random()
	draft = await syntheticValidityDraft(owner)
})

/** A wallet whose every step answers as given and logs each call it gets, in order. */
function wallet(
	over: Partial<{
		pin: SealValidityDeps["pin"]
		key: TeePinResult
		consent: boolean
		held: string[]
		dedicated: boolean
		keys: BridgeKeys
	}> = {},
) {
	const calls: string[] = []
	const sealed: { recipient?: { x: Uint8Array; y: Uint8Array }; plaintext?: string } = {}
	const keys = over.keys ?? new BridgeKeys()
	if (!over.keys) keys.keep(owner.address.toString(), secretKey, over.dedicated ?? true)
	const deps: SealValidityDeps = {
		pin: "pin" in over ? (over.pin ?? null) : PIN,
		endpoints: async () => {
			calls.push("endpoints")
			return { rollup: TEE, inbox: TEE, outbox: TEE, rollupVersion: 1n }
		},
		readPin: async (i, tee) => {
			calls.push(`readPin ${tee} ${i.endpoints.rollupVersion}`)
			return over.key ?? KEY
		},
		consent: async (c) => {
			calls.push(`consent ${c.accounts.join(",")} ${c.tee} ${c.operation}`)
			return over.consent ?? true
		},
		held: async () => {
			calls.push("held")
			return over.held ?? [owner.address.toString()]
		},
		nhkOf: (a) => {
			calls.push("nhkOf")
			return keys.nhkOf(a)
		},
		seal: async (recipient, plaintext) => {
			calls.push("seal")
			Object.assign(sealed, { recipient, plaintext: new TextDecoder().decode(plaintext) })
			return { payload: new Uint8Array([0xab, 0xcd]), responseKey: new Uint8Array(16).fill(0xef) }
		},
	}
	return { deps, calls, sealed }
}

const refusal = (code: WalletRefusal) => ({ ok: false, refusal: code })
const text = () => JSON.stringify(draft)

describe("sealValidity", () => {
	it("fills each spend's nhkM after consent and seals the whole request to the registered key", async () => {
		const w = wallet()
		const result = await sealValidity(text(), TEE, w.deps)
		expect(SealValidityResultSchema.parse(result)).toEqual({ ok: true, payload: "0xabcd", responseKey: `0x${"ef".repeat(16)}` })
		expect(w.calls).toEqual(["endpoints", `readPin ${TEE} 1`, `consent ${owner.address} ${TEE} signValidity`, "held", "nhkOf", "seal"])
		expect(w.sealed.recipient).toEqual({ x: new Uint8Array(32).fill(0x11), y: new Uint8Array(32).fill(0x22) })
		// Padded to the floor bucket, as every sealed validity request is.
		expect(w.sealed.plaintext).toHaveLength(VALIDITY_REQUEST_BUCKETS[0] as number)
		const inner = JSON.parse(w.sealed.plaintext!)
		expect(Object.keys(inner)).toEqual(["method", "params"])
		expect(inner.method).toBe("signValidity")
		const request = await ValidityRequestV1Schema.parseAsync(inner.params)
		expect(request.spends.map((s) => s.binder.nhkM.toString())).toEqual([deriveMasterNullifierHidingSecretKey(secretKey).toString()])
	})

	it("seals each owner's own nhkM in a request of several spends and owners, and nothing if one owner is not dedicated", async () => {
		const other = await CompleteAddress.random()
		const otherSecret = new Fr(6n)
		const [a] = draft.spends as Record<string, unknown>[]
		const [b] = (await syntheticValidityDraft(other)).spends as Record<string, unknown>[]
		const several = JSON.stringify({ ...draft, spends: [a, { ...b, label: word("03") }, { ...a, label: word("04") }] })
		const keys = new BridgeKeys()
		keys.keep(owner.address.toString(), secretKey, true)
		keys.keep(other.address.toString(), otherSecret, true)
		const held = [owner.address.toString(), other.address.toString()]
		const w = wallet({ keys, held })
		expect((await sealValidity(several, TEE, w.deps)).ok).toBe(true)
		expect(w.calls).toContain(`consent ${owner.address},${other.address} ${TEE} signValidity`)
		const sealed = await ValidityRequestV1Schema.parseAsync(JSON.parse(w.sealed.plaintext!).params)
		const nhk = (k: Fr) => deriveMasterNullifierHidingSecretKey(k).toString()
		expect(sealed.spends.map((s) => s.binder.nhkM.toString())).toEqual([nhk(secretKey), nhk(otherSecret), nhk(secretKey)])
		const drafted = await ValidityRequestV1Schema.parseAsync({
			...JSON.parse(several),
			spends: sealed.spends.map((s, i) => ({ ...JSON.parse(several).spends[i], binder: JSON.parse(jsonStringify(s.binder)) })),
		})
		expect(jsonStringify(sealed)).toBe(jsonStringify(drafted))
		// The wallet adds each spend's binder and nothing else: every other word, `s1Anchor`'s path included, is the draft's.
		// A hashed SDK header serializes its cached hash promise as `_cachedHash: {}`; the wallet's re-parsed headers have none.
		const words = (json: string) => JSON.parse(json, (k, v) => (k === "_cachedHash" ? undefined : v))
		const { spends: sealedSpends, ...sealedRest } = words(JSON.stringify(JSON.parse(w.sealed.plaintext!).params))
		const { spends: draftSpends, ...draftRest } = words(several)
		expect(sealedRest).toEqual(draftRest)
		expect(sealedSpends.map(({ binder: _, ...s }: Record<string, unknown>) => s)).toEqual(draftSpends)

		const half = new BridgeKeys()
		half.keep(owner.address.toString(), secretKey, true)
		half.keep(other.address.toString(), otherSecret, false)
		const refused = wallet({ keys: half, held })
		await expect(sealValidity(several, TEE, refused.deps)).resolves.toEqual(refusal("ACCOUNT_NOT_DEDICATED"))
		expect(refused.calls).not.toContain("seal")
	})

	it("refuses a draft that is not a request without binders, or an enclave that is not an address, before anything else", async () => {
		const spends = draft.spends as Record<string, unknown>[]
		const drafts = [
			"not json",
			"[]",
			"null",
			"42",
			JSON.stringify({ ...draft, spends: undefined }),
			JSON.stringify({ ...draft, spends: spends.map((s) => ({ ...s, binder: { kind: "masterNhk", nhkM: word("00") } })) }),
			JSON.stringify({ ...draft, spends: spends.map((s) => ({ ...s, binder: null })) }),
			JSON.stringify({ ...draft, spends: [null] }),
			JSON.stringify({ ...draft, anchor: undefined }),
			JSON.stringify({
				...draft,
				spends: spends.map((s) => ({ ...s, creation: { ...(s.creation as object), s1Anchor: undefined } })),
			}),
			// A field element at or above the modulus makes the schema's parser throw rather than report an issue.
			JSON.stringify({ ...draft, spends: spends.map((s) => ({ ...s, label: word("ff") })) }),
		]
		for (const d of drafts) {
			const w = wallet({ pin: null })
			await expect(sealValidity(d, TEE, w.deps), d.slice(0, 40)).resolves.toEqual(refusal("INVALID_REQUEST"))
			expect(w.calls).toEqual([])
		}
		for (const tee of ["", "0x01", `${TEE}00`, TEE.slice(2)]) {
			const w = wallet({ pin: null })
			await expect(sealValidity(text(), tee, w.deps)).resolves.toEqual(refusal("INVALID_REQUEST"))
			expect(w.calls).toEqual([])
		}
	})

	it("refuses without a pin, then on the pin's own refusal, before asking for consent", async () => {
		const w = wallet({ pin: null })
		await expect(sealValidity(text(), TEE, w.deps)).resolves.toEqual(refusal("PIN_MISSING"))
		expect(w.calls).toEqual([])
		for (const code of TEE_PIN_REFUSALS) {
			const r = wallet({ key: { ok: false, refusal: code } })
			await expect(sealValidity(text(), TEE, r.deps)).resolves.toEqual(refusal(code))
			expect(r.calls).toEqual(["endpoints", `readPin ${TEE} 1`])
		}
	})

	it("reads no account before consent, and seals nothing for an account it does not hold or did not import for the bridge", async () => {
		const denied = wallet({ consent: false, held: [], dedicated: false })
		await expect(sealValidity(text(), TEE, denied.deps)).resolves.toEqual(refusal("CONSENT_DENIED"))
		expect(denied.calls).toEqual(["endpoints", `readPin ${TEE} 1`, `consent ${owner.address} ${TEE} signValidity`])
		const notHeld = wallet({ held: [] })
		await expect(sealValidity(text(), TEE, notHeld.deps)).resolves.toEqual(refusal("ACCOUNT_NOT_HELD"))
		expect(notHeld.calls.at(-1)).toBe("held")
		const notDedicated = wallet({ dedicated: false })
		await expect(sealValidity(text(), TEE, notDedicated.deps)).resolves.toEqual(refusal("ACCOUNT_NOT_DEDICATED"))
		expect(notDedicated.calls).not.toContain("seal")
	})

	it("fails the call, rather than refusing, when the node cannot give the rollup's endpoints", async () => {
		const w = wallet()
		w.deps.endpoints = () => Promise.reject(new Error("node down"))
		await expect(sealValidity(text(), TEE, w.deps)).rejects.toThrow("node down")
	})

	it("keeps an nhkM only for an account imported for the bridge", () => {
		const keys = new BridgeKeys()
		keys.keep("a", secretKey, false)
		keys.keep("b", secretKey, true)
		keys.keep("c", secretKey, "true" as unknown as boolean)
		expect(keys.nhkOf("a")).toBeUndefined()
		expect(keys.nhkOf("c")).toBeUndefined()
		expect(keys.nhkOf("b")?.equals(deriveMasterNullifierHidingSecretKey(secretKey))).toBe(true)
		expect(JSON.stringify(keys)).toBe("{}")
		expect(Object.keys(keys)).toEqual([])
	})
})
