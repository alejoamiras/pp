import { L1_READ_TIMEOUT_MS } from "@pp/bridge-core/timing"
import type { ValidityManifest } from "@pp/bridge-core/validity-request"
import { boundedHttp } from "@pp/l1-http"
import { createPublicClient, type HttpTransport, type PublicClient } from "viem"
import type { TestWalletIdentity } from "./profile"

/** A client for the wallet's own L1 reads: the link's factory registration among them. */
export type L1Reads = PublicClient<HttpTransport, undefined>

/** What a spend takes from the run, fixed when the wallet boots. */
export type SpendConfig = {
	/** The deployment a spend's validity link is derived from (`validityLinkOf`); `null` on a run with no bridge. */
	manifest: ValidityManifest | null
	/** Whether the run's generation names a policy signer, so every hub exit the wallet sends must be one it sealed. */
	policy: boolean
	/** The run's L1 reads, the client built on the first call; `null` when the run names no L1 RPC. */
	l1: (() => L1Reads) | null
}

/**
 * The wallet's reads over `l1Rpc`, bounded as the page's are: each attempt, its body included, within
 * `L1_READ_TIMEOUT_MS`, viem's retries with Retry-After clamped, CCIP-read off. The client is built on the first call.
 * @returns `null` when the run names no L1 RPC
 */
export function l1Reads(l1Rpc: string | null): (() => L1Reads) | null {
	if (l1Rpc === null) return null
	let client: L1Reads | undefined
	return () => {
		client ??= createPublicClient({ transport: boundedHttp(l1Rpc, { timeout: L1_READ_TIMEOUT_MS }), ccipRead: false })
		return client
	}
}

/** `identity`'s spend configuration; the link's manifest takes the wallet's L1 chain as its own. */
export function spendConfigOf(identity: Pick<TestWalletIdentity, "l1ChainId" | "l1Rpc" | "link" | "policy">): SpendConfig {
	return {
		manifest: identity.link && { chainId: identity.l1ChainId, ...identity.link },
		policy: identity.policy,
		l1: l1Reads(identity.l1Rpc),
	}
}
