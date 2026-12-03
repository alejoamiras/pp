/**
 * Ethereum for a stack build: reads over the target's RPC, signatures and sends through the page's
 * injected wallet (EIP-1193). A bridge spend's or a settle's wallet client is pinned to its sender and
 * the target's chain (viem checks the wallet's chain right before it sends) over the deny-by-default guard.
 */
import {
	type Account,
	type Address,
	type Chain,
	createPublicClient,
	createWalletClient,
	custom,
	defineChain,
	getAddress,
	type Hash,
	isAddress,
	isAddressEqual,
	isHash,
	type PublicClient,
	type TypedDataDefinition,
	type Transport,
	toHex,
	type WalletClient,
} from "viem"
import { laggingTolerant } from "@pp/bridge-core/lagging"
import { L1_READ_TIMEOUT_MS } from "@pp/bridge-core/timing"
import { boundedHttp } from "@pp/l1-http"
import type { PublicTarget } from "../../build/target"
import { chainName } from "../chain"
import { BridgeFailure, hasWalletCode, isUserRejection } from "../errors"
import type { Attempt, L1Port, SubmitHooks } from "../ports"
import { type Eip1193Provider, guardedProvider, isSendOrSign } from "../wallet/guarded-provider"
import type { WalletWaits } from "../wallet-waits"
import { bridgeTiming } from "./timing"

/** A browser wallet: requests plus the two events the page follows. */
export interface InjectedWallet extends Eip1193Provider {
	on?(event: string, listener: (value: unknown) => void): unknown
	removeListener?(event: string, listener: (value: unknown) => void): unknown
}

export function targetChain(t: Pick<PublicTarget, "l1ChainId" | "l1RpcUrl">): Chain {
	return defineChain({
		id: t.l1ChainId,
		name: chainName(t.l1ChainId),
		nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
		rpcUrls: { default: { http: [t.l1RpcUrl] } },
	})
}

const SENDS: ReadonlySet<string> = new Set(["eth_sendTransaction", "wallet_sendTransaction"])

/** Calls `sent` with the hash a send method returns, before the caller sees it; any other answer passes untouched. */
export function reportSends(inner: Eip1193Provider, sent: (txHash: Hash) => void): Eip1193Provider {
	return {
		async request(args) {
			const method = String(args.method)
			const result = await inner.request({ method, params: args.params })
			if (SENDS.has(method) && typeof result === "string" && isHash(result)) sent(result)
			return result
		},
	}
}

/** Methods besides sends and signatures where the wallet may wait for a person: sharing accounts, changing networks. */
const ASKS_PERSON: ReadonlySet<string> = new Set([
	"eth_requestAccounts",
	"wallet_requestPermissions",
	"wallet_switchEthereumChain",
	"wallet_addEthereumChain",
])

/** `inner`, with each request a person may have to act on counted in `waits` while it waits. */
export function trackPerson(inner: InjectedWallet, waits: WalletWaits): InjectedWallet {
	return {
		// The caller's own args go on untouched: this layer only counts, and the guard above it reads the method once.
		request(args) {
			const method = String(args.method)
			return isSendOrSign(method) || ASKS_PERSON.has(method)
				? waits.track("ethereum", () => inner.request(args))
				: inner.request(args)
		},
		...(inner.on ? { on: (event: string, f: (value: unknown) => void) => inner.on?.(event, f) } : {}),
		...(inner.removeListener
			? { removeListener: (event: string, f: (value: unknown) => void) => inner.removeListener?.(event, f) }
			: {}),
	}
}

/** Accounts as the wallet lists them; anything that is not an address is dropped. */
const addressesOf = (value: unknown): Address[] =>
	Array.isArray(value) ? value.filter((a): a is string => typeof a === "string" && isAddress(a)).map((a) => getAddress(a)) : []

const switchTo = (w: Eip1193Provider, id: number) => w.request({ method: "wallet_switchEthereumChain", params: [{ chainId: toHex(id) }] })

const declined = (err: unknown): boolean => isUserRejection(err) || hasWalletCode(err, 4001)

/** Adds `chain` with the build's own RPC (EIP-3085), then switches to it unless the add already did. */
async function addAndSwitch(w: Eip1193Provider, chain: Chain, rpcUrl: string): Promise<void> {
	const { id, name, nativeCurrency } = chain
	await w.request({
		method: "wallet_addEthereumChain",
		params: [{ chainId: toHex(id), chainName: name, nativeCurrency, rpcUrls: [rpcUrl] }],
	})
	if (Number(await w.request({ method: "eth_chainId" })) !== id) await switchTo(w, id)
}

/**
 * The local demo's dev account, which anvil signs for: a bridge can send from a separate address with
 * no second wallet. Its provider sits behind the same guard as a wallet's.
 */
export interface DemoSender {
	readonly address: Address
	/** Resolves once the node serves the target's chain and the portal has code; the provider sends nothing before. */
	ready(): Promise<void>
	readonly provider: Eip1193Provider
}

export interface StackL1 extends L1Port {
	readonly reads: PublicClient
	/**
	 * The client a bridge spend sends through: the demo sender's provider for an attempt made under the
	 * page's choice of it, else the injected wallet. `assertCurrent` runs before every send or sign, and
	 * `hooks.sent` hears the hash.
	 */
	spendWallet(a: Attempt, assertCurrent: () => void, hooks: Pick<SubmitHooks, "sent">): WalletClient<Transport, Chain, Account>
	/**
	 * The client a settle sends through, chosen as for a spend, pinned to `from.sender` and the target's chain, behind
	 * the same guard; `noSendMethod` hears the injected wallet answer a send without the method, never the demo
	 * sender, which no person can switch away from.
	 */
	settleWallet(
		from: Pick<Attempt, "sender" | "demo">,
		assertCurrent: () => void,
		noSendMethod?: () => void,
	): WalletClient<Transport, Chain, Account>
}

export function stackL1(
	t: Pick<PublicTarget, "l1ChainId" | "l1RpcUrl">,
	injected: InjectedWallet | undefined,
	demo: DemoSender | null = null,
	waits?: WalletWaits,
): StackL1 {
	// The demo sender asks nobody, so only the injected wallet's calls are counted.
	const wallet = injected && waits ? trackPerson(injected, waits) : injected
	const chain = targetChain(t)
	// It reads the operator's live contracts, whose `OffchainLookup` revert must not send the page elsewhere
	// whatever the CSP allows. A read naming a block a load-balanced backend has not reached yet is retried
	// at the transport, as the bridge client's own reader does on the same endpoint, and within the same bound per attempt.
	const lagMs = bridgeTiming({ chainId: t.l1ChainId, l1Rpc: t.l1RpcUrl }).pollingIntervalMs
	const transport = laggingTolerant(boundedHttp(t.l1RpcUrl, { timeout: L1_READ_TIMEOUT_MS }), lagMs)
	const reads = createPublicClient({ chain, transport, ccipRead: false })
	const need = (): InjectedWallet => {
		if (!wallet) throw new BridgeFailure("NO_SENDER")
		return wallet
	}
	// A wallet may hold the dev account too; only the page's own choice routes a send to the demo sender.
	const viaDemo = (from: Pick<Attempt, "sender" | "demo">): boolean => !!(from.demo && demo && isAddressEqual(from.sender, demo.address))
	const senderOf = (from: Pick<Attempt, "sender" | "demo">): Eip1193Provider => (viaDemo(from) && demo ? demo.provider : need())
	const follow = (event: string, f: (value: unknown) => void) => {
		wallet?.on?.(event, f)
		return () => void wallet?.removeListener?.(event, f)
	}
	// A wallet keeps a chain it is given. A local stack's loopback RPC moves with each run's port, so
	// only a public https RPC is offered; wallets refuse other schemes anyway.
	const addable = new URL(t.l1RpcUrl).protocol === "https:"
	return {
		reads,
		accounts: async () => (wallet ? addressesOf(await wallet.request({ method: "eth_accounts" })) : []),
		requestAccounts: async () => addressesOf(await need().request({ method: "eth_requestAccounts" })),
		hasWallet: wallet !== undefined,
		chainId: async () => Number(await need().request({ method: "eth_chainId" })),
		signTypedData(owner, td) {
			const client = createWalletClient({ transport: custom(need()), ccipRead: false })
			return client.signTypedData({ account: owner, ...(td as TypedDataDefinition) })
		},
		onAccountsChanged: (f) => follow("accountsChanged", (v) => f(addressesOf(v))),
		onChainChanged: (f) => follow("chainChanged", (v) => f(Number(v))),
		async switchChain() {
			const w = need()
			try {
				await switchTo(w, chain.id)
				return "asked"
			} catch (err) {
				if (declined(err)) return "declined"
				if (!addable || !hasWalletCode(err, 4902)) return "manual"
			}
			try {
				await addAndSwitch(w, chain, t.l1RpcUrl)
				return "asked"
			} catch (err) {
				return declined(err) ? "declined" : "manual"
			}
		},
		...(demo ? { demo: { address: demo.address, ready: () => demo.ready() } } : {}),
		spendWallet(a, assertCurrent, hooks) {
			return createWalletClient({
				account: a.sender,
				chain,
				transport: custom(reportSends(guardedProvider(senderOf(a), assertCurrent), hooks.sent)),
				ccipRead: false,
			})
		},
		settleWallet: (from, assertCurrent, noSendMethod) =>
			createWalletClient({
				account: from.sender,
				chain,
				transport: custom(guardedProvider(senderOf(from), assertCurrent, viaDemo(from) ? undefined : noSendMethod)),
				ccipRead: false,
			}),
	}
}
