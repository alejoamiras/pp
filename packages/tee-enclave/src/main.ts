// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/main.ts.
// Changed: file name, imports and formatting; the transport note no longer names Oxide's proxy package and service.

// Enclave entry point. Uses `NsmAttestationProvider` — runs inside a Nitro enclave and shells
// out to /dev/nsm for attestation.
//
// Transport: this process always listens on plain TCP loopback (default 127.0.0.1:5001). Requests
// reach it from outside the enclave through an HTTP front end and a socat VSOCK bridge, since Node
// lacks native AF_VSOCK support.
import { NsmAttestationProvider } from "./nsm-attestation-provider"
import { startEnclave } from "./start"

startEnclave(new NsmAttestationProvider()).catch((err) => {
	console.error("[oxide-tee enclave] fatal:", err)
	process.exit(1)
})
