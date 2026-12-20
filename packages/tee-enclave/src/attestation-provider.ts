// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/oxide-lib-tee/src/attestation_provider.ts.
// Changed: file name, imports and formatting; where the implementations live.

/**
 * Pluggable source of raw COSE_Sign1 attestation documents. The enclave runtime calls `attest()` once at boot with the
 * user_data hash. The image's implementation is `nsm-attestation-provider.ts`; the local stand-in is under
 * `src/testing/`, which the image build deletes.
 */
export interface AttestationProvider {
	/** Returns a raw COSE_Sign1 attestation document with the given user_data baked in. */
	attest(userData: Buffer): Promise<Buffer>
}
