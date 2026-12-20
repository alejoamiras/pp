import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { bridgeDataV1, claimSecretHash, deriveClaimKey, deriveClaimSalt } from "@pp/bridge-spec"
import { bridgeMessageKey } from "@pp/bridge-spec/aztec"
import {
	type Address,
	encodeAbiParameters,
	encodeEventTopics,
	getAbiItem,
	type Hash,
	type Hex,
	hexToBigInt,
	keccak256,
	numberToHex,
	toHex,
	TransactionNotFoundError,
	TransactionReceiptNotFoundError,
	type WalletClient,
} from "viem"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { expect, vi } from "vitest"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { OUTPUT_SEED_SLOT } from "../output-seed"
import { predictPortal } from "../portal-address"
import type { StackManifest } from "../stack-manifest"
import type { KeyValueStore } from "../client/journal"
import { Preflights } from "../client/preflight"
import type { ResolverDeployment } from "../client/resolve"
import { type SessionPool, sessionFromPool } from "../client/session"
import type { SubmitContext, SubmitReader } from "../client/submit"
import { deploymentId, type PreparedBridgeSpend } from "../client/types"

/** A vector's payee word as an address; a word of 2^160 or more becomes 21 bytes, which the encoder refuses as it refuses the word. */
export const payeeOf = (word: string): Address => {
	const v = BigInt(word)
	return `0x${v.toString(16).padStart(v < 2n ** 160n ? 40 : 42, "0")}`
}

export const OWNER: Address = "0x00000000000000000000000000000000000000Ff"
export const SENDER: Address = "0x00000000000000000000000000000000000000e5"
export const SIGNATURE: Hex = `0x${"11".repeat(32)}${"22".repeat(32)}1b`
export const ASSET: Address = "0x00000000000000000000000000000000000000c3"
export const FACTORY: Address = "0x00000000000000000000000000000000000000f1"
export const IMPLEMENTATION: Address = "0x00000000000000000000000000000000000000b2"
/** The factory's clone for the asset, as the client's deployment check derives it. */
export const PORTAL: Address = predictPortal(FACTORY, IMPLEMENTATION, ASSET)
export const VAULT: Address = "0x00000000000000000000000000000000000000d4"
export const HUB: Hex = toHex(0x0b5n, { size: 32 })
export const SPENT_COMMITMENT = 123n
export const NULLIFIER = 456n
export const CLAIM_KEY = deriveClaimKey(SIGNATURE, OWNER)

export function manifest(hub: Hex = HUB): StackManifest {
	return {
		version: 1,
		chainId: 31337,
		l1Rpc: "http://127.0.0.1:8545",
		aztecNode: "http://127.0.0.1:8080",
		pool: {
			poolVault: VAULT,
			entrypoint: "0x00000000000000000000000000000000000000e1",
			aspRegistry: "0x00000000000000000000000000000000000000e2",
			keystore: "0x00000000000000000000000000000000000000e3",
			asset: ASSET,
			deployBlock: 1n,
			aspApiUrl: "http://127.0.0.1:3000",
		},
		bridge: {
			factory: FACTORY,
			portal: PORTAL,
			hub,
			token: toHex(7n, { size: 32 }),
			registry: toHex(0n, { size: 32 }),
			deployBlock: 100n,
			decimals: 6,
			nameWord: "0x0054657374000000000000000000000000000000000000000000000000000000",
			symbolWord: "0x0054535400000000000000000000000000000000000000000000000000000000",
		},
	}
}

export const DEPLOYMENT: ResolverDeployment & { id: string; maxBatch: number } = {
	portal: PORTAL,
	chainId: 31337,
	hub: HUB,
	rollupVersion: 1n,
	asset: ASSET,
	poolVault: VAULT,
	deployBlock: 100n,
	id: deploymentId({ chainId: 31337, portal: PORTAL, hub: HUB }),
	maxBatch: 1,
}

export function fakePool() {
	return {
		notes: vi.fn(async () => []),
		prepareSpend: vi.fn(async () => {
			throw new Error("unused")
		}),
		changeOpening: vi.fn(async () => {
			throw new Error("unused")
		}),
		nullifierOf: vi.fn(async () => NULLIFIER),
		assertRecoverable: vi.fn(async (_s: unknown) => {}),
		assertFresh: vi.fn(async (_s: unknown) => {}),
		registrationStep: vi.fn(async (_after?: bigint) => ({ status: "registered" as const })),
		prepareDeposit: vi.fn(async (_value: bigint) => {
			throw new Error("unused")
		}),
	} satisfies SessionPool
}

export const openSession = (pool: SessionPool = fakePool(), m: StackManifest = manifest()) => sessionFromPool(pool, m, OWNER, SIGNATURE)

/**
 * A spend whose bridge-side fields are canonical for `recipient`; pool-side checks are the fake pool's.
 * `note` picks another note of the owner: its commitment and nullifier are the defaults plus `note`.
 */
export async function bridgeSpend(
	recipient: AztecAddress,
	o: { amount?: bigint; salt?: bigint; note?: number } = {},
): Promise<PreparedBridgeSpend> {
	const amount = o.amount ?? 70n
	const spentCommitment = SPENT_COMMITMENT + BigInt(o.note ?? 0)
	const nullifier = NULLIFIER + BigInt(o.note ?? 0)
	const claimSalt = o.salt ?? deriveClaimSalt(CLAIM_KEY, spentCommitment)
	const secretHash = toHex(await claimSecretHash(claimSalt, recipient), { size: 32 })
	const change = { commitment: 9n, precommitment: 8n, label: 5n, value: 30n }
	return {
		proof: {
			pA: [1n, 2n],
			pB: [
				[3n, 4n],
				[5n, 6n],
			],
			pC: [7n, 8n],
			pubSignals: [[nullifier], [change.commitment], [10n], [11n], [12n], [amount], [hexToBigInt(ASSET)], [13n]],
		},
		noteData: [{ hint: toHex(1n, { size: 32 }), data: "0xab" }],
		processor: PORTAL,
		data: bridgeDataV1(secretHash),
		nullifier,
		spentCommitment,
		change,
		amount,
		asset: ASSET,
		aspRoot: 12n,
		secretHash,
		claimSalt,
		recipient,
	}
}

export function memoryStore(failWrite: (n: number) => boolean = () => false) {
	const values = new Map<string, string>()
	let writes = 0
	const store: KeyValueStore = {
		getItem: (k) => values.get(k) ?? null,
		setItem: (k, v) => {
			if (failWrite(++writes)) throw new Error("quota")
			values.set(k, v)
		},
		removeItem: (k) => void values.delete(k),
	}
	return { store, values }
}

const BRIDGED = getAbiItem({ abi: PROCESSOR_PORTAL_ABI, name: "BridgedFromPool" })

type SentCall = {
	args: readonly [{ pubSignals: readonly (readonly bigint[])[] }, unknown, Hex]
	account: { address: Address }
	chain: unknown
	gas: bigint
}
type Log = { blockNumber: bigint; transactionHash: Hash; removed: false; nullifier: bigint; topics: Hex[]; data: Hex }

/**
 * A reader's `request`, answering a raw `eth_blockNumber` with `head()`: the node's own head. Where a
 * test models viem's `getBlockNumber`, it serves an older head at any `cacheTime`, as a shared one can.
 */
export const headRequest = (head: () => bigint) =>
	(async ({ method }: { method: string }) => {
		if (method !== "eth_blockNumber") throw new Error(`unexpected ${method}`)
		return numberToHex(head())
	}) as never

/**
 * An error chain as another copy of viem builds it: viem's names and fields on plain errors, so no
 * class of this copy matches. `links` run outermost first.
 */
export function foreignError(...links: [name: string, fields?: object][]): Error {
	let cause: Error | undefined
	for (const [name, fields] of links.toReversed()) cause = Object.assign(new Error(name), { name, ...fields }, cause ? { cause } : {})
	return cause as Error
}

/** One L1 with the portal: what was sent, what landed, what is pending, and the logs the resolver reads. */
export class FakeChain {
	head = 200n
	spentAt = 0n
	readonly logs: Log[] = []
	readonly receipts = new Map<Hash, { status: "success" | "reverted"; blockNumber: bigint; transactionHash: Hash }>()
	readonly pending = new Set<Hash>()
	readonly simulate = vi.fn(async (_call: unknown) => ({}))
	/** What a send does once the wallet signed it; by default the bridge lands. */
	onSend: (call: SentCall, hash: Hash) => Promise<void> | void = (call, hash) => this.land(call.args[2], hash, call.args[0].pubSignals)

	async land(secretHash: Hex, hash: Hash, signals: readonly (readonly bigint[])[]): Promise<void> {
		const e = {
			nullifier: signals[0]?.[0] as bigint,
			changeCommitment: signals[1]?.[0] as bigint,
			amount: signals[5]?.[0] as bigint,
			leafIndex: 3n,
		}
		const messageKey = await bridgeMessageKey(DEPLOYMENT, e, hexToBigInt(secretHash))
		this.head += 1n
		this.logs.push({
			blockNumber: this.head,
			transactionHash: hash,
			removed: false,
			nullifier: e.nullifier,
			topics: encodeEventTopics({ abi: [BRIDGED], args: { messageKey, nullifier: e.nullifier } }) as Hex[],
			data: encodeAbiParameters(
				[{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
				[e.leafIndex, e.changeCommitment, e.amount],
			),
		})
		this.receipts.set(hash, { status: "success", blockNumber: this.head, transactionHash: hash })
	}

	revert(hash: Hash): void {
		this.head += 1n
		this.receipts.set(hash, { status: "reverted", blockNumber: this.head, transactionHash: hash })
	}

	readonly reader: SubmitReader = {
		request: headRequest(() => this.head),
		// viem ORs an array given for an indexed argument.
		getLogs: (async (q: { fromBlock: bigint; toBlock: bigint; args: { nullifier: bigint | bigint[] } }) =>
			this.logs.filter(
				(l) =>
					l.blockNumber >= q.fromBlock &&
					l.blockNumber <= q.toBlock &&
					([q.args.nullifier].flat() as bigint[]).includes(l.nullifier),
			)) as never,
		readContract: (async () => this.spentAt) as never,
		getTransaction: (async ({ hash }: { hash: Hash }) => {
			if (!this.pending.has(hash) && !this.receipts.has(hash)) throw new TransactionNotFoundError({ hash })
			return { from: SENDER, to: PORTAL, input: "0x", gas: 1n }
		}) as never,
		getTransactionReceipt: (async ({ hash }: { hash: Hash }) => {
			const r = this.receipts.get(hash)
			if (!r) throw new TransactionReceiptNotFoundError({ hash })
			return r
		}) as never,
		call: (async () => ({})) as never,
		simulateContract: ((call: unknown) => this.simulate(call)) as never,
		estimateContractGas: (async () => 100_000n) as never,
		waitForTransactionReceipt: (async ({ hash }: { hash: Hash }) => {
			const r = this.receipts.get(hash)
			if (!r) throw new Error("timed out")
			return r
		}) as never,
	}

	readonly writeContract = vi.fn(async (call: SentCall): Promise<Hash> => {
		const hash = keccak256(toHex(this.writeContract.mock.calls.length))
		this.pending.add(hash)
		await this.onSend(call, hash)
		return hash
	})

	wallet(address: Address = SENDER): WalletClient {
		return {
			account: { address, type: "json-rpc" },
			chain: { id: 31337 },
			getChainId: async () => 31337,
			writeContract: this.writeContract,
		} as unknown as WalletClient
	}
}

/** The network `DEPLOYMENT` is on, as preflight records it. */
export const NETWORK = { chainId: 31337n, version: 1n }

/** An Aztec wallet on `NETWORK` that lists `accounts`; mutate the array to drop one, or `version` to move it. */
export function aztecWallet(accounts: AztecAddress[]) {
	const w = {
		chainId: NETWORK.chainId,
		version: NETWORK.version,
		getAccounts: async () => accounts.map((item) => ({ alias: "", item })),
		getChainInfo: async () => ({ chainId: { toBigInt: () => w.chainId }, version: { toBigInt: () => w.version } }),
	}
	return w
}

export function context(chain: FakeChain, store: KeyValueStore, preflights = new Preflights()): SubmitContext {
	return {
		deployment: DEPLOYMENT,
		reader: chain.reader,
		store,
		preflights,
		sponsorCovers: vi.fn(async () => {}),
		reprove: vi.fn(async (_s, spend) => spend),
		receiptTimeoutMs: 1_000,
	}
}

export const randomRecipient = () => AztecAddress.random()

/** The smallest x that is no point's x coordinate on the curve: an address that fails `isValid()`. */
export async function offCurveAddress(): Promise<AztecAddress> {
	for (let x = 1n; ; x++) {
		const a = AztecAddress.fromBigIntUnsafe(x)
		if (!(await a.isValid())) return a
	}
}

/** `p` carries exactly one capsule: a nonzero output seed for `token`, which the token's protected outputs need. */
export function expectSeedFor(p: ExecutionPayload, token: string): void {
	expect(p.capsules).toHaveLength(1)
	const [seed] = p.capsules
	expect(seed?.contractAddress.toString()).toBe(AztecAddress.fromStringUnsafe(token).toString())
	expect(seed?.storageSlot.equals(OUTPUT_SEED_SLOT)).toBe(true)
	expect(seed?.data).toHaveLength(1)
	expect(seed?.data[0]?.isZero()).toBe(false)
}
