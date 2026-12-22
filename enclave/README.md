# enclave

The AWS Nitro enclave image that runs `@pp/tee-enclave`, and the pinned builder that turns it into an EIF. A
verifier trusts the enclave by its PCR0, PCR1 and PCR2, so anyone must be able to rebuild those values from this
repository. `measurements.json` holds the values of the current tree, and CI fails on any drift.

| Path | What |
|---|---|
| `Dockerfile` | The image: `nsm-attest` built with Rust, the frozen production install of `@pp/tee-enclave` with the secp256k1 addon compiled from source, and a `bun:1.4.2-slim` runtime. Every base image is pinned by digest; Debian packages come from fixed snapshot dates. |
| `start.sh` | The enclave's entry point. It brings up loopback and checks that the RNG is `nsm-hwrng`, that the clocksource is `kvm-clock` and that PCR0..2 are locked, before it starts the app behind a vsock bridge. |
| `nsm-attest/` | The helpers that fetch an attestation from the NSM device and describe the PCRs, vendored from Oxide. |
| `builder/Dockerfile` | The builder: Amazon Linux 2023 by digest, `nitro-cli` 1.5.0 and its kernel blobs from the AL2023 RPMs, and a pinned Docker, buildx and BuildKit. |
| `measurements.json` | PCR0, PCR1 and PCR2 of the image this tree builds. |
| `closure.txt` | Every package in the image's store, marked `net` when its own JavaScript files match a text pattern for network use (a heuristic, not a boundary), and `loaded` when the recorded trace opened its code: copied from `load-trace.txt`, not measured by the build. |
| `load-trace.txt` | Which packages a traced run of the enclave opened, the method and the requests it served. The Dockerfile deletes the production install's packages that no file the image runs loads; `PRUNED` in `scripts/ci-cd/enclave-closure.ts` names them. |

## Build

```sh
bash scripts/enclave/build-enclave.sh --check ~/.cache/pp/enclave-build
```

The script builds the builder image, then runs the whole image build and `nitro-cli build-enclave` inside it,
on a Docker daemon of its own and a fresh volume. The host's Docker and its caches never reach the result. The
build context is `git archive HEAD`; `--dirty` builds the working tree instead. A build takes about 3 minutes on
a GitHub runner and needs about 6 GB of disk, `jq`, and a Docker daemon that may run `--privileged` containers.

`--check` fails unless the measured PCRs equal `measurements.json` and the image's store equals `closure.txt`. `--measure <eif>` measures an existing EIF
with the builder's `nitro-cli`, without building. Two builds of one commit give equal PCRs and equal EIF
sections except the metadata section, which records build time and host details that no PCR measures.

## Changing the image

A change to anything the build reads can change the PCRs: the files here, `@pp/tee-enclave` or `@pp/tee-policy`
sources, any workspace manifest, `bun.lock`, `bunfig.toml`, `patches/` or a `.gitattributes`. `enclave.yml` runs
on each of them and fails when the PCRs move. Rebuild, then copy the new `measurements.json` from the output
directory over this one in the same commit, and `closure.txt` with it when the store changed. A package that
enters the store needs a verdict in `load-trace.txt`, so a new or bumped package means tracing the enclave again.

`scripts/ci-cd/enclave-image.test.ts` pins the workflow's filter to what the Dockerfile copies and to what the
image's sources load, every pulled image to a digest, the PCR comparison, and `start.sh`'s checks to before the
app starts. `scripts/ci-cd/enclave-closure.test.ts` pins `closure.txt` to the lockfile's production install
without `PRUNED`, each pruned package to a `none` verdict in the trace, and the closure comparison. A source that
stops serving a pinned input fails the `enclave-reproducible` suite of `bun run nightly`. `nightly.yml` runs
`bun run nightly` each night on `main`, on another ref when a manual dispatch names it, and that suite on a pull
request into `oxide` whose changes reach its filter there, within the check `nightly-status` a merge into `oxide`
requires.
