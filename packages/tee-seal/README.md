# @pp/tee-seal

The client half of the enclave's request envelope, for a wallet or a page. It seals a request to the P-256 key an
enclave registers and opens that enclave's response. It runs in browsers and Bun, and depends only on `@hpke/core`.

| Export | What |
|---|---|
| `sealRequest(recipient, plaintext)` | `{ payload, responseKey }`: `enc (65 bytes) ‖ ciphertext+tag`, and the 16-byte key that alone opens the response |
| `openResponse(responseKey, response)` | the response's plaintext; `OpenError` when it does not open, `Error` when the key is not 16 bytes |
| `padValidityRequest(plaintext)` | a `signValidity` request's JSON followed by spaces up to the smallest of `VALIDITY_REQUEST_BUCKETS`; one past the last comes back as it is |
| `VALIDITY_REQUEST_BUCKETS` | 256 KiB, 512 KiB, 1, 2 and 4 MiB, then 6.5 MiB, the enclave's cap on the method |
| `RESPONSE_KEY_BYTES`, `P256Point`, `SealedRequest`, `OpenError` | the key length and the shapes above |

The suite is RFC 9180 base mode with DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and AES-128-GCM. A response travels as
`nonce ‖ ciphertext+tag`, nonce drawn per response.

`@pp/tee-enclave` keeps its own copy of the envelope's constants and never imports this package at run time. Its
`seal-parity.test.ts` opens what this seals and seals what this opens, so a drift on either side fails the unit tests.

## Request length

`sealRequest` seals its plaintext byte for byte, and a sealed request is 81 bytes longer (`enc` and the tag). The
page's `sealForEnclave` (`@pp/bridge-core/validity-request`) and the test wallet's seals pad every `signValidity`
request with `padValidityRequest` first, so the host in front of the enclave learns a request's bucket, not its
length. The padding hides nothing else: that host still sees each request's network address, time and order, which
the repository's README states as a limit. The enclave's `sign-validity.test.ts` signs a padded request and pins
the last bucket to its cap. At the floor a request is about 350 KB on the wire: 262,225 bytes sealed, then base64.

The requests of the policy recordings (`@pp/tee-policy/fixtures`), measured as JSON on the local stack:

| Request | Bytes |
|---|---|
| claims, 2 claims | 10,604 |
| ragequit, 1 note | 21,456 |
| ragequit, 1 note whose origin transaction has 10 private logs | 26,999 |
| ragequit, 2 notes | 39,108 |
| exit, 1 note | 23,437 |
| exit, 2 notes | 42,899 |
| transfer, 1 note | 23,519 |
| transfer, 2 notes | 41,772 |
| transfer, 3 notes | 59,773 |

A request's fixed part is 6.4 to 12.2 KB. A claim adds about 2 KB. A spent note adds 15.0 to 20.5 KB, of which 3.7 to
9.2 KB are its origin transaction's effects (a full private log is 1,105 bytes); a note whose origin transaction is
at the protocol's maximum adds about 90 KB. So the floor holds every claims request (at most three claims), and at
these sizes every ragequit chunk (at most eight notes, about 171 KB) and every exit or transfer of up to four notes
(about 96 KB): none of them can be told from another by its length.

A larger bucket still tells the host that the request is larger than the floor: a spend of many notes (a send pair of
14 is about 300 KB, in the 512 KiB bucket) or of notes whose origin transactions are heavy. Whoever sends a user a
note chooses its origin transaction, so a sender can push the request that spends that note into a larger bucket, and
so pick it out among the requests the host sees.

## `@pp/tee-seal/testing`

The enclave's half of the envelope, for a test that stands in for an enclave whose private key it holds:
`testRecipient()` (a P-256 key pair and its registry point), `openRequest(recipient, payload)` (`{ plaintext,
responseKey }`) and `sealResponse(responseKey, plaintext)`. It shares the suite and labels with the client half
(`src/envelope.ts`). Only end-to-end specs, `@pp/tee-enclave`'s parity test and this package's own tests may import
it; `scripts/ci-cd/tee-fence.test.ts` refuses any other importer.
