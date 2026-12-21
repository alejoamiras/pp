# @pp/l1-http

viem's `http` transport with every wait on an Ethereum answer bounded. pool-client, bridge-core's L1 reader, the web
app's reads, the ASP bot and the testnet operator CLIs build their transports here; `scripts/ci-cd/l1-transports.test.ts`
keeps viem's own `http` out of their sources.

## Why

viem clears its request timeout once `fetch` resolves, which happens when the headers arrive, and reads the body after. A
body that stalls after its headers then holds the read, and everything queued behind it, for good. It also waits out
whatever Retry-After an error answer names, an hour included.

## Use

```ts
import { boundedHttp } from "@pp/l1-http"

const reads = createPublicClient({ transport: boundedHttp(rpcUrl, { timeout: 10_000 }), ccipRead: false })
```

- `timeout` (required, ms): how long one attempt may run, body included. Size it from the caller's largest honest
  answer, and say how in a comment beside the constant.
- `retryCount`: viem's, 3 by default. A read that never answers fails after `retryCount + 1` timeouts and viem's backoff
  between them: about 4 × `timeout` + 1 s at the defaults.
- `maxRetryAfterS`: how long a retry after an error answer naming a Retry-After may wait, 5 s by default.
- `redirect`: `"error"` refuses every redirect before a request reaches its target; viem reads the refusal as an
  `HttpRequestError` and retries it. `fetch`'s own `"follow"` when absent.

A body is capped at 10 MiB, viem's own default, except a successful answer to one `eth_getLogs` request, capped at
128 MiB (`MAX_LOGS_BODY_BYTES`) so that a full block's logs always fit: its comment derives the figure from the gas
limit, and it must grow with a gas limit past 348M. An announced `content-length` past the cap is refused before any of
the body is read, and anything else past the cap is refused at the cap. An abort cancels the body read itself, whether or
not the runtime closes the stream. Every answer with a status in 200–599 reaches viem as viem's own fetch would deliver
it, so viem's errors and retry rules are unchanged.

One answer differs: a successful (2xx) `eth_getLogs` answer over its cap, to a single JSON-RPC 2.0 request with a
number or string id, reaches viem as a `-32602` error answer carrying that id, the code a provider gives a log answer
too large to send. viem does not retry it, so the oversized answer is fetched once, and the pool SDK splits the block
range on it. The request is read from a string body, as viem's `http` sends it. An error status over the cap, a batch,
any other method, a body that is not JSON-RPC 2.0 and an abort during the read are refused at 10 MiB, as before. A
scanner that reads fixed windows fails on it as it failed on the refused body; the SDK halves the range until it fits,
about log2(window) + 1 requests for a window whose single block holds the most (11 for a 1,000-block window).

Wrappers that spread the transport (`laggingTolerant`, pool-client's `recordingHeads`) keep its `key`,
`BOUNDED_HTTP_KEY`. Each caller pins its transport's key and timeout in a test. A wrapper that retries on its own
multiplies the bound: `laggingTolerant` retries a block read up to 3 more times.

`boundedFetch(maxRetryAfterS?)` is the `fetch` that `boundedHttp` gives viem: body read and capped within the attempt's
timeout, Retry-After clamped, an over-cap log answer turned into `-32602` as above. Pass it as `fetchFn` to a viem
`http` that `boundedHttp` cannot build, such as one from another copy of viem; that transport keeps the `timeout` and
`retryCount` its caller sets.

## Limits

- A per-request `signal` (viem's `request(args, { signal })`) replaces viem's timer, so such a read is bounded by that
  signal alone. No caller passes one today.
- An answer whose status lies outside 200–599 cannot be rebuilt as a `Response`. It reaches viem as an
  `HttpRequestError` without its status, which viem retries.

`L1_LOG_WINDOW` is the widest `eth_getLogs` block range a log scan asks for. Every production L1 log scan windows by
it but one (local integration tests still query their own anvil in single ranges): bridge-core's `registeredTee` reads an enclave registry's `TEEAdded` logs from block 0 in one
request. That holds only on a short local chain: testnet's deploy calls `teeRegistryFor` first, which refuses every
mode but a rehearsal on a local stack's anvil (Sepolia and its forks included), and local-stack deploys on its own
chain. A registry on a public chain needs a deploy block to scan from first.

`@pp/l1-http/testing` (Bun and Node only) holds the local JSON-RPC server these tests use, with a stalled-body answer.
