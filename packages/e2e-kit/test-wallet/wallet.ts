/**
 * An `@aztec-labs/wallets` embedded wallet with the two things the app needs from a wallet-sdk wallet
 * and the base class does not give it: a capability grant, and — per profile — the wallet-specific
 * RPCs. The profile only DECORATES a standard wallet; every bridge transaction still runs through
 * the stock `BaseWallet` path, which is what the suite is testing the app against. The `full`
 * profile also answers a page's simulations only as `page-calls.ts` allows.
 */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import {
	getContractInstanceFromInstantiationParams,
	type InteractionWaitOptions,
	NO_WAIT,
	type SendReturn,
} from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ProfileOptions, SendOptions, SimulateOptions } from "@aztec-labs/aztec.js/wallet"
import { SPONSORED_FPC_SALT } from "@aztec-labs/constants"
import { SponsoredFPCContract } from "@aztec-labs/noir-contracts.js/SponsoredFPC"
import type { CompleteAddress } from "@aztec-labs/stdlib/contract"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { type ExecutionPayload, PendingTxReceipt, type Tx } from "@aztec-labs/stdlib/tx"
import { EmbeddedWallet } from "@aztec-labs/wallets/embedded"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import { rollupEndpointsOf } from "@pp/bridge-core/generation-bindings"
import { type DeploymentTeePin, readTeePin } from "@pp/bridge-core/tee-pin"
import { creationOf, simulatedEffectsOf, validityLinkOf } from "@pp/bridge-core/validity-request"
import type { Hex } from "viem"
import type { SealSpendResult, SendSealedSpendResult } from "@pp/bridge-core/wallet-schema"
import { readRootRecord } from "@pp/label-paths"
import { sealRequest } from "@pp/tee-seal"
import { BridgeKeys } from "./bridge-keys"
import type { ConsentRequest } from "./consent"
import { heldNotes } from "./debug-notes"
import { pageProfile, pageSimulation } from "./page-calls"
import type { Seed, TestWalletIdentity, TestWalletProfile } from "./profile"
import { type SealSpendDeps, type SpendSetup, type SpendSimulation, SpendSeals, sealSpend } from "./seal-spend"
import { type SpendConfig, spendConfigOf } from "./spend-config"
import { SpendSends } from "./spend-sends"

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
	/** The node's URL, for the reads label-paths makes by plain JSON-RPC. */
	private nodeUrl = ""
	/** The SponsoredFPC the wallet knows, which pays every spend's fee. */
	private feePayer: Hex = "0x"
	private readonly spendSeals = new SpendSeals()
	/** The send-time check; `null` unless the generation names a policy signer. */
	private sends: SpendSends | null = null
	private imported = 0

	static async createFor(profile: TestWalletProfile, identity: TestWalletIdentity): Promise<TestWallet> {
		// Ephemeral: nothing outlives the page. Proving off: the local network synthesizes proofs.
		const wallet = await TestWallet.create(identity.nodeUrl, { ephemeral: true, pxe: { proverEnabled: false } })
		wallet.observeSubmissions()
		wallet.profile = profile
		wallet.teePin = identity.tee && identity.l1Rpc !== null ? { ...identity.tee, l1Rpc: identity.l1Rpc } : null
		wallet.spend = spendConfigOf(identity)
		wallet.nodeUrl = identity.nodeUrl
		wallet.sends = wallet.spendSends()
		// A wallet on a network with a sponsor knows the SponsoredFPC — a dApp names it as payer and
		// never registers it. The local network pre-deploys it at the protocol salt.
		const sponsor = await getContractInstanceFromInstantiationParams(SponsoredFPCContract.artifact, {
			salt: new Fr(SPONSORED_FPC_SALT),
		})
		await wallet.registerContract(sponsor, SponsoredFPCContract.artifact)
		wallet.feePayer = sponsor.address.toString() as Hex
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

	sealSpendRequest(intent: string, tee: string): Promise<SealSpendResult> {
		if (this.profile !== "full") throw unsupported("sealSpendRequest")
		return sealSpend(intent, tee, this.spendDeps(), this.spendSeals)
	}

	/** Sends the sealed spend `handle` names, once `answer` opens to its S1 (`SpendSends.sendSealed`). */
	sendSealedSpend(handle: string, answer: string): Promise<SendSealedSpendResult> {
		if (this.profile !== "full") throw unsupported("sendSealedSpend")
		if (!this.sends) return Promise.resolve({ ok: false, refusal: "SPEND_SEND_REFUSED" })
		return this.sends.sendSealed(
			handle,
			answer,
			async (payload, from) => (await this.sendAsBuilt(payload, { from, wait: NO_WAIT })).txHash,
		)
	}

	override simulateTx(payload: ExecutionPayload, opts: SimulateOptions) {
		const simulate = () => super.simulateTx(payload, opts)
		if (this.profile !== "full") return simulate()
		return pageSimulation(payload, opts, async () => (await this.getAccounts()).map((a) => a.item), simulate)
	}

	override profileTx(payload: ExecutionPayload, opts: ProfileOptions) {
		return this.profile === "full" ? pageProfile(payload, opts) : super.profileTx(payload, opts)
	}

	private spendDeps(): SealSpendDeps {
		return {
			setup: this.spendSetup(),
			endpoints: () => rollupEndpointsOf(this.aztecNode),
			readPin: (i, enclave) => readTeePin(i, enclave),
			consent: (c) => this.consent(c),
			held: async () => (await this.getAccounts()).map((a) => a.item.toString()),
			nhkOf: (account) => this.bridgeKeys.nhkOf(account),
			completeAddressOf: (account) => this.registeredAccount(account),
			simulate: (payload, from, bridge) => this.simulateSpend(payload, from, bridge),
			notes: (token, owner) => heldNotes(this.pxe.debug, token, owner),
			node: this.aztecNode,
			seal: sealRequest,
			now: () => Date.now(),
			handle: () => crypto.getRandomValues(new Uint8Array(16)),
		}
	}

	/** The run's deployment as a spend reads it; `null` when the run pins no enclave, deploys no bridge or names no L1 RPC. */
	private spendSetup(): SpendSetup | null {
		const { manifest, l1 } = this.spend
		if (!this.teePin || !manifest?.bridge || !l1) return null
		const { hub, token, portal, registry } = manifest.bridge
		return {
			pin: this.teePin,
			bridge: { hub, token, portal },
			feePayer: this.feePayer,
			link: (rollupVersion) => validityLinkOf({ manifest, rollupVersion, reader: l1(), node: this.aztecNode }),
			creation: (core, t0, anchor) => creationOf(this.aztecNode, l1(), core, t0, anchor),
			rootRecord: (at) => readRootRecord({ aztecNode: this.nodeUrl, registry, at }),
		}
	}

	/** The send-time check of a policy generation; `null` on any other. */
	private spendSends(): SpendSends | null {
		if (!this.spend.policy) return null
		const setup = this.spendSetup()
		const l1 = this.spend.l1
		if (!setup || !l1) throw new Error("test wallet: a policy generation needs its link, its enclave pin and an L1 RPC")
		return new SpendSends({
			hub: AztecAddress.fromStringUnsafe(setup.bridge.hub),
			token: AztecAddress.fromStringUnsafe(setup.bridge.token),
			teeRegistry: setup.pin.pin.teeRegistry,
			l1,
			node: this.aztecNode,
			kept: this.spendSeals.kept,
			recipient: () => this.spendSeals.recipient,
			now: () => Date.now(),
		})
	}

	private async registeredAccount(account: AztecAddress): Promise<CompleteAddress> {
		const found = (await this.pxe.getRegisteredAccounts()).find((a) => a.address.equals(account))
		if (!found) throw new Error("test wallet: no such account")
		return found
	}

	/** `payload` simulated from `from`, once the PXE holds the hub and the token: the node's instances, registered if missing. */
	private async simulateSpend(payload: ExecutionPayload, from: AztecAddress, bridge: SpendSetup["bridge"]): Promise<SpendSimulation> {
		for (const [address, artifact] of [
			[bridge.hub, tokenBridgeHubArtifact],
			[bridge.token, labelledTokenArtifact],
		] as const) {
			const at = AztecAddress.fromStringUnsafe(address)
			if ((await this.getContractMetadata(at)).instance) continue
			const instance = await this.aztecNode.getContract(at)
			if (!instance) throw new Error("test wallet: the node serves no instance the spend calls")
			await this.registerContract(instance, artifact)
		}
		// The base class's simulation: the page-facing one answers the preflight's payload alone.
		const simulation = await super.simulateTx(payload, { from })
		const p = simulation.publicInputs
		return { anchor: p.constants.anchorBlockHeader, effects: simulatedEffectsOf(p), offchainEffects: simulation.offchainEffects }
	}

	/** The suite stands in for the user: every request is recorded, and approved unless a denial is armed. */
	private consent(c: ConsentRequest): Promise<boolean> {
		this.consents.push(c)
		const denied = this.denyNextConsent
		this.denyNextConsent = false
		return Promise.resolve(!denied)
	}

	/** The hand-off to the node is where the fees are final — the SDK completes them after `sendTx`'s
	 *  options — so that is where a submission is recorded, once a policy generation's send-time check
	 *  passed it. Observation only, unless the suite armed a drop: then the recorded transaction is not
	 *  forwarded at all. */
	private observeSubmissions(): void {
		const node = this.aztecNode
		const observed = new Proxy(node, {
			get: (target, prop, receiver) => {
				if (prop !== "sendTx") return Reflect.get(target, prop, receiver)
				return async (tx: Tx) => {
					const forward = () => this.forward(target, tx)
					return this.sends ? this.sends.submit(tx, forward) : forward()
				}
			},
		})
		;(this as unknown as { aztecNode: unknown }).aztecNode = observed
	}

	private async forward(node: AztecNode, tx: Tx): Promise<void> {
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
		await node.sendTx(tx)
	}

	/** On a policy generation, every send runs under the send-time check (`SpendSends`), which refuses a spend here. */
	override sendTx<W extends InteractionWaitOptions = undefined>(payload: ExecutionPayload, opts: SendOptions<W>): Promise<SendReturn<W>> {
		if (!this.sends) return this.sendAsBuilt(payload, opts)
		return this.sends.send(payload, () => this.sendAsBuilt(payload, opts))
	}

	private async sendAsBuilt<W extends InteractionWaitOptions = undefined>(
		payload: ExecutionPayload,
		opts: SendOptions<W>,
	): Promise<SendReturn<W>> {
		if (!this.dropNextSubmission || opts.wait === NO_WAIT) return super.sendTx(payload, opts)
		const { txHash, ...offchain } = await super.sendTx(payload, { ...opts, wait: NO_WAIT })
		return { receipt: new PendingTxReceipt(txHash, undefined), ...offchain } as unknown as SendReturn<W>
	}
}
