/**
 * The in-process counterpart of the Nitro enclave, after Oxide's `LocalTeeSigner` (65a5c813). It checks
 * nothing about L2 state and signs whatever exit id it is given; the real enclave proves each exit's transaction
 * against the archive root and derives the exit id from it first.
 */
import { type CosignExitV2, cosignExitDigestV2 } from "@pp/bridge-spec/cosign"
import { sha256 } from "@noble/hashes/sha2"
import { type Address, bytesToHex, concat, type Hex, hexToBytes, isHex, keccak256, slice, stringToHex } from "viem"
import { privateKeyToAccount, sign } from "viem/accounts"

/**
 * Well-known and public by design, like anvil's keys: `sha256("pp.tee-signer.dev-enclave-key.v1") mod (n − 1) + 1`.
 * Only a local chain may register it; a deploy path refuses it elsewhere.
 */
export const DEV_ENCLAVE_KEY: Hex = "0x935f0478bdf532731e729233e07bbb7b63ac7b27f37e5ec8880182a40ada00a1"

/** The 48-byte PCR0 a local `TeeRegistry` pins: `sha384("pp.tee-signer.local-pcr0.v1")`. Never a real image's. */
export const LOCAL_PCR0: Hex = "0x6c46ecfc3b40e750e6c4516eb40b17ef00cb78685849f0e3432a3b7c5bcb8081d1e00e3aec74472dced21dd1a44efba2"

/**
 * The P-256 encryption key a local enclave registers: hashed to the curve, so no one holds its private key, and
 * opening a request sealed to it would take a P-256 discrete logarithm. Try-and-increment over
 * `sha256(tag ‖ counter)` with the tag `pp.tee-signer.dev-enclave-enc-point.v1`: the first `x` whose
 * `x³ − 3x + b` is a square, then the even root.
 */
export const DEV_ENCLAVE_ENC_POINT = {
	x: "0x59d3e03b7ff7de0ef4526411105423eb97db74d78f2778eac462002f5c45d5e3",
	y: "0x952ce3d77f9a66d380cecbfbfbae1fb5a7ad7b414403f405990ec06d62fc836e",
} as const satisfies { x: Hex; y: Hex }

/** `TEERegistrationLib.ATTESTATION_USER_DATA_DOMAIN`: `bytes12("oxide-tee/v1")`, kept from upstream. */
const USER_DATA_DOMAIN: Hex = stringToHex("oxide-tee/v1", { size: 12 })

export type TeeKeys = { pubKeyX: Hex; pubKeyY: Hex; encPubKeyX: Hex; encPubKeyY: Hex }

// viem's `size` rounds an odd nibble count up, so the length is checked on the string.
function exact(v: Hex, bytes: number, name: string): Hex {
	if (!isHex(v, { strict: true }) || v.length !== 2 + 2 * bytes) throw new Error(`${name} is ${bytes} bytes`)
	return v
}

/**
 * The attestation's 32-byte user data, `sha256(domain ‖ pubKeyX ‖ pubKeyY ‖ encPubKeyX ‖ encPubKeyY)` over
 * 140 packed bytes, as `TEERegistrationLib._userDataDigest` recomputes it.
 */
export function attestationUserData(k: TeeKeys): Hex {
	const words = (["pubKeyX", "pubKeyY", "encPubKeyX", "encPubKeyY"] as const).map((n) => exact(k[n], 32, n))
	return bytesToHex(sha256(hexToBytes(concat([USER_DATA_DOMAIN, ...words]))))
}

/**
 * A stand-in attestation document for `MockNitroValidator.setRegistrationPtrs`: PCR0 at byte 0, the user
 * data at byte 48. Its signature is never checked; the registry still checks PCR0, user data and freshness.
 */
export function mockAttestation(k: TeeKeys, pcr0: Hex = LOCAL_PCR0) {
	return { attestationTbs: concat([exact(pcr0, 48, "PCR0"), attestationUserData(k)]), pcr0Start: 0, userDataStart: 48 }
}

export class LocalEnclave {
	readonly address: Address
	readonly keys: TeeKeys
	readonly #privateKey: Hex

	constructor(privateKey: Hex) {
		const account = privateKeyToAccount(exact(privateKey, 32, "privateKey"))
		this.#privateKey = privateKey
		this.address = account.address
		const pub = account.publicKey
		this.keys = {
			pubKeyX: slice(pub, 1, 33),
			pubKeyY: slice(pub, 33, 65),
			encPubKeyX: DEV_ENCLAVE_ENC_POINT.x,
			encPubKeyY: DEV_ENCLAVE_ENC_POINT.y,
		}
		// Guards against drift between viem's address and TEERegistrationLib.teeAddress.
		if (slice(keccak256(concat([this.keys.pubKeyX, this.keys.pubKeyY])), 12) !== this.address.toLowerCase())
			throw new Error("the registry would key this signer under another address")
	}

	/** A 65-byte `r ‖ s ‖ v` signature over the raw cosign v2 digest: RFC 6979, low `s`, `v ∈ {27, 28}`. */
	signExit(c: CosignExitV2): Promise<Hex> {
		return sign({ hash: cosignExitDigestV2(c), privateKey: this.#privateKey, to: "hex" })
	}
}
