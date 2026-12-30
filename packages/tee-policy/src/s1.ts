/**
 * Finding and authenticating S1: the one validity attestation a transaction publishes for a token, and the key that
 * signed it. The client's builder and the policy share these, so both read a transaction the same way.
 */
import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { keccak256 } from "@aztec-labs/foundation/crypto/keccak"
import { recoverPublicKey } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import type { PrivateLog } from "@aztec-labs/stdlib/logs"
import { decodeValidityLogsV1, validitySiloedTagV1 } from "@pp/bridge-spec/aztec/da"
import { canonicalSignatureV1, signatureVerifiesV1, type ValidityV1, validityDigestV1 } from "@pp/bridge-spec/aztec/validity"

/** What the enclave signs for a validity body the policy passes, reached through this package because the enclave names no other. */
export { VALIDITY_KINDS, type ValidityBodyV1, type ValidityKind, validityDigestV1 } from "@pp/bridge-spec/aztec/validity"

type Hex = `0x${string}`

/** One S1, or why the logs under the token's validity tag are not one. */
export type OneS1 = { s1: ValidityV1 } | { problem: "missing" | "many" | "malformed" }

const decoded = (logs: readonly bigint[][], token: Hex): Promise<ValidityV1 | undefined> =>
	decodeValidityLogsV1(logs, token).catch(() => undefined)

/** How many logs the S1 whose header is `logs[at]` spans: the decoder takes no other length (`1 + chunkCount`). */
const span = (logs: readonly bigint[][], at: number): number => 1 + Number(logs[at]?.[2] ?? 0n)

/** Whether `logs` start with one complete S1 that a second complete S1 follows. */
async function twoComplete(logs: readonly bigint[][], token: Hex): Promise<boolean> {
	const n = span(logs, 0)
	return n < logs.length && !!(await decoded(logs.slice(0, n), token)) && !!(await decoded(logs.slice(n, n + span(logs, n)), token))
}

/**
 * The one S1 a transaction's private logs carry for `token`, in effect order. Logs under the tag that start with two
 * complete S1s are `many`, whatever follows them; anything else under the tag that is not one S1 is `malformed`.
 */
export async function oneS1(privateLogs: readonly Pick<PrivateLog, "getEmittedFields">[], token: Hex): Promise<OneS1> {
	const tag = await validitySiloedTagV1(token)
	const under = privateLogs.map((l) => l.getEmittedFields().map((f) => f.toBigInt())).filter((l) => l[0] === tag)
	if (under.length === 0) return { problem: "missing" }
	const s1 = await decoded(under, token)
	if (s1) return { s1 }
	return { problem: (await twoComplete(under, token)) ? "many" : "malformed" }
}

/** 65 bytes `r ‖ s ‖ v` with `v ∈ {27, 28}`; `recoverPublicKey` refuses a high `s` itself. */
const SIGNATURE = /^0x[0-9a-f]{128}(1b|1c)$/i

/**
 * The key that signed `digest`, 64 bytes `x ‖ y`, and its L1 address. Undefined unless the signature is in the only
 * form the portal's `ECDSA.recover` takes (`v ∈ {27, 28}`, `s ≤ n/2`) and recovers a key: its malleated twin and the
 * 0/1 parity form recover the same key and are refused.
 */
export function canonicalSigner(digest: Hex, signature: Hex): { publicKey: Buffer; address: Hex } | undefined {
	if (!SIGNATURE.test(signature)) return undefined
	try {
		const key = recoverPublicKey(Buffer32.fromString(digest), Signature.fromString(signature)).subarray(1)
		return { publicKey: key, address: `0x${keccak256(key).subarray(12).toString("hex")}` }
	} catch {
		return undefined
	}
}

const KEY = /^0x[0-9a-f]{128}$/i

/**
 * The key S1 publishes, and its L1 address, when S1's signature is canonical (`canonicalSignatureV1`) and verifies
 * under that key by `signatureVerifiesV1`. Nothing is recovered, so `v` is a range-checked byte and nothing more.
 * Discovery has no recovery either and applies the same rule, so the two accept exactly the same signatures.
 */
export function s1Signer(s1: ValidityV1): { publicKey: Buffer; address: Hex } | undefined {
	const rs = canonicalSignatureV1(s1.signature)
	if (rs === undefined || !KEY.test(s1.signerKey)) return undefined
	if (!signatureVerifiesV1(validityDigestV1(s1), rs, s1.signerKey)) return undefined
	const publicKey = Buffer.from(s1.signerKey.slice(2), "hex")
	return { publicKey, address: `0x${keccak256(publicKey).subarray(12).toString("hex")}` }
}
