# @pp/tee-seal

The client half of the enclave's request envelope, for a wallet or a page. It seals a request to the P-256 key an
enclave registers and opens that enclave's response. It runs in browsers and Bun, and depends only on `@hpke/core`.

| Export | What |
|---|---|
| `sealRequest(recipient, plaintext)` | `{ payload, responseKey }`: `enc (65 bytes) ‖ ciphertext+tag`, and the 16-byte key that alone opens the response |
| `openResponse(responseKey, response)` | the response's plaintext; `OpenError` when it does not open, `Error` when the key is not 16 bytes |
| `RESPONSE_KEY_BYTES`, `P256Point`, `SealedRequest`, `OpenError` | the key length and the shapes above |

The suite is RFC 9180 base mode with DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and AES-128-GCM. A response travels as
`nonce ‖ ciphertext+tag`, nonce drawn per response.

`@pp/tee-enclave` keeps its own copy of the envelope's constants and never imports this package at run time. Its
`seal-parity.test.ts` opens what this seals and seals what this opens, so a drift on either side fails the unit tests.

## `@pp/tee-seal/testing`

The enclave's half of the envelope, for a test that stands in for an enclave whose private key it holds:
`testRecipient()` (a P-256 key pair and its registry point), `openRequest(recipient, payload)` (`{ plaintext,
responseKey }`) and `sealResponse(responseKey, plaintext)`. It shares the suite and labels with the client half
(`src/envelope.ts`). Only end-to-end specs, `@pp/tee-enclave`'s parity test and this package's own tests may import
it; `scripts/ci-cd/tee-fence.test.ts` refuses any other importer.
