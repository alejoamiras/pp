// The request worker the image runs: `request-worker.ts`'s loop under the image's policy.
import { ENCLAVE_POLICY } from "./policy-signer"
import { runWorker } from "./request-worker"

runWorker(ENCLAVE_POLICY)
