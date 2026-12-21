import { boundedFetch } from "@pp/l1-http"
import * as viem from "viem"
import type { PublicClient } from "viem"
import type { ClientConfig } from "./types.ts"

/**
 * One transport retry, against viem's 3. The pool SDK waits out a rate limit and splits a refused range on its own, so
 * viem's retries multiply with them: a persistent 429 cost 16 requests and about 10 s a log window at 3. One retry still
 * rides out a transient 5xx, which the SDK does not retry.
 */
const RETRY_COUNT = 1

/** The viem a client is built from. */
export type ViemBuild = Pick<typeof viem, "createPublicClient" | "defineChain" | "http">

/**
 * The read client for `config`'s node, fetched with redirects refused. Its chain lists that node as its
 * only RPC URL: a bare `http()` on a stock chain object (Sepolia's, say) falls back to a public endpoint,
 * which a fork must never reach. A Retry-After is clamped as `@pp/l1-http` clamps it. Each attempt, its body included,
 * runs within viem's default 10 s: a full block's logs (at most 83 MB at a 200M gas limit) arrive within it from the
 * loopback node this package runs, and need about 70 Mbit/s from any other. `build` is the viem it is made from: for a
 * client the pool SDK reads through, the SDK's own (`sdk-viem.ts`).
 */
export function publicClientAt(config: Pick<ClientConfig, "chainId" | "rpcUrl">, build: ViemBuild = viem): PublicClient {
	const chain = build.defineChain({
		id: config.chainId,
		name: `chain-${config.chainId}`,
		nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
		rpcUrls: { default: { http: [config.rpcUrl] } },
	})
	// CCIP-read off: a contract another party controls must not answer a read with a URL to fetch.
	return build.createPublicClient({
		chain,
		transport: build.http(config.rpcUrl, { fetchOptions: { redirect: "error" }, fetchFn: boundedFetch(), retryCount: RETRY_COUNT }),
		pollingInterval: 100,
		ccipRead: false,
	})
}
