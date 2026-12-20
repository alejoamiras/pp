// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/worker_data.ts.
// Changed: file name, imports and formatting; the signing key is drawn from node:crypto.

import { Buffer32 } from "@aztec-labs/foundation/buffer"

import { randomBytes } from "node:crypto"

import type { AttestationData } from "./attestation/attestation-data"
import { computeAttestationUserData } from "./attestation/user-data"
import type { AttestationProvider } from "./attestation-provider"
import { type EnclaveEncryptionKeypair, P256PublicKey, generateEncryptionKeypair } from "./encryption"

import { secpPublicKeyFromPrivateKey } from "./libsecp256k1-signer"
import { SignatureBudget, type SignatureBudgetWorkerData } from "./signature-budget"

/**
 * The enclave's long-lived secrets plus the boot attestation binding them. Generated once at boot
 * on the main thread and shared with every request worker, so all workers sign as the same
 * enclave identity.
 */
export interface EnclaveKeyMaterial {
	signingKey: Buffer32
	encryptionKeypair: EnclaveEncryptionKeypair
	attestation: AttestationData
}

/** Generate fresh enclave keys and fetch the attestation committing to them. */
export async function createEnclaveKeyMaterial(attestationProvider: AttestationProvider): Promise<EnclaveKeyMaterial> {
	const signingKey = Buffer32.fromBuffer(randomBytes(32))
	const publicKey = secpPublicKeyFromPrivateKey(signingKey)
	const encryptionKeypair = await generateEncryptionKeypair()
	const userData = {
		publicKeyX: publicKey.x,
		publicKeyY: publicKey.y,
		encPubKeyX: encryptionKeypair.publicKey.x,
		encPubKeyY: encryptionKeypair.publicKey.y,
	}
	const attestation = await attestationProvider.attest(computeAttestationUserData(userData))
	return { signingKey, encryptionKeypair, attestation: { attestation, userData } }
}

/**
 * Structured-clone-safe form of the enclave key material passed to each worker via `workerData`: raw bytes/strings,
 * plus the P-256 private key's `CryptoKey` handle, which clones as-is.
 */
export interface EnclaveWorkerData {
	signingKey: Uint8Array
	encPrivateKey: CryptoKey
	encPubKeyX: Uint8Array
	encPubKeyY: Uint8Array
	signerPubKeyX: Uint8Array
	signerPubKeyY: Uint8Array
	attestationDoc: Uint8Array
	signatureBudget: SignatureBudgetWorkerData
}

export function toWorkerData(material: EnclaveKeyMaterial, budget: SignatureBudget): EnclaveWorkerData {
	const { userData } = material.attestation
	return {
		signatureBudget: budget.toWorkerData(),
		signingKey: material.signingKey.toBuffer(),
		encPrivateKey: material.encryptionKeypair.privateKey,
		encPubKeyX: userData.encPubKeyX.toBuffer(),
		encPubKeyY: userData.encPubKeyY.toBuffer(),
		signerPubKeyX: userData.publicKeyX.toBuffer(),
		signerPubKeyY: userData.publicKeyY.toBuffer(),
		attestationDoc: material.attestation.attestation,
	}
}

export function fromWorkerData(
	data: EnclaveWorkerData,
	onSignatureBudgetExhausted?: () => void,
): {
	material: EnclaveKeyMaterial
	budget: SignatureBudget
} {
	const userData = {
		publicKeyX: Buffer32.fromBuffer(Buffer.from(data.signerPubKeyX)),
		publicKeyY: Buffer32.fromBuffer(Buffer.from(data.signerPubKeyY)),
		encPubKeyX: Buffer32.fromBuffer(Buffer.from(data.encPubKeyX)),
		encPubKeyY: Buffer32.fromBuffer(Buffer.from(data.encPubKeyY)),
	}
	return {
		material: {
			signingKey: Buffer32.fromBuffer(Buffer.from(data.signingKey)),
			encryptionKeypair: {
				publicKey: P256PublicKey.fromCoordinates({ x: userData.encPubKeyX, y: userData.encPubKeyY }),
				privateKey: data.encPrivateKey,
			},
			attestation: { attestation: Buffer.from(data.attestationDoc), userData },
		},
		budget: SignatureBudget.fromWorkerData(data.signatureBudget, onSignatureBudgetExhausted),
	}
}
