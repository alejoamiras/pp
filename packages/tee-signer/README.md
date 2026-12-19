# @pp/tee-signer

An in-process enclave signer for local runs and tests: it signs the cosign v2 exit digest
(`@pp/bridge-spec/cosign`) and builds the stand-in attestation a local `TeeRegistry` accepts through
`MockNitroValidator`. It follows Oxide's `LocalTeeSigner` (oxide 65a5c813) and checks nothing about L2
state: it signs whatever exit id it is given, where the Nitro enclave that replaces it proves each exit's
transaction against the signed archive root and derives the exit id from it.

| Export | What |
|---|---|
| `LocalEnclave` | a secp256k1 key; `address`, `keys` (the registry's `TEEKeys`), `signExit(cosign)` |
| `DEV_ENCLAVE_KEY` | the well-known local key, public by design; only chain id 31337 with a loopback RPC may register it |
| `DEV_ENCLAVE_ENC_POINT` | the P-256 encryption point a local enclave registers, hashed to the curve so that no one knows its private scalar |
| `LOCAL_PCR0` | the 48-byte PCR0 a local registry pins; no real image has it |
| `attestationUserData`, `mockAttestation` | the user data `TEERegistrationLib` recomputes, and the PCR0 + user-data bytes the mock validator points into |

Signing is viem's `sign` (secp256k1 from `@noble/curves`, RFC 6979, low `s`).
