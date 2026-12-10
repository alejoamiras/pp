import { laggingTolerant, PUBLIC_CHAIN_TIMING } from "@pp/bridge-core"
import { L1_READ_TIMEOUT_MS } from "@pp/bridge-core/timing"
import { boundedHttp } from "@pp/l1-http"
import { l1ChainFees, MAX_TIP_WEI, OPS_FEE_CAP_WEI, type OverCap, type Quote } from "@pp/pp-env/l1-fees"
import { type JournalEntry, SendPath, sendThrough } from "@pp/pp-env/send-path"
import { type Address, createPublicClient, createWalletClient, type Hex, isAddressEqual } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { GuardError } from "../guards"
import { LOCAL, SEPOLIA } from "../network"
import type { TxReader } from "../pending"
import type { TestnetDeployment } from "../schema"

/** The file's send endpoint; a rehearsal file without one sends where it reads. */
export const sendRpcOf = (d: TestnetDeployment): string => d.network.l1SendRpc ?? d.network.l1Rpc

/**
 * A read transport over `url`, redirects refused, every wait held to bridge-core's L1 read bound: these CLIs make its
 * reads. The largest honest answer is verify-inputs' Inbox scan, 833 KB for 773 logs over 10,000 Sepolia blocks
 * (2026-12-02): 6.7 s at 1 Mbit/s.
 */
export const l1Bounded = (url: string) => boundedHttp(url, { timeout: L1_READ_TIMEOUT_MS, redirect: "error" })

/** {@link l1Bounded}, outlasting a lagging backend at the public chain's polling interval. */
export const l1Read = (url: string) => laggingTolerant(l1Bounded(url), PUBLIC_CHAIN_TIMING.pollingIntervalMs)

/** A pending-transaction reader per URL over {@link l1Bounded}, CCIP-read off. */
export const l1Readers = (urls: readonly string[]): TxReader[] =>
	urls.map((url) => createPublicClient({ transport: l1Bounded(url), ccipRead: false }) as TxReader)

/** How a command's L1 sends are priced over their cap: pp-env's `l1FeesPerGas` arguments, and who sees each quote. */
export type Pricing = { cap: bigint; over: OverCap; onQuote?: (q: Quote) => void }

/**
 * The cap on an operational send's max fee, by the chain's own fee market. Sepolia's is pp-env's 1 gwei. On the local
 * stack Aztec's node tips a fifth above the recent tips, its own among them, so tips there climb from anvil's 1 gwei
 * floor without bound; its cap admits the highest tip pp-env offers over a base fee that stays near 7 wei.
 */
export const OPS_FEE_CAPS: Readonly<Record<typeof SEPOLIA | typeof LOCAL, bigint>> = {
	[SEPOLIA]: OPS_FEE_CAP_WEI,
	[LOCAL]: MAX_TIP_WEI + 1_000_000_000n,
}

/** Every command's but `pause`'s: refused when the price with its headroom passes the file's chain's operational cap. */
export const opsPricing = (d: TestnetDeployment): Pricing => ({ cap: OPS_FEE_CAPS[d.network.l1ChainId], over: "refuse" })

/**
 * The file's L1 as a viem chain on which every fee estimate, and every send that names no fees, is priced
 * by pp-env's `l1FeesPerGas` under `pricing`.
 */
export const l1Chain = (d: TestnetDeployment, pricing: Pricing = opsPricing(d)) => ({
	id: d.network.l1ChainId,
	name: `chain ${d.network.l1ChainId}`,
	nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
	rpcUrls: { default: { http: [d.network.l1Rpc] } },
	fees: l1ChainFees(pricing.cap, pricing.over, pricing.onQuote),
})

/** A send path from `senders` over the file's two endpoints. */
export const sendPathOf = (d: TestnetDeployment, senders: readonly Address[], journal?: (e: JournalEntry) => void) =>
	new SendPath({
		readUrl: d.network.l1Rpc,
		sendUrl: sendRpcOf(d),
		chainId: d.network.l1ChainId,
		senders,
		...(journal && { journal }),
	})

/**
 * An L1 wallet for `key` that reads from the file's endpoint and sends through a {@link SendPath} to its
 * send endpoint, on {@link l1Chain} under `pricing`, refused unless its address is `want`. The path is
 * returned so a caller can wait for a send to show on the read endpoint.
 * @throws GuardError `account` naming the role, never the key
 */
export function l1Sender(
	d: TestnetDeployment,
	key: Hex,
	role: string,
	want?: Address,
	journal?: (e: JournalEntry) => void,
	pricing?: Pricing,
) {
	const account = privateKeyToAccount(key)
	if (want && !isAddressEqual(account.address, want))
		throw new GuardError("account", `the ${role} key is for ${account.address}, the file expects ${want}`)
	const path = sendPathOf(d, [account.address], journal)
	const wallet = createWalletClient({
		account,
		chain: l1Chain(d, pricing),
		transport: sendThrough(l1Read(d.network.l1Rpc), path),
		ccipRead: false,
	})
	return { wallet, path }
}

/** {@link l1Sender}'s wallet alone. */
export const l1Wallet = (
	d: TestnetDeployment,
	key: Hex,
	role: string,
	want?: Address,
	journal?: (e: JournalEntry) => void,
	pricing?: Pricing,
) => l1Sender(d, key, role, want, journal, pricing).wallet
