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
- `rateLimitBudgetMs`: how long after its first attempt a read refused for rate (HTTP 429, or a JSON-RPC error with
  code 429) may still be asked again, 15 s by default; 0 never.

Reads to one endpoint URL share a pace, in memory, one per URL in the page or process, whichever client or copy of
viem asks through `boundedFetch`. A read's refusal for rate holds every read to that URL, viem's own retries included,
until the longer of its Retry-After and a jittered wait that doubles from 500 ms up to 5 s; reads refused together
move it once, and an answer starts the doubling again. A read waits for the pace inside its attempt's timeout, so a
pace a refusal keeps moving can end a read as a timeout. Sends neither wait for the pace nor move it, and no endpoint's
pace holds a read to another URL. Two spellings of one endpoint's URL get two paces.

A body is capped at 10 MiB, viem's own default, except a 2xx answer to a one-block `eth_getLogs` (below). An announced
`content-length` past the cap is refused before any of the body is read, an answer with no body included, and anything
else past the cap is refused at the cap. An abort cancels the body read itself, whether or not the runtime closes the
stream. Every answer with a status in 200–599 reaches viem as viem's own fetch would deliver it, so viem's errors and
retry rules are unchanged, but for the 2xx `eth_getLogs` answers below.

One answer differs: a successful (2xx) `eth_getLogs` answer over its cap, to a single JSON-RPC 2.0 request with a
number or string id, reaches viem as a `-32602` error answer carrying that id, the code a provider gives a log answer
too large to send. viem does not retry it, so the oversized answer is fetched once, and the pool SDK splits the block
range on it. The request is read from a string body, as viem's `http` sends it. An error status over the cap, a batch,
any other method, a body that is not JSON-RPC 2.0 and an abort during the read are refused as before. A scanner that
reads fixed windows fails on it as it failed on the refused body.

A full block's logs always fit: a request for one block, named by a `blockHash` or by equal hex `fromBlock` and
`toBlock`, gets a 2xx answer of up to 128 MiB (`MAX_LOGS_BODY_BYTES`), whatever JSON-RPC answer it holds; a wider range
keeps 10 MiB. The SDK halves a range
whose answer passes 10 MiB down to the block that fills it, about log2(window) + 1 requests deep (11 for a 1,000-block
window). The constant's comment derives 128 MiB from the gas limit and lists what would make it grow. Reading such an
answer takes time and memory:

- Time: the attempt's `timeout` must carry the body. A full block at a 200M gas limit answers at most 83 MB, which needs
  about 22 Mbit/s within pool-client's 30 s. On a slower link the read times out, which viem retries and the SDK does
  not split.
- Memory: one answer of 120 MiB, read alone, peaked at these measured amounts above the baseline: 414 MiB parsed and
  656 MiB decoded under Node 24, 878 MiB and 1,133 MiB under Bun 1.4, and about 700 MiB either way in headless
  Chromium 153. Scaled to size, an estimate, a full block at 200M gas takes up to about 0.7 GiB and an answer at the
  cap about 1.2 GiB; the decoded logs a scan keeps add to that. A runtime without that headroom fails the read, as
  every runtime failed it at 10 MiB.

Wrappers that spread the transport (`laggingTolerant`, pool-client's `recordingHeads`) keep its `key`,
`BOUNDED_HTTP_KEY`. Each caller pins its transport's key and timeout in a test. A wrapper that retries on its own
multiplies the bound: `laggingTolerant` retries a block read up to 3 more times.

`boundedFetch(maxRetryAfterS?)` is the `fetch` that `boundedHttp` gives viem: body read and capped within the attempt's
timeout, Retry-After clamped, an over-cap log answer turned into `-32602` as above. Pass it as `fetchFn` to a viem
`http` that `boundedHttp` cannot build, such as one from another copy of viem; that transport keeps the `timeout` and
`retryCount` its caller sets. Where its viem has `maxResponseBodySize`, set it to at least `MAX_LOGS_BODY_BYTES`, as
`boundedHttp` does: viem applies that one cap, 10 MiB by default, to every answer `fetchFn` returns, and would refuse a
full block's logs. A viem without that setting (2.45.3, pp-env's SDK) has no cap of its own, so every refusal here, an
answer with no body past 10 MiB included, reaches it as its `HttpRequestError`.

## Limits

- A per-request `signal` (viem's `request(args, { signal })`) replaces viem's timer, so such a read is bounded by that
  signal alone. No caller passes one today.
- An answer whose status lies outside 200–599 cannot be rebuilt as a `Response`. It reaches viem as an
  `HttpRequestError` without its status, which viem retries.

`L1_LOG_WINDOW` is the widest `eth_getLogs` block range a log scan asks for. Every production L1 log scan windows by
it but one (local integration tests still query their own anvil in single ranges): bridge-core's `registeredTee` reads an enclave registry's `TEEAdded` logs from block 0 in one
request. That holds only on a short local chain: the scan runs only where a deploy requires a key, which is a local stack's
own deploy and testnet's rehearsal on a local stack's anvil. A deploy on Sepolia or a fork of it binds a registry that
may hold no key yet (`teeKey: "optional"`), so the scan never starts there. A registry on a public chain needs a deploy block to scan from first.

`@pp/l1-http/testing` (Bun and Node only) holds the local JSON-RPC server these tests use, with a stalled-body answer.
