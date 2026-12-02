# @pp/l1-http

viem's `http` transport with every wait on an Ethereum answer bounded. Every reader of an L1 RPC in this repository
builds its transport here: pool-client, bridge-core's L1 reader, the web app's reads and the ASP bot.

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
- `retryCount`: viem's, 3 by default. A read that never answers fails after at most `retryCount + 1` timeouts plus the
  waits between attempts.
- `maxRetryAfterS`: the bound on a retry's Retry-After wait, 5 s by default.

A body is capped at 10 MiB, viem's own default. An announced `content-length` past the cap is refused before any of the
body is read, and anything else past the cap is refused at the cap. Every answer it lets through reaches viem as viem's
own fetch would deliver it, so viem's errors and retry rules are unchanged.

Wrappers that spread the transport (`laggingTolerant`, pool-client's `recordingHeads`) keep its `key`,
`BOUNDED_HTTP_KEY`. Each caller pins its transport's key and timeout in a test.

`@pp/l1-http/testing` holds the local JSON-RPC server these tests use, with a stalled-body answer.
