// A local enclave: `main.ts`'s runtime, its attestation a stand-in that commits to the same user data. The image deletes
// `src/testing/`, so no measured image can start it. `OXIDE_TEE_LISTEN_PORT=0` binds a port the OS picks, which the
// listening line names; `PP_TEE_MOCK_SIGNATURE_LIMIT` caps the signatures its key makes.
import { MAX_SIGNATURES_PER_KEY } from "../signature-budget"
import { startEnclave } from "../start"

/** Prefixes the user data in place of a Nitro document; no verifier accepts it. */
export const MOCK_ATTESTATION_PREFIX = Buffer.from("pp.tee-enclave.mock-attestation.v1:")

const limit = Number(process.env.PP_TEE_MOCK_SIGNATURE_LIMIT ?? MAX_SIGNATURES_PER_KEY)

startEnclave({ attest: (userData) => Promise.resolve(Buffer.concat([MOCK_ATTESTATION_PREFIX, userData])) }, 2, limit).catch(() => {
	console.error("[oxide-tee enclave] fatal")
	process.exit(1)
})
