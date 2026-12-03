import { getFeeJuiceBalance } from "@aztec-labs/aztec.js/utils"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { Gas, type GasFees, GasSettings, ManaUsageEstimate } from "@aztec-labs/stdlib/gas"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { guarded } from "./boundary"
import { BridgeClientError } from "./errors"
import { sponsored, sponsoredFpcAddress } from "./payload"

/** What a passing preflight keeps of the Aztec wallet: enough to ask again whether it holds the recipient, and where. */
export type BoundWallet = {
	getAccounts(): Promise<readonly { item: { toString(): string } }[]>
	getChainInfo(): Promise<{ chainId: { toBigInt(): bigint }; version: { toBigInt(): bigint } }>
}

/** An L1 chain id and the rollup version on it. */
export type Network = { chainId: bigint; version: bigint }

export const PREFLIGHT_TTL_MS = 10 * 60_000

type Entry = { wallet: BoundWallet; network: Network; expiry: number }

async function onNetwork(wallet: BoundWallet, n: Network): Promise<boolean> {
	const { chainId, version } = await wallet.getChainInfo()
	return chainId.toBigInt() === n.chainId && version.toBigInt() === n.version
}

const required = () => new BridgeClientError("PREFLIGHT_REQUIRED")

/**
 * Which recipients passed preflight on this client, per deployment, for ten minutes. In memory only,
 * so a reload preflights again. `submit` checks for an entry early and consumes it right before the
 * Ethereum wallet call, after asking the same Aztec wallet again whether it still lists the recipient
 * and is still on the network preflight saw.
 */
export class Preflights {
	readonly #entries = new Map<string, Entry>()
	readonly #now: () => number

	constructor(now: () => number = Date.now) {
		this.#now = now
	}

	#key(deployment: string, recipient: AztecAddress): string {
		return `${deployment}|${recipient.toString().toLowerCase()}`
	}

	#live(key: string): Entry | undefined {
		const entry = this.#entries.get(key)
		if (entry && entry.expiry > this.#now()) return entry
		this.#entries.delete(key)
		return undefined
	}

	record(deployment: string, recipient: AztecAddress, wallet: BoundWallet, network: Network): void {
		this.#entries.set(this.#key(deployment, recipient), { wallet, network, expiry: this.#now() + PREFLIGHT_TTL_MS })
	}

	/** @throws BridgeClientError `PREFLIGHT_REQUIRED` without a live entry */
	require(deployment: string, recipient: AztecAddress): void {
		if (!this.#live(this.#key(deployment, recipient))) throw required()
	}

	/**
	 * @throws BridgeClientError `PREFLIGHT_REQUIRED` when the entry expired or its wallet no longer lists
	 *   the recipient; `CHAIN_MISMATCH` when the wallet moved to another network
	 */
	async consume(deployment: string, recipient: AztecAddress): Promise<void> {
		const key = this.#key(deployment, recipient)
		const entry = this.#live(key)
		if (!entry) throw required()
		// The account list is read last, so no other await sits between it and the send.
		const same = await onNetwork(entry.wallet, entry.network)
		const wanted = recipient.toString().toLowerCase()
		const listed = (await entry.wallet.getAccounts()).some((a) => a.item.toString().toLowerCase() === wanted)
		if (!listed || this.#live(key) !== entry) throw required()
		if (!same) throw new BridgeClientError("CHAIN_MISMATCH")
		this.#entries.delete(key)
	}
}

/** The wallet surface preflight uses: its network, its accounts, and a simulation from one of them. */
export type PreflightWallet = Pick<Wallet, "getChainInfo" | "getAccounts" | "simulateTx">

/**
 * The node surface preflight uses: public storage, where the FPC's Fee Juice balance lives, and the per-transaction
 * gas limits and predicted minimum fees a send's fee limit comes from.
 */
export type PreflightNode = Pick<AztecNode, "getPublicStorageAt" | "getNodeInfo" | "getPredictedMinFees" | "getCurrentMinFees">

/** The node surface the sponsor's balance is read through. */
export type SponsorNode = Pick<AztecNode, "getPublicStorageAt">

/** The factor aztec.js 6.0.0's BaseWallet puts on the minimum fee of a send that names no fees of its own. */
const MIN_FEE_PADDING = 1.5

/**
 * The fee limit of a send that names no gas settings, as aztec.js 6.0.0's BaseWallet builds it: the node's
 * per-transaction gas limits at the worst predicted minimum fee times {@link MIN_FEE_PADDING}. Wallets that size
 * gas from a simulation (EmbeddedWallet, Nulo) declare less, so this floor refuses some sends the node would admit:
 * it is for checks before a deposit, where a refusal sends nothing. A wallet padding more, or quoting fees from
 * another node, can declare more.
 */
async function sendFeeLimit(node: PreflightNode): Promise<bigint> {
	const [{ txsLimits }, worst] = await Promise.all([node.getNodeInfo(), worstMinFees(node)])
	// Every transaction pays a fixed gas overhead, so a node advertising no gas misreports, and its limit would be zero.
	if (!(txsLimits.gas.daGas > 0 && txsLimits.gas.l2Gas > 0)) throw new Error("the node advertises no per-transaction gas")
	const gasLimits = new Gas(txsLimits.gas.daGas, txsLimits.gas.l2Gas)
	return GasSettings.fallback({ gasLimits, maxFeesPerGas: worst.mul(MIN_FEE_PADDING) })
		.getFeeLimit()
		.toBigInt()
}

/**
 * The predicted minimum fee with the highest L2 price, or the current one when the node predicts none or predates
 * the prediction (JSON-RPC method not found), as `BaseWallet.getMinFees` picks it. Any other failure propagates.
 */
async function worstMinFees(node: PreflightNode): Promise<GasFees> {
	const predicted = await node.getPredictedMinFees(ManaUsageEstimate.Limit).catch((e: unknown) => {
		if (methodMissing(e)) return []
		throw e
	})
	if (predicted.length === 0) return node.getCurrentMinFees()
	return predicted.reduce((w, f) => (f.feePerL2Gas > w.feePerL2Gas ? f : w))
}

/** BaseWallet's own test for a node without the method, so both fall back on the same answers. */
function methodMissing(e: unknown): boolean {
	const x = e as { cause?: { code?: unknown }; message?: unknown } | undefined
	return x?.cause?.code === -32601 || (typeof x?.message === "string" && x.message.includes("Method not found"))
}

/**
 * Checks that the SponsoredFPC holds `feeLimit`. The node admits a sponsored transaction only when the FPC holds
 * its fee limit, after its pool deducts the limits of the FPC's pending transactions ahead of it; so this is
 * necessary, not sufficient. The balance is read after any other read, as close to the send as it can be.
 * @throws BridgeClientError `SPONSOR_SHORT` when it holds nothing or less than `feeLimit`
 */
export async function assertSponsorHolds(node: SponsorNode, feeLimit: bigint): Promise<void> {
	const balance = await getFeeJuiceBalance(await sponsoredFpcAddress(), node as AztecNode)
	// An empty sponsor pays nothing, even where the minimum fees, and so a limit, read zero.
	if (balance === 0n || balance < feeLimit) throw new BridgeClientError("SPONSOR_SHORT")
}

/**
 * Checks that the SponsoredFPC holds the fee floor of a sponsored send ({@link sendFeeLimit}): for use before
 * a deposit only.
 * @throws BridgeClientError `SPONSOR_SHORT` when it holds nothing or less
 */
export async function assertSponsorCovers(node: PreflightNode): Promise<void> {
	await assertSponsorHolds(node, await sendFeeLimit(node))
}

/**
 * Checks that `recipient` can claim: a valid address, a wallet on the deployment's network, one of
 * that wallet's own accounts (only the recipient's account can claim), a SponsoredFPC holding a sponsored
 * send's fee floor ({@link assertSponsorCovers}), and an empty transaction from it, paid by that FPC,
 * simulating. EmbeddedWallet simulates with a stub account, so there this tests the fee path, not the
 * account's deployment. The FPC is probed by its balance: a network's genesis FPC is never published as an
 * instance, so the node serves none for it.
 * On success `preflights` keeps the wallet for this deployment and recipient for ten minutes.
 * @throws BridgeClientError `RECIPIENT_INVALID`, `CHAIN_MISMATCH`, `RECIPIENT_NOT_IN_WALLET`, `SPONSOR_SHORT`,
 *   `FEE_PATH_FAILED` when the wallet cannot simulate that transaction
 */
export function preflight(
	ctx: { deployment: { id: string; chainId: number; rollupVersion: bigint }; node: PreflightNode; preflights: Preflights },
	a: { recipient: AztecAddress; wallet: PreflightWallet },
): Promise<void> {
	return guarded(async () => {
		const recipient = AztecAddress.fromStringUnsafe(String(a.recipient.toString()))
		const wallet = a.wallet
		const { id, chainId, rollupVersion } = ctx.deployment
		const network = { chainId: BigInt(chainId), version: rollupVersion }
		if (!(await recipient.isValid())) throw new BridgeClientError("RECIPIENT_INVALID")
		if (!(await onNetwork(wallet, network))) throw new BridgeClientError("CHAIN_MISMATCH")
		const wanted = recipient.toString().toLowerCase()
		if (!(await wallet.getAccounts()).some((x) => x.item.toString().toLowerCase() === wanted))
			throw new BridgeClientError("RECIPIENT_NOT_IN_WALLET")
		await assertSponsorCovers(ctx.node)
		const empty = await sponsored(new ExecutionPayload([], [], []))
		await wallet.simulateTx(empty, { from: recipient }).catch(() => {
			throw new BridgeClientError("FEE_PATH_FAILED")
		})
		ctx.preflights.record(id, recipient, wallet, network)
	})
}
