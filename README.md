# pp

A proof of concept that moves funds from Privacy Pools v2 on Ethereum into Aztec and keeps each
note's label. This tree is its baseline: an ERC-20 bridge between Ethereum and Aztec 6.0.0, with
its tests and CI gates. The pool processor, labelled notes and the web app build on it.

| Path | What it is |
|---|---|
| [`contracts/bridge/evm`](contracts/bridge/evm/README.md) | L1 contracts (Foundry): `PortalFactory` and the per-token portal clones that hold deposits and pay exits. |
| [`contracts/bridge/aztec`](contracts/bridge/aztec/README.md) | L2 contracts (Noir): `TokenBridgeHub` and the `LabelledToken` it derives per ERC-20, which it mints on a claim from a pool withdrawal and burns on a ragequit or a private exit. |
| [`packages/bridge-core`](packages/bridge-core/README.md) | Bridge logic over viem and aztec.js, and the local network its integration tests run on. |
| [`packages/e2e-kit`](packages/e2e-kit/README.md) | Playwright kit for the web app: a test wallet, an injected Ethereum wallet, an egress fence. |
| [`packages/local-stack`](packages/local-stack/README.md) | `bun run demo`: one anvil carrying the Aztec local network and the pool, booted and torn down as one stack. |
| [`packages/pool-client`](packages/pool-client/README.md) | Privacy Pools v2 client: a user's notes and a checked spend to a processor, in Node, Bun and the browser. |
| [`packages/run-isolation`](packages/run-isolation/README.md) | The port registry, lock and process-group primitives every local run claims and tears down with. |

## Run the gates

```bash
bun install                                         # Bun 1.4.2
bun run lint && bun run typecheck:all && bun run test:all
bun run demo:prepare                                # once per worktree: the pool checkout and the bridge contracts
bun run --cwd packages/bridge-core test:integration # boots and reaps its own local network
bun run --cwd packages/bridge-core test:hub         # the hub's own network suite, likewise
bun run --cwd packages/bridge-core test:integration:stack  # the whole stack suite on a demo stack it boots and stops
bun run --cwd packages/bridge-core test:integration:stack --experimental --config vitest.experimental.config.ts test/integration/stack/policy.stack.test.ts
                                                    # the enclave policy's cases, which the default stack's suite leaves out
```

The contract suites need Foundry 1.7.1, halmos 0.3.3 and the Aztec 6.0.0 toolchain.
[`AGENTS.md`](AGENTS.md) lists every gate with its command and its measured time.

## Stated limit: the Ethereum endpoint sees the user's reads

The web app sends every Ethereum read to the one endpoint its deployment pins, including the reads that name
the user. Whoever runs that endpoint can link one browser's requests to these:

- the owner's address, through its pool registration, its token balance and allowance, and the pool SDK's calls
  for that owner;
- the user's notes, through each lookup by commitment or nullifier;
- the user's transactions, through each receipt wait and status check by hash;
- the sender's calls before they are signed, through the simulation and gas estimate of a bridge, a batch or a
  settlement;
- the pool roots a proof was built on, read again just before a spend;
- the status of the user's exits.

The endpoint also sees the browser's IP address and the timing of each request. This is a stated limit of the
demo. Nothing in the app keeps these reads from that endpoint, so only a deployment whose endpoint the user
trusts keeps them private. On a local stack, that endpoint is the stack's own anvil.

## Stated limit: the enclave's front sees each visitor's requests

On a build whose deployment names an enclave signer, the page asks the signer's front for the enclave's key
(`getAttestation`) before an Ethereum entry, at the recipient check and again right before the send; before each
claim, which the page seals, and each private send, private withdrawal or ragequit, which the wallet seals; before each collect; and on
Check again and its own re-checks of a front it found unreachable. For every request, the host in front of the
enclave sees the browser's network address and headers, the page's origin among them, the time and order of the
request, and how long its answer took. Attestation and settle requests and their answers travel in plaintext, and a
settle request names the exit's Aztec transaction. Of a sealed validity request it sees only the size bucket
(`packages/tee-seal`), and of a sealed answer a fixed size: never the notes, keys, claims, amounts or recipients
inside. A refusal given outside the seal, by the front or the enclave, travels in plaintext with its code.

From these it can relate one visitor's requests to each other, and to public transactions close to them in time as
candidates: an entry on Ethereum, a claim, send, private withdrawal or ragequit on Aztec, a collect. The check before an entry asks the
front live on purpose: it stops a bridge while the front is down, admits another page, or serves a key the pin does
not hold. Today only the operator runs the front. Before a front serves the public, the check before an entry must
come from background checks at a fixed interval.

## Origin

Derived from [Unleashed](https://github.com/alejoamiras/unleashed) at commit `4d53adc`; see
[`NOTICE`](NOTICE). Apache-2.0, see [`LICENSE`](LICENSE).
