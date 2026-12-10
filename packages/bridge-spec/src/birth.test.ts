import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { describe, expect, it } from "vitest"
import {
	birthId,
	birthLabel,
	birthNullifier,
	DOM_SEP__PP_BIRTH_ID,
	DOM_SEP__PP_BIRTH_LABEL,
	DOM_SEP__PP_BIRTH_NULLIFIER,
	DOM_SEP__PP_REQUEST_COMPLETION,
	DOM_SEP__PP_REQUEST_EPHEMERAL,
	DOM_SEP__PP_REQUEST_KEY,
	DOM_SEP__PP_REQUEST_LABEL,
	DOM_SEP__PP_REQUEST_NULLIFIER,
	DOM_SEP__PP_REQUEST_SEALED_VALIDITY,
	DOM_SEP__PP_REQUEST_SECRET,
	DOM_SEP__PP_REQUEST_VALIDITY,
	requestCompletion,
	requestEphemeralNullifier,
	requestKeyHash,
	requestLabel,
	requestNullifier,
	requestSealedValidity,
	requestSecret,
	requestValidity,
	siloedBirthNullifier,
	siloedRequestCompletion,
	siloedRequestNullifier,
	siloedRequestValidity,
} from "./birth"
import { BN254_P, SpecRangeError, U128_MAX } from "./fields"
import { tagWord } from "./tags"

const token = AztecAddress.fromBigIntUnsafe(0x7001n)
const owner = AztecAddress.fromBigIntUnsafe(0x0e01n)
const birthSecret = 0x5ec0n

const reject = (f: () => unknown) => {
	try {
		f()
	} catch (e) {
		if (e instanceof SpecRangeError) return e
		throw e
	}
	throw new Error("no error")
}

describe("birth hashes", () => {
	it("the separators are the ASCII words pbl1, pbn1, pbi1", () => {
		expect([DOM_SEP__PP_BIRTH_LABEL, DOM_SEP__PP_BIRTH_NULLIFIER, DOM_SEP__PP_BIRTH_ID].map(BigInt)).toEqual(
			["pbl1", "pbn1", "pbi1"].map(tagWord),
		)
	})

	// Frozen: the Noir `pp_hash::birth` tests and the shared vectors pin the same values.
	it("pins label′, the inner and siloed nullifiers and birth_id", async () => {
		const label = birthLabel({ token, owner, amount: 1_000_000n, birthSecret })
		expect(label).toBe(0x1dbf894b632234f02d6cd78fe19f8c444b803861174b337c408a4f7928831d18n)
		expect(birthNullifier({ owner, birthSecret })).toBe(0x74a84c1a9e6c8067e55ed0f2f9dae9add95e290f670240d3c1948a77097ae36n)
		expect(await siloedBirthNullifier({ token, owner, birthSecret })).toBe(
			0x21cb9b4a4aa712a1146e4ae2fcee22c3a026478a38765180970396ab564bbbe9n,
		)
		expect(birthId({ label, birthSecret })).toBe(0x11bac41f6aee342ca7df5b45f6ee20ac2fca368a1c982b10d818ba4ab586726bn)
	})

	it("each input moves label′", () => {
		const base = birthLabel({ token, owner, amount: 1n, birthSecret })
		const other = AztecAddress.fromBigIntUnsafe(0x9n)
		for (const changed of [{ token: other }, { owner: other }, { amount: 2n }, { birthSecret: birthSecret + 1n }]) {
			expect(birthLabel({ token, owner, amount: 1n, birthSecret, ...changed })).not.toBe(base)
		}
	})

	it("refuses an amount above u128 and a label ≥ p", () => {
		expect(reject(() => birthLabel({ token, owner, amount: U128_MAX + 1n, birthSecret })).code).toBe("AmountOutOfRange")
		expect(reject(() => birthId({ label: BN254_P, birthSecret })).code).toBe("FieldOutOfRange")
	})

	it("a birth secret ≥ p is refused without echoing it", () => {
		const secret = BN254_P + 0x5ec4e7n
		for (const f of [() => birthNullifier({ owner, birthSecret: secret }), () => birthId({ label: 1n, birthSecret: secret })]) {
			const err = reject(f)
			expect([err.code, err.value]).toEqual(["FieldOutOfRange", undefined])
			for (const text of [err.message, JSON.stringify(err)]) {
				expect(text).not.toContain(secret.toString())
				expect(text).not.toContain(secret.toString(16))
			}
		}
	})
})

describe("request hashes", () => {
	const intake = AztecAddress.fromBigIntUnsafe(0x1a7an)
	const commitment = 0xc0ffeen

	it("the separators are the ASCII words prl1, prn1, prk1, prv1, prc1", () => {
		const seps = [
			DOM_SEP__PP_REQUEST_LABEL,
			DOM_SEP__PP_REQUEST_NULLIFIER,
			DOM_SEP__PP_REQUEST_KEY,
			DOM_SEP__PP_REQUEST_VALIDITY,
			DOM_SEP__PP_REQUEST_COMPLETION,
		]
		expect(seps.map(BigInt)).toEqual(["prl1", "prn1", "prk1", "prv1", "prc1"].map(tagWord))
	})

	// Frozen: the shared vectors bind the same functions to Noir `pp_hash::birth`.
	it("pins the label, the key hash and the inner and siloed nullifiers", async () => {
		const keyHash = requestKeyHash({ key: 0x6e7n })
		expect(requestLabel({ token, birthSecret })).toBe(0x1bf17143bb07bd15e3a539d220e453820ecfdb8a584177ab58d3a030c708b75cn)
		expect(requestNullifier({ birthSecret })).toBe(0x1885b6b113726ac792521dc3512ec0a7e40ead84c74d5d4724feac38208e69a5n)
		expect(await siloedRequestNullifier({ token, birthSecret })).toBe(
			0x25d371e670c89ccf535b368aaea5f2e008f0a2f9638327e3aa3c529d750fca23n,
		)
		expect(keyHash).toBe(0x19f58da696965443c2feb3f29b9641135c0088b3c927eef1f55563d385f0a2bbn)
		expect(requestValidity({ commitment, keyHash, intake })).toBe(0x23b21b064896ee7d5d1a997f6787d31e98d637be86e04c7834dcb9e1dd2f2cd4n)
		expect(await siloedRequestValidity({ token, commitment, keyHash, intake })).toBe(
			0x89707a3a2e883c530895dcf6d1e384eb57e6f256e202cf254b8630d9434ea23n,
		)
		expect(requestCompletion({ commitment })).toBe(0xa111ebff700f72dc23fb0b7bf537ba6b363f1f4898a9d87f7622b4c1f378592n)
		expect(await siloedRequestCompletion({ token, commitment })).toBe(
			0x398af58c373798ebe198fa1e36499ba9fffe805ab37aa341488a6ee74fff198n,
		)
	})

	it("each input moves the validity nullifier", () => {
		const base = requestValidity({ commitment, keyHash: 1n, intake })
		const other = AztecAddress.fromBigIntUnsafe(0x9n)
		for (const changed of [{ commitment: commitment + 1n }, { keyHash: 2n }, { intake: other }]) {
			expect(requestValidity({ commitment, keyHash: 1n, intake, ...changed })).not.toBe(base)
		}
	})

	it("a key, key hash or birth secret ≥ p is refused without echoing it", () => {
		const secret = BN254_P + 0x6e7n
		for (const f of [
			() => requestKeyHash({ key: secret }),
			() => requestValidity({ commitment, keyHash: secret, intake }),
			() => requestLabel({ token, birthSecret: secret }),
		]) {
			const err = reject(f)
			expect([err.code, err.value]).toEqual(["FieldOutOfRange", undefined])
			for (const text of [err.message, JSON.stringify(err)]) {
				expect(text).not.toContain(secret.toString())
				expect(text).not.toContain(secret.toString(16))
			}
		}
	})
})

describe("sealed request hashes", () => {
	const intake = AztecAddress.fromBigIntUnsafe(0x1a7an)
	const commitment = 0xc0ffeen

	it("the separators are the ASCII words prs1, prv2, pre1, distinct from every request and birth separator", () => {
		const sealed = [DOM_SEP__PP_REQUEST_SECRET, DOM_SEP__PP_REQUEST_SEALED_VALIDITY, DOM_SEP__PP_REQUEST_EPHEMERAL]
		expect(sealed.map(BigInt)).toEqual(["prs1", "prv2", "pre1"].map(tagWord))
		const all = [
			...sealed,
			DOM_SEP__PP_REQUEST_LABEL,
			DOM_SEP__PP_REQUEST_NULLIFIER,
			DOM_SEP__PP_REQUEST_KEY,
			DOM_SEP__PP_REQUEST_VALIDITY,
			DOM_SEP__PP_REQUEST_COMPLETION,
			DOM_SEP__PP_BIRTH_LABEL,
			DOM_SEP__PP_BIRTH_NULLIFIER,
			DOM_SEP__PP_BIRTH_ID,
		]
		expect(new Set(all).size).toBe(all.length)
	})

	it("each input moves the sealed validity nullifier", () => {
		const base = requestSealedValidity({ commitment, keyHash: 1n, intake, ephX: 7n })
		const other = AztecAddress.fromBigIntUnsafe(0x9n)
		for (const changed of [{ commitment: commitment + 1n }, { keyHash: 2n }, { intake: other }, { ephX: 8n }]) {
			expect(requestSealedValidity({ commitment, keyHash: 1n, intake, ephX: 7n, ...changed })).not.toBe(base)
		}
		expect(requestEphemeralNullifier({ ephX: 7n })).not.toBe(requestEphemeralNullifier({ ephX: 8n }))
	})

	it("a shared secret ≥ p is refused without echoing it", () => {
		const shared = BN254_P + 0x6e7n
		const err = reject(() => requestSecret({ shared }))
		expect([err.code, err.value]).toEqual(["FieldOutOfRange", undefined])
		for (const text of [err.message, JSON.stringify(err)]) {
			expect(text).not.toContain(shared.toString())
			expect(text).not.toContain(shared.toString(16))
		}
	})
})
