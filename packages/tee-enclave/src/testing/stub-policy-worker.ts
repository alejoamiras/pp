// A request worker under `STUB_POLICY`, for the mock enclave's tests of the validity method; see stub-validity.ts.
import { runWorker } from "../request-worker"
import { STUB_POLICY } from "./stub-validity"

runWorker(STUB_POLICY)
