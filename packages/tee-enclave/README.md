# @pp/tee-enclave

The enclave runtime, vendored from Oxide (commit 65a5c813; see the repository's `NOTICE`). `src/main.ts` is the process
a Nitro enclave image runs: it generates a secp256k1 signing key and a P-256 encryption key, fetches an attestation that
commits to both (Oxide's `nsm-attest` helper over the NSM device), starts one worker per core, and serves framed JSON-RPC
on TCP loopback (`OXIDE_TEE_LISTEN_PORT`, default 5001) for a vsock bridge beside it.

| File | What |
|---|---|
| `framing.ts` | `[4-byte length][payload]` frames, capped at 9 MiB |
| `codec.ts` | the method table (`getAttestation`, `cosignSettle`, `signValidity`), each method's request cap, and the envelopes; every other name is refused at decode; an error response is one code from a closed set; every plaintext response is padded to a 512-byte floor and every sealed one to 24 KiB, so a signature and each refusal are one size |
| `encryption.ts` | HPKE (P-256, HKDF-SHA256, AES-128-GCM) requests, optionally bound to caller-supplied domain bytes; responses framed nonce ‖ ciphertext+tag, the nonce drawn per response |
| `rpc.ts` | plaintext and sealed dispatch (`cosignSettle` plaintext only, `signValidity` sealed only); never throws; at most 64 connections, each holding its slot until it has closed and been answered, and each closed 30 s after it opens |
| `policy-signer.ts` | the policy the image runs, `@pp/tee-policy`'s `checkSettle` and `checkValidity`, on the workers; a refusal keeps its code, and anything else a check throws is answered `UNAVAILABLE` |
| `cosigner.ts` | the settle memo, keyed by the digest it signs and answered at each request's own checkpoint number, the validity signer's cap of 4 signed bodies per nullifier in the hour from its first, and the one key that signs both, on the main thread; a worker's asks reach it through the pool |
| `worker-pool.ts`, `worker-entry.ts`, `worker-data.ts` | the workers, each booting Barretenberg (WASM) over the shared keys; a worker that dies takes the process down |
| `libsecp256k1-signer.ts`, `signature-budget.ts`, `signer-with-budget.ts` | the native secp256k1 signer and the cap its settle and validity signatures share; the first signature past it ends the process |

A signature is conditional on the anchor or archive root its request names: the policy proves every value under that
root and leaves its truth to L1, which the enclave never reads. It says nothing about who asked or who paid, and each
digest signed for the first time spends one unit of the budget S1 and S2 share. The enclave has no admission rule of
its own, so a front that serves the public must hold one that meets these requirements:

- A bound on the overall request rate and on open connections, and a bound by rate or by caller across
  `signValidity` and `cosignSettle` together, sized to the key's whole budget. A sealed request cannot be judged by
  its content before the enclave opens it.
- For `cosignSettle`, the deployment's own registry and portal only, never the addresses a request names; an archive
  root the rollup proved recently, read at L1's finalized block; and an exit the deployment's pinned portal has not
  paid (`exitPaid`). The front checks the root before the request reaches the enclave, whose settle memo keeps one
  entry per digest it signs, so an exit asked under roots nobody checked would add an entry, and spend a signature,
  for each root.
- Room in the bound by rate or by caller for an unpaid exit to be asked again at each newly finalized
  checkpoint: a client takes a co-signature only at the checkpoint it asked for.
- A budget of its own. S1 and S2 spend one budget, and the first signature past it ends the process, so the
  public's requests could spend what the settles need. The front needs its requests' signatures counted against a
  budget apart from the rest's, which the enclave does not keep today.

The enclave image runs everything here, so the package exports nothing. No other workspace may depend on or import it,
and its runtime sources load no workspace but `@pp/tee-policy` (`scripts/ci-cd/tee-fence.test.ts`). The signer loads `secp256k1/bindings.js`
and fails at import when the native addon is missing, never falling back to pure-JS `elliptic`. `secp256k1` is on Bun's
default trusted list, so its `node-gyp-build || exit 0` install script runs with no `trustedDependencies` entry and swallows
a failed build; the tarball's prebuilds cover linux-x64 (glibc and musl), darwin-arm64 and win32-x64. Those prebuilt
binaries serve host tests only: the enclave image must compile the addon from source.

`src/testing/mock-enclave.ts` starts the same runtime with a stand-in attestation, for local runs and for the host in
`packages/bridge-core/scripts/local-signer.ts`; the image deletes `src/testing/`.

Test: `bun run --cwd packages/tee-enclave test` (Vitest on Bun; loopback sockets on an OS-chosen port, and Bun worker
threads that run the TypeScript sources directly).
