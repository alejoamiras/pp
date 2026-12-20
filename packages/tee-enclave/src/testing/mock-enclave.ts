// A local enclave: `main.ts`'s runtime, its attestation a stand-in that commits to the same user data. The image deletes
// `src/testing/`, so no measured image can start it. `OXIDE_TEE_LISTEN_PORT=0` binds a port the OS picks, which the
// listening line names; `PP_TEE_MOCK_SIGNATURE_LIMIT` caps the signatures its key makes; `PP_TEE_MOCK_STUB_POLICY=1` runs
// its workers under the stand-in validity policy (stub-validity.ts); `PP_TEE_MOCK_ATTESTATION_BYTES` pads the stand-in
// document to that many bytes; `PP_TEE_MOCK_WORKERS` sets the worker count (2 if unset, the runtime's default if
// empty); `PP_TEE_MOCK_TERM_DELAY_MS` makes it outlast SIGTERM by that long. A boot failure's message, which holds no
// request byte, is printed with the fatal line.
import { MAX_SIGNATURES_PER_KEY } from "../signature-budget"
import { startEnclave } from "../start"

/** Prefixes the user data in place of a Nitro document; no verifier accepts it. */
export const MOCK_ATTESTATION_PREFIX = Buffer.from("pp.tee-enclave.mock-attestation.v1:")

const limit = Number(process.env.PP_TEE_MOCK_SIGNATURE_LIMIT ?? MAX_SIGNATURES_PER_KEY)

const entry = process.env.PP_TEE_MOCK_STUB_POLICY === "1" ? new URL("./stub-policy-worker.ts", import.meta.url) : undefined

const documentBytes = Number(process.env.PP_TEE_MOCK_ATTESTATION_BYTES ?? 0)

const attest = (userData: Buffer) => {
	const document = Buffer.concat([MOCK_ATTESTATION_PREFIX, userData])
	return Promise.resolve(Buffer.concat([document, Buffer.alloc(Math.max(0, documentBytes - document.length))]))
}

const termDelay = Number(process.env.PP_TEE_MOCK_TERM_DELAY_MS ?? 0)
// Past the delay it takes SIGTERM's default action, ending as an enclave without the delay does.
if (termDelay > 0) process.once("SIGTERM", () => setTimeout(() => process.kill(process.pid, "SIGTERM"), termDelay))

const workersSet = process.env.PP_TEE_MOCK_WORKERS
const workers = workersSet === undefined ? 2 : workersSet === "" ? undefined : Number(workersSet)

startEnclave({ attest }, workers, limit, entry).catch((err) => {
	console.error(`[oxide-tee enclave] fatal: ${err instanceof Error ? err.message : "unknown"}`)
	process.exit(1)
})
