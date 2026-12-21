/**
 * An `@aztec-labs/wallets` embedded wallet with the two things the app needs from a wallet-sdk wallet
 * and the base class does not give it: a capability grant, and — per profile — the wallet-specific
 * RPCs. The profile only DECORATES a standard wallet; every bridge transaction still runs through
 * the stock `BaseWallet` path, which is what the suite is testing the app against.
 */
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import {
	getContractInstanceFromInstantiationParams,
	type InteractionWaitOptions,
	NO_WAIT,
	type SendReturn,
} from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { SendOptions } from "@aztec-labs/aztec.js/wallet"
import { SPONSORED_FPC_SALT } from "@aztec-labs/constants"
import { SponsoredFPCContract } from "@aztec-labs/noir-contracts.js/SponsoredFPC"
import { type ExecutionPayload, PendingTxReceipt, type Tx } from "@aztec-labs/stdlib/tx"
import { EmbeddedWallet } from "@aztec-labs/wallets/embedded"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { rollupEndpointsOf } from "@pp/bridge-core/generation-bindings"
import { type DeploymentTeePin, readTeePin } from "@pp/bridge-core/tee-pin"
import type { SealValidityResult } from "@pp/bridge-core/wallet-schema"
import { sealRequest } from "@pp/tee-seal"
import type { Seed, TestWalletIdentity, TestWalletProfile } from "./profile"
import { BridgeKeys, type ConsentRequest, sealValidity } from "./seal-validity"
import { type SpendConfig, spendConfigOf } from "./spend-config"

const unsupported = (method: string) => new Error(`Unsupported wallet method: ${method}`)

type Manifest = { capabilities: Array<Record<string, unknown> & { type: string }> }

/** A transaction as this wallet handed it to the node: the FPC keeps exactly its fee limit. */
export interface SubmittedTx {
	hash: string
	feeLimit: bigint
	daGas: number
	l2Gas: number
}

export class TestWallet extends EmbeddedWallet {
	/** Every transaction handed to the node since this wallet booted, in order. */
	readonly submitted: SubmittedTx[] = []
	profile: TestWalletProfile = "plain"
	/** Every consent this wallet was asked for, in order; the suite reads them through the control hook. */
	readonly consents: ConsentRequest[] = []
	private readonly registeredTokens = new Set<string>()
	private readonly bridgeKeys = new BridgeKeys()
	private teePin: DeploymentTeePin | null = null
	private spend: SpendConfig = { manifest: null, policy: false, l1: null }
	private imported = 0

	static async createFor(profile: TestWalletProfile, identity: TestWalletIdentity): Promise<TestWallet> {
		// Ephemeral: nothing outlives the page. Proving off: the local network synthesizes proofs.
		const wallet = await TestWallet.create(identity.nodeUrl, { ephemeral: true, pxe: { proverEnabled: false } })
		wallet.observeSubmissions()
		wallet.profile = profile
		wallet.teePin = identity.tee && identity.l1Rpc !== null ? { ...identity.tee, l1Rpc: identity.l1Rpc } : null
		wallet.spend = spendConfigOf(identity)
		// A wallet on a network with a sponsor knows the SponsoredFPC — a dApp names it as payer and
		// never registers it. The local network pre-deploys it at the protocol salt.
		const sponsor = await getContractInstanceFromInstantiationParams(SponsoredFPCContract.artifact, {
			salt: new Fr(SPONSORED_FPC_SALT),
		})
		await wallet.registerContract(sponsor, SponsoredFPCContract.artifact)
		return wallet
	}

	/** What a spend takes from the run this wallet booted for: its link's deployment, its policy flag and its L1 reads. */
	get spendConfig(): SpendConfig {
		return this.spend
	}

	/** Registers the Schnorr account a seed derives to; the suite deployed it in Node. Only a `dedicated` seed's
	 *  account can have its key sealed to the enclave. */
	async importSeed(seed: Seed): Promise<AztecAddress> {
		const { signingKey, secretKey } = await deriveNuloAccountKeys(Fr.fromHexString(seed.secret))
		const manager = await this.createSchnorrAccount(secretKey, new Fr(BigInt(seed.salt)), signingKey, `actor-${++this.imported}`)
		this.bridgeKeys.keep(manager.address.toString(), secretKey, seed.dedicated === true)
		return manager.address
	}

	/** Armed by the suite: the next consent is refused, as a user who declines the prompt. One shot. */
	denyNextConsent = false

	/** Armed by the suite: the next grant answers without any contract scope — what a user who
	 *  declines the token prompt leaves the dApp with. One shot. */
	declineNextGrant = false

	/** Armed by the suite: the next transaction handed to the node is recorded and never forwarded,
	 *  and the wallet answers a pending receipt instead of waiting on a node that never saw it — the
	 *  page holds a hash the node will only ever report as dropped. One shot. */
	dropNextSubmission = false

	/** Grants exactly what was asked, with every imported account — the suite's whole actor pool. */
	// biome-ignore lint/suspicious/noExplicitAny: the SDK's manifest/grant types are zod-inferred and not exported usably.
	override async requestCapabilities(manifest: any): Promise<any> {
		const accounts = await this.getAccounts()
		const declining = this.declineNextGrant
		this.declineNextGrant = false
		const granted = (manifest as Manifest).capabilities
			.filter((c) => !(declining && c.type === "contracts"))
			.map((c) =>
				c.type === "accounts" ? { ...c, canGet: c.canGet ?? true, canCreateAuthWit: c.canCreateAuthWit ?? false, accounts } : c,
			)
		return { version: "1.0", granted, wallet: { name: `Test wallet (${this.profile})`, version: "0.0.0" } }
	}

	// ── Wallet-specific RPCs (reachable only when the schema patch is loaded — never on `plain`) ──

	getWalletFeatures(): Promise<string[]> {
		return Promise.resolve([])
	}

	registerToken(account: AztecAddress, token: AztecAddress): Promise<void> {
		if (this.profile !== "full") throw unsupported("registerToken")
		this.registeredTokens.add(`${account.toString()}:${token.toString()}`)
		return Promise.resolve()
	}

	isTokenRegistered(token: AztecAddress): Promise<boolean> {
		if (this.profile !== "full") throw unsupported("isTokenRegistered")
		const suffix = `:${token.toString()}`
		return Promise.resolve([...this.registeredTokens].some((k) => k.endsWith(suffix)))
	}

	grantPublicAuthwit(): Promise<string> {
		throw unsupported("grantPublicAuthwit")
	}

	/** The complete address of an account this wallet holds, as `CompleteAddress.toString()` writes it. */
	async completeAddressOf(address: string): Promise<string> {
		const found = (await this.pxe.getRegisteredAccounts()).find((a) => a.address.toString() === address)
		if (!found) throw new Error(`test wallet: no account ${address}`)
		return found.toString()
	}

	sealValidityRequest(draft: string, tee: string): Promise<SealValidityResult> {
		if (this.profile !== "full") throw unsupported("sealValidityRequest")
		return sealValidity(draft, tee, {
			pin: this.teePin,
			endpoints: () => rollupEndpointsOf(this.aztecNode),
			readPin: (i, enclave) => readTeePin(i, enclave),
			consent: (c) => this.consent(c),
			held: async () => (await this.getAccounts()).map((a) => a.item.toString()),
			nhkOf: (account) => this.bridgeKeys.nhkOf(account),
			seal: sealRequest,
		})
	}

	/** The suite stands in for the user: every request is recorded, and approved unless a denial is armed. */
	private consent(c: ConsentRequest): Promise<boolean> {
		this.consents.push(c)
		const denied = this.denyNextConsent
		this.denyNextConsent = false
		return Promise.resolve(!denied)
	}

	/** The hand-off to the node is where the fees are final — the SDK completes them after `sendTx`'s
	 *  options — so that is where a submission is recorded. Observation only, unless the suite armed
	 *  a drop: then the recorded transaction is not forwarded at all. */
	private observeSubmissions(): void {
		const node = this.aztecNode
		const observed = new Proxy(node, {
			get: (target, prop, receiver) => {
				if (prop !== "sendTx") return Reflect.get(target, prop, receiver)
				return async (tx: Tx) => {
					const gas = tx.getGasSettings()
					this.submitted.push({
						hash: tx.getTxHash().toString(),
						feeLimit: gas.getFeeLimit().toBigInt(),
						daGas: Number(gas.gasLimits.daGas),
						l2Gas: Number(gas.gasLimits.l2Gas),
					})
					if (this.dropNextSubmission) {
						this.dropNextSubmission = false
						return
					}
					return (Reflect.get(target, "sendTx", target) as (t: Tx) => Promise<void>)(tx)
				}
			},
		})
		;(this as unknown as { aztecNode: unknown }).aztecNode = observed
	}

	override async sendTx<W extends InteractionWaitOptions = undefined>(
		payload: ExecutionPayload,
		opts: SendOptions<W>,
	): Promise<SendReturn<W>> {
		if (!this.dropNextSubmission || opts.wait === NO_WAIT) return super.sendTx(payload, opts)
		const { txHash, ...offchain } = await super.sendTx(payload, { ...opts, wait: NO_WAIT })
		return { receipt: new PendingTxReceipt(txHash, undefined), ...offchain } as unknown as SendReturn<W>
	}
}
