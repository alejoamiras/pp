// The request worker the image runs: `worker-main.ts`'s loop under the image's policy.
import { ENCLAVE_POLICY } from "./policy-signer"
import { runWorker } from "./worker-main"

runWorker(ENCLAVE_POLICY)
