# Updating the Aztec line and Noir

What a bump of the Aztec line touches in this repository. From 6.0 the line publishes as
`@aztec-labs/*` and `@aztec-foundation/*`, and nothing resolves under the old `@aztec/*` scope; it is
exact-pinned and bumped by hand. A bump installs fresh publishes, so it clears the 7-day release-age
gate only through the temporary excludes in § The pin surface, removed in the same PR
([`AGENTS.md`](AGENTS.md) § Dependency policy).

> **Convention:** code that types against an `@aztec` shape (an artifact field, a node RPC result, a
> wallet-sdk capability) adds an entry to § Couplings below, with its file, so the next bump has a
> checklist.

Current line: **`6.0.0`**. Labs and foundation number their releases separately, and the standards
package keeps a pin of its own:

- **`@aztec-labs/*` at `6.0.0`**, the `@aztec-labs/aztec.js` pin. The Noir contract source follows
  this number (the aztec-nr tags in every `Nargo.toml`; under `pins` in `contracts/crates.json`,
  the commit of every tag the crates reach, aztec-nr's own dependencies included, which
  `bun scripts/ci-cd/crates.ts check-pins` lists after a build; the committed `target/*.json`), and
  so does the toolchain at
  `~/.aztec/versions/6.0.0` (or `AZTEC_HOME`). The Nulo
  wallet's packages sit at `0.3.0`, whose Aztec peers are exact labs `6.0.0` pins.
- **`@aztec-foundation/*` at `6.0.0`** (`bb.js`, `l1-artifacts`, `noir-acvm_js`,
  `noir-noirc_abi`): the version the locked `@aztec-labs/aztec.js` requires.
- **`@aztec-foundation/aztec-standards` at `6.0.0`**, its own pin. It follows the tags of
  `AztecProtocol/aztec-standards`. No Noir crate depends on it; `packages/labelled-token` profiles
  its stock `Token` as a gate baseline.

[`scripts/ci-cd/aztec-line.test.ts`](scripts/ci-cd/aztec-line.test.ts) holds each scope to its own
version: labs at the aztec.js pin, foundation at the version labs' lock entry requires for
`@aztec-foundation/l1-artifacts`, `aztec-standards` at its declared pin, every root
`patchedDependencies` key at the foundation version, and every Aztec declaration in every manifest
at exactly its scope's version. It also fails on any resolved `@aztec/*` package, in the root
lockfile and in the TXE server's. The hub's class ids depend on these inputs.

## Before you bump

1. The Nulo wallet's repository publishes `@nulo-sh/wallet-crypto`, `@nulo-sh/resolve-asset` and
   `@nulo-sh/wallet-sdk-schema-patch` on the new line first.
   [`scripts/ci-cd/published-packages.test.ts`](scripts/ci-cd/published-packages.test.ts) holds each
   peer to this repository's pin, so the bump waits for those versions.
2. Read the upstream `@aztec-labs/aztec.js` changelog for the target version, then scan the
   aztec-node compare view between the two tags for `!:` commits and grep this repository for the
   symbols they break. aztec-nr lives in `aztec-labs-eng/aztec-nr`, the standards in
   `AztecProtocol/aztec-standards`.

## The pin surface

- `@aztec-labs/*` and `@aztec-foundation/*` exact pins in `packages/bridge-core/package.json`,
  `packages/e2e-kit/package.json` and `contracts/bridge/aztec/txe-server/package.json`, each scope at
  its own version. Both workspaces pin stock `viem` at exactly the version the line depends on
  (`2.57.1` on 6.0.0), so `flows.ts`'s `OutboxContract` client shares the Aztec packages' copy.
- The three packages the Nulo wallet's repository publishes, at the versions published for the new
  line.
- The Noir wasm patches: `patches/@aztec-foundation%2Fnoir-{acvm_js,noirc_abi}@<v>.patch` and the
  `patchedDependencies` keys in the root `package.json`. They name the foundation version; a bump
  regenerates them, or they silently stop applying.
- `bunfig.toml` `minimumReleaseAgeExcludes`: add every new-line name while `bun install` resolves the
  new line, then delete them in the same PR and prove the lockfile with
  `bun install --frozen-lockfile --force`.
- The wire-format package: `packages/bridge-spec/package.json` pins the labs packages too, and
  `contracts/bridge/aztec/pp_hash` pins `noir-lang/poseidon` by tag with its resolved commit in
  `contracts/crates.json` (`crates.ts check-pins` compares the two). A bump that moves aztec-nr's poseidon pin, Aztec's
  Poseidon2 or `sha256_to_field` shows up as a failure of `vectors:check`, the TS vector suite or
  `vectors:nargo`; fix the implementation, never regenerate v1 (`packages/bridge-spec/README.md`).
- CI resolves two toolchains separately: `.github/actions/setup-aztec` installs the toolchain at the
  `@aztec-labs/aztec.js` pin read from `packages/bridge-core/package.json`, and
  `_bridge-noir.yml` installs the Noir toolchain at the one aztec-nr tag the crates pin
  (`bun scripts/ci-cd/crates.ts aztec-version`, which refuses two).
- The CI toolchain's own pins, `.github/actions/setup-aztec/pins/<version>/`: `toolchain.json` (the
  Noir and Foundry release archives with their SHA-256, and the minimum Node.js) and the npm
  `package.json` and `package-lock.json` the install runs `npm ci` on, with install scripts only for
  the packages `toolchain.json`'s `scripts` names. The action refuses a version it has no pins for, a
  lockfile entry without a sha512 integrity, and an installed or restored tree that lacks a package
  of the lockfile. Write them, never by hand:

  ```bash
  bun scripts/ci-cd/aztec-toolchain-pins.ts <version>
  ```

  It reads the release's `versions` file and lockfile from Aztec's install host, requires each
  archive's SHA-256 to equal the digest GitHub publishes for it, and fills every lockfile entry that
  has no integrity (Aztec's own packages) from the npm registry. It runs nothing it downloads. Remove
  the old version's directory once no caller installs it: `scripts/ci-cd/toolchain-pins.test.ts`
  requires the pinned versions to be exactly the ones CI installs, and each `@aztec-labs` package the
  toolchain's lockfile and `bun.lock` both hold to carry one integrity.

## Couplings

- **The node's local-network environment.** The harness starts the CLI entry directly, not the
  `aztec` wrapper script, whose `start --local-network` branch also launches an anvil on a fixed
  port. `nodeEnv` in `packages/bridge-core/scripts/sandbox/local-network.ts` copies the variables that
  branch exports; compare them with the new version's `scripts/aztec.sh`.

- **Noir wasm dedupe**: the test wallet's `packages/e2e-kit/test-wallet/vite.config.mts` dedupes
  `@aztec-foundation/noir-noirc_abi` and `@aztec-foundation/noir-acvm_js`; without it `initAbi()` and
  `abiEncode()` land in different module scopes and the wasm instance never resolves.
- **Test harness reads of wallet internals.** `packages/bridge-core/test/integration/wallet-internals.ts`
  (and its copy, `packages/labelled-token/test/net/internals.ts`) uses protected members of aztec.js's
  `BaseWallet`: the node a send reaches, `pxe.proveTx` and the fee completion. `rediscovered` in
  `packages/bridge-core/test/integration/stack/support/policy-kit.ts` reads a restored wallet's notes
  through the PXE's debug API (`pxe.debug.getNotes` and `NoteDao`'s fields), which no product path
  has. Re-check both against the new version; the hub and stack suites and the nightly
  `policy-recovery` suite are their only canaries.
- **Hub ↔ factory, a circular binding deployed as one unit.** The hub's address is salted with the
  factory's (`salt = Fr(factory)`) and the factory's constructor takes the hub.
  `packages/bridge-core/scripts/generation.ts` predicts the factory from the deployer's pending nonce
  and refuses to broadcast if it moved.
- **`tokenClassId` ↔ the committed `LabelledToken` artifact.** The hub's `token_class_id` is the
  class id of `contracts/bridge/aztec/labelled_token/target/labelled_token-LabelledToken.json`; every
  L2 token derives from it (`src/hub-token.ts`, class id pinned by `noir-artifact-classids.test.ts`,
  address vector by `hub-token.test.ts`). An aztec-nr bump moves both class ids, and with them the
  hub keystone's `TOKEN_CLASS_ID` and `derive` vectors, the manifest tests' class ids, the token's
  `bench/handoff.json`, the sandbox fixture's hub address, token class, `tokenArtifactSha256` and
  every `l2Token`, and the web's testnet fixtures (`bun apps/web/scripts/testnet-fixtures.ts`).
- **One commit, one generation.** The bridge client's `exitPrivatePayload` builds only for a hub and
  token of exactly the committed classes (`STAGE_UNSUPPORTED` otherwise), the web app and the ASP
  bot load the committed artifacts, and a testnet build refuses a deployment file whose token class or
  hub is not this tree's (`@pp/testnet/class-pins`), so a bump that moves a class id serves only the
  generation deployed from it: redeploy every network the app points at.
- **Hub → the protocol's `ContractInstanceRegistry`.** `register_*` calls aztec-nr's
  `publish_contract_instance_for_public_execution`, which the running network must still route. The
  TXE cannot exercise it; the hub network suite (`test:hub`) and the sandbox's first-time
  registration flows are the canaries.
- **One toolchain, two version sources.** `@pp/run-isolation/aztec-toolchain` resolves the toolchain
  every local run uses, the sandbox, the contract scripts, the gates and pp-env's anvil: `AZTEC_HOME`,
  else `~/.aztec/versions/<@aztec-labs/aztec.js pin>`. The crates compile aztec-nr at their own tag,
  which must name the same version: `scripts/ci-cd/crates.test.ts` fails while the two differ.
- **`LabelledToken` constructor arity**: five parameters, the minter (the hub) and the ASP registry
  last. The hub's `derive_token` and `register_token` and `src/hub-token.ts` all pin it.

## After you bump

- `bun run typecheck:all` and `bun run test:all`, each judged by its exit code.
- The contract suites and the integration run ([`AGENTS.md`](AGENTS.md) § Fast loop);
  `bridge-contracts.yml` runs them on the PR.
