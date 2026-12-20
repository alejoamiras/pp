import * as viem from "viem"
import type { PublicClient } from "viem"
import type { ClientConfig } from "./types.ts"

/** The viem a client is built from. */
export type ViemBuild = Pick<typeof viem, "createPublicClient" | "defineChain" | "http">

/**
 * The read client for `config`'s node, fetched with redirects refused. Its chain lists that node as its
 * only RPC URL: a bare `http()` on a stock chain object (Sepolia's, say) falls back to a public endpoint,
 * which a fork must never reach. `build` is the viem it is made from: for a client the pool SDK reads
 * through, the SDK's own (`sdk-viem.ts`).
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
		transport: build.http(config.rpcUrl, { fetchOptions: { redirect: "error" } }),
		pollingInterval: 100,
		ccipRead: false,
	})
}
