// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/oxide-lib-tee/src/attestation/user_data.ts.
// Changed: file name, imports and formatting; our domain tag; the domain is a parameter, as in our library.

// TS mirror of `TEERegistrationLib._userDataDigest` in `contracts/bridge/evm/src/tee/TEERegistrationLib.sol`.
import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { sha256 } from "@aztec-labs/foundation/crypto/sha256"
import { zodFor } from "@aztec-labs/foundation/schemas"
import { isHex } from "@aztec-labs/foundation/string"

import { z } from "zod"

/// 12 bytes ASCII. Must match `TEERegistrationLib.ATTESTATION_USER_DATA_DOMAIN`.
export const ATTESTATION_USER_DATA_DOMAIN = Buffer.from("pp.bridge.v1", "ascii")

export interface UserData {
	/** Secp256k1 pubkey X coordinate (32 bytes BE). */
	publicKeyX: Buffer32
	/** Secp256k1 pubkey Y coordinate (32 bytes BE). */
	publicKeyY: Buffer32
	/** P-256 encryption pubkey X coordinate (32 bytes BE). */
	encPubKeyX: Buffer32
	/** P-256 encryption pubkey Y coordinate (32 bytes BE). */
	encPubKeyY: Buffer32
}

export function serializeUserData(userData: UserData, domain: Buffer = ATTESTATION_USER_DATA_DOMAIN): Buffer {
	return Buffer.concat([
		domain,
		userData.publicKeyX.toBuffer(),
		userData.publicKeyY.toBuffer(),
		userData.encPubKeyX.toBuffer(),
		userData.encPubKeyY.toBuffer(),
	])
}

/**
 * The SHA-256 commitment the enclave publishes as its attestation's `user_data`, which `TeeRegistry` recomputes from
 * the registered keys. `domain` is 12 bytes; only a test passes another than the deployed one.
 */
export function computeAttestationUserData(userData: UserData, domain: Buffer = ATTESTATION_USER_DATA_DOMAIN): Buffer {
	return sha256(serializeUserData(userData, domain))
}

// TODO(alvaro): `schemas.Buffer32` upstream is `z.string().transform(Buffer32.fromString)`. `Buffer32.fromString`
// reads `this.SIZE`, so zod calling it unbound as `effect.transform(...)` makes `this` the effect
// descriptor and the length check always blows up with "Expected NaN characters long". Wrap the
// static call in an arrow so the class context is preserved. Drop this and use `schemas.Buffer32`
// once upstream switches to `Buffer32.SIZE` (or a bound reference).
const buffer32Schema = z
	.string()
	.refine(isHex, "Not a valid hex string")
	.transform((s) => Buffer32.fromString(s))

export const userDataSchema = zodFor<UserData>()(
	z.object({
		publicKeyX: buffer32Schema,
		publicKeyY: buffer32Schema,
		encPubKeyX: buffer32Schema,
		encPubKeyY: buffer32Schema,
	}),
)
