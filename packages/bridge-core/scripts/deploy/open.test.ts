import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { ProtocolContractAddress } from "@aztec-labs/protocol-contracts"
import {
	DelayedPublicMutableValues,
	DelayedPublicMutableValuesWithHash,
	ScheduledDelayChange,
	ScheduledValueChange,
} from "@aztec-labs/stdlib/delayed-public-mutable"
import { computeInitializationHashFromEncodedArgs } from "@aztec-labs/stdlib/contract"
import { deriveStorageSlotInMap } from "@aztec-labs/stdlib/hash"
import {
	type Address,
	BaseError,
	getContractAddress,
	decodeFunctionData,
	type Hex,
	HttpRequestError,
	keccak256,
	pad,
	RpcRequestError,
	size,
	TransactionReceiptNotFoundError,
	toHex,
} from "viem"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { tokenBridgeHubArtifact } from "../../src/artifacts"
import { aspRootRegistryArtifact } from "../../src/asp-registry-artifact"
import { UPDATE_DELAY } from "../../src/class-lock"
import { PORTAL_FACTORY_ABI } from "../../src/factory-abi"
import { ASP_REGISTRY_CONSTRUCTOR } from "../../src/client/validity-request/link"
import { hubTokenOfSlot } from "../../src/hub-l2"
import { NO_HUB_TEE } from "@pp/bridge-spec/aztec"
import { artifactClassIds, deriveHub, registryClassId } from "../generation"
import {
	checkBeforeOpen,
	type GuardianL1,
	type GuardianWallet,
	type OpenCaps,
	type OpenContext,
	OpenRefusedError,
	openDeployedEntries,
	PauseError,
	PauseRefusedError,
	type PauseSigning,
	pauseEntries,
} from "./open"

const CHAIN = 11155111
const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address
const w = (n: number) => toHex(BigInt(n), { size: 32 })
const FACTORY = a(0xf0)
const IMPL = getContractAddress({ from: FACTORY, nonce: 1n }).toLowerCase() as Address
const ROLLUP = { l1Registry: a(0x1e), rollup: a(0x10), inbox: a(0x11), outbox: a(0x12), rollupVersion: 7n }
const ASSET = a(0xa5)
const PORTAL = a(0xa6)
const TEE = a(0x7e)
const GUARDIAN = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address
const REGISTRY = w(0xe9)
const TOKEN = w(0x70)
const ROLES = { admin: w(0xad), poster: w(0xb0), birthIntake: w(0xb1) }
const ASP = { aspSigner: a(0xa5a5), aspWindowSec: 900 }
const REGISTRY_ARGS = { ...ROLES, ...ASP }
const HEAD = { number: 100n, hash: w(0x100) }
const portalSlot = (token: Hex) => deriveStorageSlotInMap(tokenBridgeHubArtifact.storageLayout.portal_of!.slot, Fr.fromHexString(token))

type World = {
	ctx: OpenContext
	l1Reads: Record<string, unknown>
	/** Code by lower-case address; absent, none. */
	code: Map<string, Hex>
	storage: Map<string, Hex>
	classes: Map<string, string>
	/** The instance hashes the node reports by address; absent, both zero. */
	inits: Map<string, { initializationHash: Fr; immutablesHash: Fr }>
	head: { hash: Hex }
	/** The block every L1 contract read named. */
	pins: { blockHash?: Hex; requireCanonical?: boolean }[]
}
let ids: { tokenClassId: string; hubClassId: string; registryClassId: string; hub: Hex; registryInit: Fr }

beforeAll(async () => {
	const { tokenClassId, hubClassId } = await artifactClassIds()
	ids = {
		tokenClassId,
		hubClassId,
		registryClassId: await registryClassId(),
		hub: (await deriveHub(tokenClassId, FACTORY, REGISTRY, NO_HUB_TEE)).address.toString() as Hex,
		registryInit: await computeInitializationHashFromEncodedArgs(
			ASP_REGISTRY_CONSTRUCTOR,
			[ROLES.admin, ROLES.poster, ROLES.birthIntake, ASP.aspSigner, ASP.aspWindowSec].map((v) => new Fr(BigInt(v))),
		),
	}
})

const LOCKS = {
	locked: new DelayedPublicMutableValues(ScheduledValueChange.empty(1), new ScheduledDelayChange(86_400n, UPDATE_DELAY, 1_000n)),
	unlocked: DelayedPublicMutableValues.empty(1),
	updating: new DelayedPublicMutableValues(
		new ScheduledValueChange([Fr.ZERO], [new Fr(7n)], 2n ** 32n - 1n),
		new ScheduledDelayChange(86_400n, UPDATE_DELAY, 1_000n),
	),
}

/** Writes `instance`'s entry in the protocol's instance registry, which the fake node serves as public storage. */
async function setLock(storage: Map<string, Hex>, instance: string, lock: keyof typeof LOCKS): Promise<void> {
	const { delayedPublicMutableSlot } = await DelayedPublicMutableValuesWithHash.getContractUpdateSlots(
		AztecAddress.fromStringUnsafe(instance),
	)
	const registry = ProtocolContractAddress.ContractInstanceRegistry.toString()
	LOCKS[lock].toFields().forEach((field, i) => {
		storage.set(`${registry}:${new Fr(delayedPublicMutableSlot.toBigInt() + BigInt(i)).toString()}`, field.toString() as Hex)
	})
}

async function world(): Promise<World> {
	const l1Reads: Record<string, unknown> = {
		[`${ROLLUP.l1Registry}.getCanonicalRollup`]: ROLLUP.rollup,
		[`${ROLLUP.rollup}.getInbox`]: ROLLUP.inbox,
		[`${ROLLUP.rollup}.getOutbox`]: ROLLUP.outbox,
		[`${ROLLUP.rollup}.getVersion`]: ROLLUP.rollupVersion,
		[`${FACTORY}.IMPLEMENTATION`]: IMPL,
		[`${FACTORY}.L2_HUB`]: ids.hub,
		[`${FACTORY}.owner`]: GUARDIAN,
		[`${FACTORY}.INBOX`]: ROLLUP.inbox,
		[`${FACTORY}.ROLLUP_VERSION`]: ROLLUP.rollupVersion,
		[`${FACTORY}.portalOf`]: PORTAL,
		[`${FACTORY}.pendingOwner`]: a(0),
		[`${IMPL}.FACTORY`]: FACTORY,
		[`${IMPL}.L2_HUB`]: ids.hub,
		[`${IMPL}.INBOX`]: ROLLUP.inbox,
		[`${IMPL}.OUTBOX`]: ROLLUP.outbox,
		[`${IMPL}.ROLLUP_VERSION`]: ROLLUP.rollupVersion,
		[`${IMPL}.ROLLUP`]: ROLLUP.rollup,
		[`${IMPL}.POOL`]: a(0x9001),
		[`${IMPL}.TEE_REGISTRY`]: TEE,
		[`${PORTAL}.underlying`]: ASSET,
	}
	const code = new Map<string, Hex>([[TEE, "0x6001"]])
	const tokenSlot = await deriveStorageSlotInMap(hubTokenOfSlot(), EthAddress.fromString(ASSET))
	const slot = (n: "admin" | "poster" | "birth_intake") => aspRootRegistryArtifact.storageLayout[n]?.slot.toString()
	const storage = new Map<string, Hex>([
		[`${ids.hub}:${tokenSlot.toString()}`, TOKEN],
		[`${ids.hub}:${(await portalSlot(TOKEN)).toString()}`, pad(PORTAL)],
		[`${REGISTRY}:${slot("admin")}`, ROLES.admin],
		[`${REGISTRY}:${slot("poster")}`, ROLES.poster],
		[`${REGISTRY}:${slot("birth_intake")}`, ROLES.birthIntake],
	])
	await setLock(storage, ids.hub, "locked")
	await setLock(storage, REGISTRY, "locked")
	const classes = new Map([
		[ids.hub, ids.hubClassId],
		[TOKEN, ids.tokenClassId],
		[REGISTRY, ids.registryClassId],
	])
	const inits: World["inits"] = new Map([[REGISTRY, { initializationHash: ids.registryInit, immutablesHash: Fr.ZERO }]])
	const head = { hash: HEAD.hash as Hex }
	const pins: World["pins"] = []
	const ctx: OpenContext = {
		chainId: CHAIN,
		l1: {
			getChainId: async () => CHAIN,
			getBlock: (async (q: { blockTag?: string; blockNumber?: bigint }) => {
				if (q.blockTag && q.blockTag !== "latest") throw new Error(`the open check read ${q.blockTag}`)
				return q.blockTag ? { number: HEAD.number, hash: HEAD.hash } : { number: q.blockNumber, hash: head.hash }
			}) as never,
			readContract: (async (q: { address: string; functionName: string; blockHash?: Hex; requireCanonical?: boolean }) => {
				const key = `${q.address.toLowerCase()}.${q.functionName}`
				if (!(key in l1Reads)) throw new Error(`unexpected read ${key}`)
				pins.push({ blockHash: q.blockHash, requireCanonical: q.requireCanonical })
				return l1Reads[key]
			}) as never,
			getCode: (async (q: { address: string; blockHash?: Hex; requireCanonical?: boolean }) => {
				pins.push({ blockHash: q.blockHash, requireCanonical: q.requireCanonical })
				return code.get(q.address.toLowerCase())
			}) as never,
		},
		node: {
			getNodeInfo: async () => ({
				l1ChainId: CHAIN,
				rollupVersion: Number(ROLLUP.rollupVersion),
				l1ContractAddresses: {
					registryAddress: ROLLUP.l1Registry,
					rollupAddress: ROLLUP.rollup,
					inboxAddress: ROLLUP.inbox,
					outboxAddress: ROLLUP.outbox,
				},
			}),
			getContract: async (addr) => {
				const id = classes.get(addr.toString())
				const hashes = inits.get(addr.toString()) ?? { initializationHash: Fr.ZERO, immutablesHash: Fr.ZERO }
				return id ? { currentContractClassId: { toString: () => id }, ...hashes } : undefined
			},
			getContractClass: async (id) => (id.toString() === ids.tokenClassId ? {} : undefined),
			getPublicStorageAt: async (_b, contract, s) => Fr.fromHexString(storage.get(`${contract.toString()}:${s.toString()}`) ?? w(0)),
		},
		factory: FACTORY,
		portals: [{ asset: ASSET, portal: PORTAL, l2Token: TOKEN }],
		hub: ids.hub,
		registry: REGISTRY,
		registryArgs: REGISTRY_ARGS,
		expected: { guardian: GUARDIAN, pool: a(0x9001), rollup: ROLLUP, registryRoles: ROLES, asp: ASP, hubTee: NO_HUB_TEE },
	}
	return { ctx, l1Reads, code, storage, classes, inits, head, pins }
}

const refusedAt = (check: RegExp) => expect.objectContaining({ name: "OpenRefusedError", check: expect.stringMatching(check) })

describe("checkBeforeOpen", () => {
	it("passes a generation that matches every expectation, reading all of L1 at one head's hash", async () => {
		const { ctx, pins } = await world()
		await expect(checkBeforeOpen(ctx)).resolves.toBeUndefined()
		expect(pins.length).toBeGreaterThan(15)
		expect(pins).toEqual(pins.map(() => ({ blockHash: HEAD.hash, requireCanonical: true })))
	})

	it("refuses a registry that moved to a new rollup, even with an older finalized head, and a node on the old one", async () => {
		const moved = await world()
		moved.l1Reads[`${ROLLUP.l1Registry}.getCanonicalRollup`] = a(0x20)
		await expect(checkBeforeOpen(moved.ctx)).rejects.toEqual(refusedAt(/getCanonicalRollup/))
		const stale = await world()
		const info = await stale.ctx.node.getNodeInfo()
		stale.ctx.node.getNodeInfo = async () => ({ ...info, l1ContractAddresses: { ...info.l1ContractAddresses, inboxAddress: a(0x21) } })
		await expect(checkBeforeOpen(stale.ctx)).rejects.toEqual(refusedAt(/node\.inbox/))
	})

	it("refuses another chain on the reader or the node", async () => {
		const reader = await world()
		reader.ctx.l1.getChainId = async () => 1
		await expect(checkBeforeOpen(reader.ctx)).rejects.toEqual(refusedAt(/l1\.chainId/))
		const node = await world()
		const info = await node.ctx.node.getNodeInfo()
		node.ctx.node.getNodeInfo = async () => ({ ...info, l1ChainId: 1 })
		await expect(checkBeforeOpen(node.ctx)).rejects.toEqual(refusedAt(/node\.l1ChainId/))
	})

	it("refuses no portals, a zero registry with roles, a record or a pair, other roles, another registry class and a pending owner", async () => {
		const none = await world()
		await expect(checkBeforeOpen({ ...none.ctx, portals: [] })).rejects.toEqual(refusedAt(/portals/))

		const zero = await world()
		const zeroHub = (await deriveHub(ids.tokenClassId, FACTORY, w(0), NO_HUB_TEE)).address.toString()
		zero.l1Reads[`${FACTORY}.L2_HUB`] = zeroHub
		zero.l1Reads[`${IMPL}.L2_HUB`] = zeroHub
		zero.classes.set(zeroHub, ids.hubClassId)
		await setLock(zero.storage, zeroHub, "locked")
		const tokenSlot = await deriveStorageSlotInMap(hubTokenOfSlot(), EthAddress.fromString(ASSET))
		zero.storage.set(`${zeroHub}:${tokenSlot.toString()}`, TOKEN)
		zero.storage.set(`${zeroHub}:${(await portalSlot(TOKEN)).toString()}`, pad(PORTAL))
		const zeroCtx = { ...zero.ctx, hub: zeroHub as Hex, registry: w(0) }
		await expect(checkBeforeOpen(zeroCtx)).rejects.toEqual(refusedAt(/^registry$/))
		const { registryRoles: _, ...noRoles } = zeroCtx.expected
		const { asp: __, ...bare } = noRoles
		await expect(checkBeforeOpen({ ...zeroCtx, registryArgs: undefined, expected: bare })).resolves.toBeUndefined()
		for (const named of [
			{ registryArgs: undefined, expected: { ...bare, registryRoles: ROLES } },
			{ registryArgs: REGISTRY_ARGS, expected: bare },
			{ registryArgs: undefined, expected: { ...bare, asp: ASP } },
		])
			await expect(checkBeforeOpen({ ...zeroCtx, ...named })).rejects.toEqual(refusedAt(/^registry$/))

		const rotated = await world()
		rotated.ctx.expected.registryRoles = { ...ROLES, poster: w(0xbad) }
		await expect(checkBeforeOpen(rotated.ctx)).rejects.toEqual(refusedAt(/registry\.poster/))

		const otherClass = await world()
		otherClass.classes.set(REGISTRY, ids.tokenClassId)
		await expect(checkBeforeOpen(otherClass.ctx)).rejects.toEqual(refusedAt(/registry class/))

		const pending = await world()
		pending.l1Reads[`${FACTORY}.pendingOwner`] = a(0xbeef)
		await expect(checkBeforeOpen(pending.ctx)).rejects.toEqual(refusedAt(/pendingOwner/))
	})

	it("refuses a registry its recorded arguments do not initialize, a record without the ASP key and window, and another pair than expected", async () => {
		const otherWindow = await world()
		otherWindow.ctx.registryArgs = { ...REGISTRY_ARGS, aspWindowSec: 901 }
		await expect(checkBeforeOpen(otherWindow.ctx)).rejects.toEqual(refusedAt(/^registry initializationHash$/))
		const immutables = await world()
		immutables.inits.set(REGISTRY, { initializationHash: ids.registryInit, immutablesHash: new Fr(1n) })
		await expect(checkBeforeOpen(immutables.ctx)).rejects.toEqual(refusedAt(/^registry immutablesHash$/))
		const beforeAsp = await world()
		beforeAsp.ctx.registryArgs = ROLES
		await expect(checkBeforeOpen(beforeAsp.ctx)).rejects.toEqual(refusedAt(/^registry args$/))
		for (const asp of [ASP, undefined]) {
			const unrecorded = await world()
			unrecorded.ctx.registryArgs = undefined
			unrecorded.ctx.expected.asp = asp
			await expect(checkBeforeOpen(unrecorded.ctx), `expected ${asp ? "a pair" : "none"}`).rejects.toEqual(
				refusedAt(/^registry args$/),
			)
		}
		for (const [asp, check] of [
			[{ ...ASP, aspSigner: a(0xbad) }, /^registry ASP key$/],
			[{ ...ASP, aspWindowSec: 901 }, /^registry ASP window$/],
		] as const) {
			const other = await world()
			other.ctx.expected.asp = asp
			await expect(checkBeforeOpen(other.ctx)).rejects.toEqual(refusedAt(check))
		}
		const expected = await world()
		expected.ctx.expected.asp = { ...ASP, aspSigner: ASP.aspSigner.toUpperCase().replace("0X", "0x") as Address }
		await expect(checkBeforeOpen(expected.ctx)).resolves.toBeUndefined()
	})

	it("refuses a hub or a registry without its constructor's class-update lock, or with a class update scheduled", async () => {
		for (const [who, instance] of [
			["hub", ids.hub],
			["registry", REGISTRY],
		] as const) {
			for (const [lock, reason] of [
				["unlocked", /update delay unset/],
				["updating", /class update is scheduled/],
			] as const) {
				const lost = await world()
				await setLock(lost.storage, instance, lock)
				const refused = expect.objectContaining({ check: `${who} class lock`, message: expect.stringMatching(reason) })
				await expect(checkBeforeOpen(lost.ctx), `${who} ${lock}`).rejects.toEqual(refused)
			}
		}
		// A local open names no roles; the lock is checked all the same.
		const noRoles = await world()
		await setLock(noRoles.storage, REGISTRY, "unlocked")
		const { registryRoles: _, ...expected } = noRoles.ctx.expected
		await expect(checkBeforeOpen({ ...noRoles.ctx, expected })).rejects.toEqual(refusedAt(/^registry class lock$/))
	})

	it("refuses a hub that is not the factory's derived one, a legacy hub class, a token not bound, and a reorged head", async () => {
		const otherHub = await world()
		await expect(checkBeforeOpen({ ...otherHub.ctx, registry: w(0xe8) })).rejects.toEqual(refusedAt(/hub address/))
		// A checked pair is held to the deploy's enclave registry, which must be named, and that registry's recipient on
		// L1, before the address that commits to it: the unchecked hub, expected as a checked one, fails at its address.
		const pairOf = async (hubTee: { teeRegistry: string; teeL2Recipient: string }, teeRegistry?: string) => {
			const t = await world()
			t.l1Reads[`${TEE}.L2_RECIPIENT`] = w(0x2e)
			const expected = { ...t.ctx.expected, hubTee, ...(teeRegistry ? { teeRegistry: teeRegistry as typeof TEE } : {}) }
			return checkBeforeOpen({ ...t.ctx, expected })
		}
		const pair = { teeRegistry: TEE, teeL2Recipient: w(0x2e) }
		await expect(pairOf(pair)).rejects.toEqual(refusedAt(/^hub TEE registry$/))
		await expect(pairOf({ ...pair, teeRegistry: a(0x7ee) }, TEE)).rejects.toEqual(refusedAt(/^hub TEE registry$/))
		await expect(pairOf({ ...pair, teeL2Recipient: w(0x2f) }, TEE)).rejects.toEqual(refusedAt(/^hub TEE recipient$/))
		await expect(pairOf({ ...pair, teeL2Recipient: w(0) }, TEE)).rejects.toEqual(refusedAt(/^hub TEE pair$/))
		await expect(pairOf({ ...pair, teeL2Recipient: `0x${"f".repeat(64)}` }, TEE)).rejects.toEqual(refusedAt(/^hub TEE pair$/))
		await expect(pairOf({ ...pair, teeRegistry: "0x7ee" }, TEE)).rejects.toEqual(refusedAt(/^hub TEE pair$/))
		await expect(pairOf(pair, TEE)).rejects.toEqual(refusedAt(/^hub address$/))
		const legacy = await world()
		legacy.classes.set(ids.hub, w(0x1e9))
		await expect(checkBeforeOpen(legacy.ctx)).rejects.toThrow(/v1 class/)
		const unbound = await world()
		await expect(checkBeforeOpen({ ...unbound.ctx, portals: [{ asset: ASSET, portal: PORTAL, l2Token: w(0x71) }] })).rejects.toEqual(
			refusedAt(/token_of/),
		)
		const reorged = await world()
		reorged.head.hash = w(0x101)
		await expect(checkBeforeOpen(reorged.ctx)).rejects.toEqual(refusedAt(/l1 head/))
	})

	it("refuses an implementation on another rollup or enclave registry, and one whose registry holds no code", async () => {
		const mismatch = (binding: string) => expect.objectContaining({ name: "BindingMismatchError", binding })
		const rollup = await world()
		rollup.l1Reads[`${IMPL}.ROLLUP`] = a(0x20)
		await expect(checkBeforeOpen(rollup.ctx)).rejects.toEqual(mismatch("implementation.ROLLUP"))
		const expected = await world()
		await expect(checkBeforeOpen({ ...expected.ctx, expected: { ...expected.ctx.expected, teeRegistry: a(0x7f) } })).rejects.toEqual(
			mismatch("implementation.TEE_REGISTRY"),
		)
		await expect(
			checkBeforeOpen({ ...expected.ctx, expected: { ...expected.ctx.expected, teeRegistry: TEE } }),
		).resolves.toBeUndefined()
		const empty = await world()
		empty.code.clear()
		await expect(checkBeforeOpen(empty.ctx)).rejects.toEqual(mismatch("implementation.TEE_REGISTRY"))
	})

	it("refuses a hub that records another portal for the token, or none", async () => {
		const key = `${ids.hub}:${(await portalSlot(TOKEN)).toString()}`
		const other = await world()
		other.storage.set(key, pad(a(0xa7)))
		await expect(checkBeforeOpen(other.ctx)).rejects.toEqual(refusedAt(/portal_of/))
		const unset = await world()
		unset.storage.delete(key)
		await expect(checkBeforeOpen(unset.ctx)).rejects.toEqual(refusedAt(/portal_of/))
	})
})

// ─── The guardian's writes, against a scripted chain ─────────────────────────

type Tx = { nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; hash: Hex; paused: boolean }
type Chain = {
	latest: number
	pending: number
	paused: boolean
	/** The finalized height; absent, the head itself. */
	finalized?: bigint
	/** How far each next latest-header read lags the head; then 0. */
	latestLag: bigint[]
	block: bigint
	sent: Tx[]
	receipts: Map<Hex, { status: "success" | "reverted"; blockNumber: bigint; blockHash: Hex; transactionHash: Hex }>
	/** `entriesPaused` after each mined block; a header's hash here is its number. */
	history: { block: bigint; paused: boolean }[]
	/** Receipt reads that miss before a mined receipt shows: a backend behind the one counting nonces. */
	receiptMisses: number
	/** The block each pinned read named, by its hash. */
	pins: Hex[]
	onSend?: (tx: Tx) => void
	sendError?: string
	/** Another transaction pending at a nonce: a send there must outbid both fee fields by geth's 10%, or is refused. */
	pendingAt?: Map<number, { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>
	/** Nonces below this are spent, though the counts may lag: a send there is "nonce too low". */
	takenBelow?: number
	/** Blocks whose hash a later header's history does not hold: a branch the finalized chain left. */
	offBranch?: bigint[]
	tick?: () => void
}

function chainOf(init: Partial<Chain> = {}): {
	c: Chain
	l1: GuardianL1
	guardian: GuardianWallet
	mine: (tx: Tx, sameBlock?: boolean) => void
} {
	const c: Chain = {
		latest: 5,
		pending: 5,
		paused: false,
		latestLag: [],
		block: 10n,
		sent: [],
		receipts: new Map(),
		history: [],
		receiptMisses: 0,
		pins: [],
		...init,
	}
	const initial = c.paused
	/** `sameBlock` puts `tx` after the previous one in its block. */
	const mine = (tx: Tx, sameBlock = false) => {
		if (!sameBlock) c.block += 1n
		c.receipts.set(tx.hash, { status: "success", blockNumber: c.block, blockHash: w(Number(c.block)), transactionHash: tx.hash })
		c.paused = tx.paused
		c.history.push({ block: c.block, paused: tx.paused })
		c.latest = Math.max(c.latest, tx.nonce + 1)
		c.pending = Math.max(c.pending, c.latest)
	}
	const pausedAt = (hash?: Hex) => {
		if (!hash) return c.paused
		c.pins.push(hash)
		return c.history.findLast((s) => s.block <= BigInt(hash))?.paused ?? initial
	}
	const l1 = {
		getChainId: async () => CHAIN,
		estimateFeesPerGas: async () => ({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }),
		estimateGas: async () => 30_000n,
		getTransactionCount: async (q: { blockTag?: string }) => {
			c.tick?.()
			return q.blockTag === "pending" ? c.pending : c.latest
		},
		getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
			const r = c.receipts.get(hash)
			if (r && c.receiptMisses > 0) c.receiptMisses -= 1
			else if (r) return r
			throw new TransactionReceiptNotFoundError({ hash })
		},
		waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
			const r = c.receipts.get(hash)
			if (!r) throw new Error("timed out")
			return r
		},
		getBlock: async (q: { blockTag?: string; blockNumber?: bigint }) => {
			const n =
				q.blockTag === "finalized"
					? (c.finalized ?? c.block)
					: (q.blockNumber ?? c.block - (q.blockTag ? (c.latestLag.shift() ?? 0n) : 0n))
			return { number: n, hash: w(Number(n)) }
		},
		readContract: async (q: { blockHash?: Hex }) => pausedAt(q.blockHash),
		// Only the ancestry check's init code, at a header's hash: one word, BLOCKHASH(n) == hash.
		call: async (q: { to?: Hex; data?: Hex; blockHash?: Hex; requireCanonical?: boolean }) => {
			const m = /^0x7f([0-9a-f]{64})67([0-9a-f]{16})401460005260206000f3$/.exec(q.data ?? "")
			if (!m || q.to !== undefined || !q.blockHash || !q.requireCanonical) throw new Error("not the ancestry check")
			const [at, n] = [BigInt(q.blockHash), BigInt(`0x${m[2]}`)]
			const held = n < at && at - n <= 256n && !c.offBranch?.includes(n) && BigInt(`0x${m[1]}`) === n
			return { data: pad(held ? "0x01" : "0x00") }
		},
	} as unknown as GuardianL1
	const guardian = {
		account: { address: GUARDIAN, type: "local" },
		chain: { id: CHAIN },
		getChainId: async () => CHAIN,
		prepareTransactionRequest: async (r: {
			nonce?: number
			gas?: bigint
			maxFeePerGas?: bigint
			maxPriorityFeePerGas?: bigint
			data: Hex
		}) => ({
			...r,
			nonce: r.nonce ?? c.latest,
			// What viem's own estimate would fill in, which carries the request's fee fields.
			gas: r.gas ?? 21_000n,
			maxFeePerGas: r.maxFeePerGas ?? 100n,
			maxPriorityFeePerGas: r.maxPriorityFeePerGas ?? 10n,
		}),
		signTransaction: async (r: { nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; data: Hex }) =>
			toHex(`${r.nonce}:${r.maxFeePerGas}:${r.maxPriorityFeePerGas}:${r.data}`) as Hex,
		sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
			if (c.sendError) throw new Error(c.sendError)
			const [nonce, fee, tip, data] = Buffer.from(serializedTransaction.slice(2), "hex").toString().split(":")
			const tx = {
				nonce: Number(nonce),
				maxFeePerGas: BigInt(fee as string),
				maxPriorityFeePerGas: BigInt(tip as string),
				hash: keccak256(serializedTransaction),
				// setEntriesPaused's selector and its one word; whatever follows, the contract's decoder ignores.
				paused: data?.slice(0, 74).endsWith("1") ?? false,
			}
			if (c.takenBelow !== undefined && tx.nonce < c.takenBelow) throw new Error("nonce too low")
			const held = c.pendingAt?.get(tx.nonce)
			if (
				held &&
				(tx.maxFeePerGas * 10n < held.maxFeePerGas * 11n || tx.maxPriorityFeePerGas * 10n < held.maxPriorityFeePerGas * 11n)
			)
				throw new Error("replacement transaction underpriced")
			c.sent.push(tx)
			if (c.onSend) c.onSend(tx)
			else mine(tx)
			return tx.hash
		},
	} as unknown as GuardianWallet
	return { c, l1, guardian, mine }
}

const FAST = { timing: { receiptTimeoutMs: 50, pollingIntervalMs: 1 }, waits: { stallMs: 20, finalityMs: 20 } }
const target = (l1: GuardianL1) => ({ chainId: CHAIN, l1, factory: FACTORY })

describe("pauseEntries", () => {
	it("writes even when already paused, at twice the estimate, and waits for finality", async () => {
		const { c, l1, guardian } = chainOf({ paused: true })
		const signed: number[] = []
		const r = await pauseEntries(target(l1), guardian, { ...FAST, onSigned: (s) => signed.push(s.nonce) })
		expect(r).toMatchObject({ nonce: 5, wasPaused: true })
		expect(signed).toEqual([5])
		expect(c.sent).toMatchObject([{ nonce: 5, maxFeePerGas: 200n, paused: true }])
	})

	it("signs nothing when the wallet prepares another nonce than the one it chose, naming both", async () => {
		const { c, l1, guardian } = chainOf({})
		const prepare = guardian.prepareTransactionRequest
		guardian.prepareTransactionRequest = (async (r: object) => ({ ...(await prepare(r as never)), nonce: 9 })) as never
		const sign = vi.spyOn(guardian, "signTransaction")
		const signed: number[] = []
		await expect(pauseEntries(target(l1), guardian, { ...FAST, onSigned: (s) => signed.push(s.nonce) })).rejects.toThrow(
			"the wallet prepared nonce 9, not 5",
		)
		expect([sign.mock.calls.length, signed, c.sent]).toEqual([0, [], []])
	})

	it("queues after an open still pending, so the open cannot land after it", async () => {
		const { c, l1, guardian } = chainOf({ pending: 6 })
		const r = await pauseEntries(target(l1), guardian, FAST)
		expect(r.nonce).toBe(6)
		expect(c.paused).toBe(true)
	})

	it("re-reads and resends when another transaction takes its nonce, and names the last nonce once three sends lost theirs", async () => {
		const { c, l1, guardian, mine } = chainOf()
		const takenBy = (tx: Tx) => {
			c.latest = tx.nonce + 1 // a hidden open mined at this nonce instead
			c.pending = c.latest
		}
		let first = true
		c.onSend = (tx) => {
			if (!first) return mine(tx)
			first = false
			takenBy(tx)
		}
		const r = await pauseEntries(target(l1), guardian, FAST)
		expect(c.sent.map((t) => t.nonce)).toEqual([5, 6])
		expect(r.nonce).toBe(6)

		const lost = chainOf()
		lost.c.onSend = (tx) => {
			lost.c.latest = tx.nonce + 1
			lost.c.pending = lost.c.latest
		}
		const lostErr = await pauseEntries(target(lost.l1), lost.guardian, FAST).catch((x: unknown) => x)
		expect(lostErr).toMatchObject({
			code: "PAUSE_UNCONFIRMED",
			nonce: 7,
			hash: lost.c.sent[2]?.hash,
			reason: "another transaction took the last send's nonce, after 3 sends",
			signed: lost.c.sent.map((t) => t.hash),
		})
		expect(lost.c.sent.map((t) => t.nonce)).toEqual([5, 6, 7])
	})

	it("gives up at once when the last send was not counted taken, with no receipt to read again", async () => {
		const { c, l1, guardian, mine } = chainOf()
		// An open queued right behind each pause mines in its block, so each ends reopened, none taken.
		c.onSend = (tx) => {
			mine(tx)
			mine({ ...tx, nonce: tx.nonce + 1, hash: keccak256(tx.hash), paused: false }, true)
		}
		const started = Date.now()
		const e = await pauseEntries(target(l1), guardian, { ...FAST, timing: { receiptTimeoutMs: 50, pollingIntervalMs: 40 } }).catch(
			(x: unknown) => x,
		)
		// Two polls between the three sends; a re-read would add up to 29 more.
		expect([e, Date.now() - started < 600]).toMatchObject([
			{
				code: "PAUSE_UNCONFIRMED",
				reason: "entries reopened after the last pause, after 3 sends",
				signed: c.sent.filter((t) => t.paused).map((t) => t.hash),
			},
			true,
		])
	})

	it("never reads again a taken send's receipt behind a pause seen reopened, which a stale head could read paused", async () => {
		// Send 1 mines but its receipt lags past its four reads; send 2 is reopened by an open queued behind it; the next send
		// is refused. The finalized header holds send 1's block, and the head first read lags one block, below the open.
		const { c, l1, guardian, mine } = chainOf({ receiptMisses: 5, finalized: 11n, latestLag: [1n] })
		c.onSend = (tx) => {
			mine(tx)
			if (c.sent.length === 2) mine({ ...tx, nonce: tx.nonce + 1, hash: keccak256(tx.hash), paused: false }, true)
		}
		let checks = 0
		const e = await pauseEntries(target(l1), guardian, {
			...FAST,
			beforeSign: async () => {
				if (checks++ > 1) throw new PauseRefusedError("rerun with --estimate-ceiling-gwei 40")
			},
		}).catch((x: unknown) => x)
		expect([e, c.paused]).toMatchObject([
			{
				code: "PAUSE_UNCONFIRMED",
				nonce: 6,
				reason: "entries reopened after the last pause, the next send was refused: rerun with --estimate-ceiling-gwei 40",
			},
			false,
		])
	})

	it("never takes an earlier taken send's late receipt as its own once another transaction took the last nonce", async () => {
		// Sends 1 and 2 mine, their receipts lagging past their reads; an open takes send 3's nonce. Send 2's receipt then
		// shows, its block final, and the head first read lags one block, below the open.
		const { c, l1, guardian, mine } = chainOf({ receiptMisses: 10, finalized: 12n, latestLag: [1n] })
		c.onSend = (tx) => (c.sent.length < 3 ? mine(tx) : mine({ ...tx, hash: keccak256(tx.hash), paused: false }))
		const e = await pauseEntries(target(l1), guardian, FAST).catch((x: unknown) => x)
		expect([e, c.paused]).toMatchObject([
			{ code: "PAUSE_UNCONFIRMED", nonce: 7, reason: "another transaction took the last send's nonce, after 3 sends" },
			false,
		])
	})

	it("bounds the late re-read by its polls in all, though each receipt read is slow", async () => {
		const lost = chainOf()
		lost.c.onSend = (tx) => {
			lost.c.latest = tx.nonce + 1
			lost.c.pending = lost.c.latest
		}
		const l1 = lost.l1 as unknown as { getTransactionReceipt: (q: { hash: Hex }) => Promise<unknown> }
		const read = l1.getTransactionReceipt
		l1.getTransactionReceipt = async (q) => {
			await new Promise((r) => setTimeout(r, 40))
			return read(q)
		}
		const started = Date.now()
		const e = await pauseEntries(target(lost.l1), lost.guardian, {
			...FAST,
			timing: { receiptTimeoutMs: 50, pollingIntervalMs: 5 },
		}).catch((x: unknown) => x)
		// Its three sends read 15 receipts (0.6 s); 30 reads more at 40 ms each would add 1.2 s, the 30 polls allowed 0.15 s.
		expect([e, Date.now() - started < 1_300]).toMatchObject([
			{ code: "PAUSE_UNCONFIRMED", signed: lost.c.sent.map((t) => t.hash) },
			true,
		])
	})

	/**
	 * Receipt reads of the run's `n`th send that miss through its read `missUntil[n]`, and, at each read in `fail[n]`,
	 * fail as a lagging backend's "header not found" does: the backend serving receipts behind the one counting nonces.
	 */
	function lagReceipts(c: Chain, l1: GuardianL1, missUntil: number[], fail: number[][] = []) {
		const reads = new Map<Hex, number>()
		const r = l1 as unknown as { getTransactionReceipt: (q: { hash: Hex }) => Promise<unknown> }
		const read = r.getTransactionReceipt
		r.getTransactionReceipt = async (q) => {
			const n = c.sent.findIndex((t) => t.hash === q.hash)
			const k = (reads.get(q.hash) ?? 0) + 1
			reads.set(q.hash, k)
			if (fail[n]?.includes(k)) throw new Error("header not found")
			if (k <= (missUntil[n] ?? 0)) throw new TransactionReceiptNotFoundError({ hash: q.hash })
			return read(q)
		}
	}

	it("gives up on a last pause seen superseded without confirming it again against a staler head", async () => {
		// Sends 1 and 2 are reopened by opens in their own blocks; send 3 by an open in the next block, which the first
		// head read shows. Its block is final, and the next head read would lag one block, back to it.
		const { c, l1, guardian, mine } = chainOf({ finalized: 13n, latestLag: [0n, 1n] })
		c.onSend = (tx) => {
			mine(tx)
			mine({ ...tx, nonce: tx.nonce + 1, hash: keccak256(tx.hash), paused: false }, c.sent.length < 3)
		}
		const e = await pauseEntries(target(l1), guardian, FAST).catch((x: unknown) => x)
		expect([e, c.paused]).toMatchObject([
			{ code: "PAUSE_UNCONFIRMED", nonce: 9, reason: "entries reopened after the last pause, after 3 sends" },
			false,
		])
	})

	it("takes as its own the last pause, whose receipt shows reads into its re-read, though earlier ones show first", async () => {
		// Each pause mines and its four reads after the count passes miss it, so each counts taken. Sends 1 and 2 then
		// show at once; send 3's receipt misses three reads more and fails one between them before it shows.
		const { c, l1, guardian } = chainOf()
		lagReceipts(c, l1, [5, 5, 9], [[], [], [7]])
		const r = await pauseEntries(target(l1), guardian, FAST)
		expect([r.nonce, r.hash, c.sent.map((t) => t.nonce)]).toEqual([7, c.sent[2]?.hash, [5, 6, 7]])
	})

	/** From the `from`th count read on, the counts read 5: a backend behind the one that counted the run's sends. */
	function countsBackAt(c: Chain, from: number, then?: () => void) {
		let reads = 0
		c.tick = () => {
			if (++reads < from) return
			if (reads === from) then?.()
			Object.assign(c, { latest: 5, pending: 5 })
		}
	}

	it.each([
		["among its resend's own reads", 6],
		["only in the re-read before giving up", 9],
	])("never ends paused on send 1's receipt, showing %s, once an open took nonce 6 after it", async (_, missUntil) => {
		// Send 1 pauses at 5 in block 11, its receipt lagging past its reads; an open takes nonce 6 in block 12; the counts
		// then fall back to 5. The finalized header and the head first read sit at block 11, below the open.
		const { c, l1, guardian, mine } = chainOf({ finalized: 11n, latestLag: [1n] })
		lagReceipts(c, l1, [missUntil])
		c.onSend = (tx) => {
			if (c.sent.length === 1) return mine(tx)
			mine({ ...tx, hash: keccak256(tx.hash), paused: false })
			c.takenBelow = 7
		}
		countsBackAt(c, 7)
		const e = await pauseEntries(target(l1), guardian, FAST).catch((x: unknown) => x)
		expect([e, c.paused]).toMatchObject([
			{
				code: "PAUSE_UNCONFIRMED",
				nonce: 6,
				hash: c.sent[1]?.hash,
				reason: "another transaction took the last send's nonce, after 3 sends",
			},
			false,
		])
	})

	it("never ends paused on send 1's receipt once an open queued behind send 2 reopened at 6, though the counts fall back to 5", async () => {
		const { c, l1, guardian, mine } = chainOf({ finalized: 11n, latestLag: [1n] })
		lagReceipts(c, l1, [6])
		c.onSend = (tx) => {
			mine(tx)
			if (c.sent.length < 2) return
			mine({ ...tx, nonce: 7, hash: keccak256(tx.hash), paused: false }, true)
			c.takenBelow = 8
		}
		countsBackAt(c, 6)
		const e = await pauseEntries(target(l1), guardian, FAST).catch((x: unknown) => x)
		expect([e, c.paused]).toMatchObject([
			{ code: "PAUSE_UNCONFIRMED", nonce: 6, reason: "entries reopened after the last pause, after 3 sends" },
			false,
		])
	})

	it("ends paused on send 2's bytes, never back at 5, when both pauses mined and the counts fall back to 5", async () => {
		const { c, l1, guardian, mine } = chainOf()
		lagReceipts(c, l1, [5, 5])
		c.onSend = (tx) => {
			mine(tx)
			if (c.sent.length === 2) c.takenBelow = 7
		}
		countsBackAt(c, 7)
		const r = await pauseEntries(target(l1), guardian, FAST)
		expect([r.nonce, r.hash, c.sent.map((t) => t.nonce)]).toEqual([6, c.sent[1]?.hash, [5, 6]])
	})

	it("ends PAUSE_BLOCKED at 5, never paused, when a reorg frees nonces 5 and 6 and send 1 never mines again", async () => {
		// Send 1 mines at 5, its receipt lagging past its reads; an open takes 6. A reorg then drops both blocks, and only a
		// send at 5 mines again.
		const { c, l1, guardian, mine } = chainOf()
		lagReceipts(c, l1, [5])
		c.onSend = (tx) => {
			if (c.sent.length === 2) mine({ ...tx, hash: keccak256(tx.hash), paused: false })
			else if (tx.nonce === 5) mine(tx)
		}
		countsBackAt(c, 7, () => Object.assign(c, { block: 10n, history: [], receipts: new Map(), paused: false }))
		const e = await pauseEntries(target(l1), guardian, FAST).catch((x: unknown) => x)
		expect([e, c.paused, c.sent.map((t) => t.nonce)]).toMatchObject([{ code: "PAUSE_BLOCKED", nonce: 5 }, false, [5, 6, 6]])
	})

	type OpenAt6 = "seen by the next send's count" | "seen only by the receipt wait's count"

	/**
	 * `--nonce 5`: the pause mines in block 11, its receipt missing its five reads, so it counts taken; then the next send is
	 * refused. An open queued behind it, if any, mines at 6 in block 12: after the receipt wait's count read, or with the
	 * pause, the next send's counts then lagging back at 6. The finalized header sits at block 11; the head first read lags
	 * one block.
	 */
	async function manualThenRefused(open?: OpenAt6) {
		const { c, l1, guardian, mine } = chainOf({ finalized: 11n, latestLag: [1n] })
		lagReceipts(c, l1, [5])
		const openAt6 = (tx: Tx) => mine({ ...tx, nonce: 6, hash: keccak256(tx.hash), paused: false })
		c.onSend = (tx) => {
			mine(tx)
			if (open === "seen only by the receipt wait's count") openAt6(tx)
		}
		let reads = 0
		c.tick = () => {
			if (++reads === 1) return
			if (open === "seen only by the receipt wait's count") Object.assign(c, { latest: 6, pending: 6 })
			else if (open && reads === 2) openAt6(c.sent[0] as Tx)
		}
		let checks = 0
		const out = await pauseEntries(target(l1), guardian, {
			...FAST,
			nonce: 5,
			beforeSign: async () => {
				if (checks++ > 0) throw new PauseRefusedError("rerun with --estimate-ceiling-gwei 40")
			},
		}).catch((x: unknown) => x)
		return { c, out }
	}

	it("reads its last send's receipt again and ends paused when no count shows a nonce above that send mined", async () => {
		const { c, out } = await manualThenRefused()
		expect([out, c.paused]).toEqual([{ hash: c.sent[0]?.hash, nonce: 5, wasPaused: false }, true])
	})

	it.each<OpenAt6>(["seen by the next send's count", "seen only by the receipt wait's count"])(
		"never reads its last send's receipt again once an open mined above it, %s",
		async (open) => {
			const { c, out } = await manualThenRefused(open)
			expect([out, c.paused]).toMatchObject([
				{
					code: "PAUSE_UNCONFIRMED",
					nonce: 5,
					reason: "another transaction took the last send's nonce, the next send was refused: rerun with --estimate-ceiling-gwei 40",
				},
				false,
			])
		},
	)

	it("runs the caller's check before every signature, a resend's too, on the fields it would sign, and signs nothing it refuses", async () => {
		const { c, l1, guardian, mine } = chainOf()
		let first = true
		c.onSend = (tx) => {
			if (!first) return mine(tx)
			first = false
			c.latest = tx.nonce + 1
			c.pending = c.latest
		}
		const seen: PauseSigning[] = []
		const estimate = vi.spyOn(l1, "estimateGas")
		await pauseEntries(target(l1), guardian, { ...FAST, beforeSign: async (t) => void seen.push(t) })
		const fields = { gas: 30_000n, maxFeePerGas: 200n, maxPriorityFeePerGas: 20n, factor: 2n }
		expect(seen).toEqual([
			{ nonce: 5, ...fields },
			{ nonce: 6, ...fields, resend: true },
		])
		// The gas limit comes from an estimate without the fee fields, which a node would hold to the latest base fee.
		expect(estimate.mock.calls.map(([q]) => Object.keys(q).sort())).toEqual([
			["account", "data", "to"],
			["account", "data", "to"],
		])

		const refused = chainOf()
		const sign = vi.spyOn(refused.guardian, "signTransaction")
		const words = "the next base fee is above the max fee this pause would sign at"
		const e = await pauseEntries(target(refused.l1), refused.guardian, {
			...FAST,
			beforeSign: async () => {
				throw new PauseRefusedError(words)
			},
		}).catch((x: unknown) => x)
		expect([e, sign.mock.calls.length, refused.c.sent]).toMatchObject([{ name: "PauseRefusedError", message: words }, 0, []])
	})

	it("signs a pause at exactly its own fees, gas and type, past the gasPrice anvil's fill adds, and nothing a fill changes", async () => {
		const filled = (change: object) => {
			const { c, l1, guardian, mine } = chainOf()
			c.onSend = (tx) => mine(tx)
			const prepare = guardian.prepareTransactionRequest
			guardian.prepareTransactionRequest = (async (r: object) => ({ ...(await prepare(r as never)), ...change })) as never
			return pauseEntries(target(l1), guardian, FAST).then(
				(r) => r.nonce,
				(e: Error) => e.message,
			)
		}
		expect([
			await filled({ gasPrice: 3_600_000_000n }),
			await filled({ maxFeePerGas: 70n }),
			await filled({ gas: 21_000n }),
			await filled({ type: "legacy" }),
		]).toEqual([
			5,
			"the wallet prepared maxFeePerGas 70, not 200",
			"the wallet prepared gas 21000, not 30000",
			"the wallet prepared type legacy, not eip1559",
		])
	})

	it("signs no less gas than the caller's floor, which an estimate on entries already paused would undercut", async () => {
		const signedGas = async (minGas?: bigint) => {
			const { c, l1, guardian, mine } = chainOf()
			c.onSend = (tx) => mine(tx)
			const seen: bigint[] = []
			await pauseEntries(target(l1), guardian, {
				...FAST,
				...(minGas === undefined ? {} : { minGas }),
				beforeSign: async (t) => void seen.push(t.gas),
			})
			return seen
		}
		expect([await signedGas(), await signedGas(135_000n), await signedGas(20_000n)]).toEqual([[30_000n], [135_000n], [30_000n]])
	})

	it("names the last send and the refusal's own words when the caller refuses an automatic resend", async () => {
		const { c, l1, guardian } = chainOf()
		c.onSend = (tx) => {
			c.latest = tx.nonce + 1
			c.pending = c.latest
		}
		let checks = 0
		const e = await pauseEntries(target(l1), guardian, {
			...FAST,
			beforeSign: async () => {
				if (checks++ > 0) throw new PauseRefusedError("rerun with --estimate-ceiling-gwei 40")
			},
		}).catch((x: unknown) => x)
		expect(e).toMatchObject({
			code: "PAUSE_UNCONFIRMED",
			nonce: 5,
			hash: c.sent[0]?.hash,
			reason: "another transaction took the last send's nonce, the next send was refused: rerun with --estimate-ceiling-gwei 40",
		})
		expect(c.sent).toHaveLength(1)
	})

	it("reads a gateway's 404 or a backend's header-not-found on the receipt as a failed read: PAUSE_UNCONFIRMED, no resend", async () => {
		const failures = [
			new HttpRequestError({ url: "https://rpc.example", status: 404, details: "Not Found" }),
			new RpcRequestError({ body: {}, error: { code: -32000, message: "header not found" }, url: "https://rpc.example" }),
		]
		for (const failure of failures) {
			const { c, l1, guardian } = chainOf()
			c.onSend = (tx) => {
				c.latest = tx.nonce + 1
				c.pending = c.latest
			}
			;(l1 as { getTransactionReceipt: unknown }).getTransactionReceipt = async () => {
				throw failure
			}
			const e = await pauseEntries(target(l1), guardian, FAST).catch((x: unknown) => x)
			expect(c.sent).toHaveLength(1)
			expect(e).toMatchObject({
				code: "PAUSE_UNCONFIRMED",
				hash: c.sent[0]?.hash,
				reason: `was sent; reading its receipt failed (${failure.name})`,
			})
		}
	})

	it("reads again after a failed receipt read, within the stall budget, and never counts it toward taken", async () => {
		const { c, l1, guardian } = chainOf()
		const read = l1.getTransactionReceipt
		let fails = 2
		;(l1 as { getTransactionReceipt: unknown }).getTransactionReceipt = async (q: Parameters<typeof read>[0]) => {
			if (fails-- > 0) throw new HttpRequestError({ url: "https://rpc.example", status: 429, details: "Too Many Requests" })
			return read(q)
		}
		await expect(pauseEntries(target(l1), guardian, FAST)).resolves.toMatchObject({ nonce: 5 })
		expect(c.sent).toHaveLength(1)
		// The nonce taken by another transaction: four failed reads are no "taken", so nothing is resent.
		const taken = chainOf()
		taken.c.onSend = (tx) => {
			taken.c.latest = tx.nonce + 1
			taken.c.pending = taken.c.latest
			taken.c.sendError = "nonce too low"
		}
		const send = taken.guardian.sendRawTransaction
		taken.guardian.sendRawTransaction = (async (q: never) => {
			await send(q)
			throw new Error(taken.c.sendError)
		}) as never
		;(taken.l1 as { getTransactionReceipt: unknown }).getTransactionReceipt = async () => {
			throw new HttpRequestError({ url: "https://rpc.example", status: 404, details: "Not Found" })
		}
		const e = await pauseEntries(target(taken.l1), taken.guardian, FAST).catch((x: unknown) => x)
		expect(taken.c.sent).toHaveLength(1)
		expect(e).toMatchObject({
			code: "PAUSE_UNCONFIRMED",
			hash: taken.c.sent[0]?.hash,
			reason: "was signed, its broadcast found the nonce used, and reading its receipt failed (HttpRequestError)",
		})
	})

	it("reads a receipt that carries a `failed` field as a receipt", async () => {
		const { c, l1, guardian } = chainOf()
		const read = l1.getTransactionReceipt
		;(l1 as { getTransactionReceipt: unknown }).getTransactionReceipt = async (q: Parameters<typeof read>[0]) => ({
			...(await read(q)),
			failed: "an endpoint's field",
		})
		await expect(pauseEntries(target(l1), guardian, FAST)).resolves.toMatchObject({ nonce: 5 })
		expect(c.sent).toHaveLength(1)
	})

	it("waits through viem's not-found wrapped deeper in the cause chain", async () => {
		const { c, l1, guardian } = chainOf({ receiptMisses: 2 })
		const read = l1.getTransactionReceipt
		;(l1 as { getTransactionReceipt: unknown }).getTransactionReceipt = (q: Parameters<typeof read>[0]) =>
			read(q).catch((cause: unknown) => {
				throw new BaseError("the read failed", { cause: cause as BaseError })
			})
		await expect(pauseEntries(target(l1), guardian, FAST)).resolves.toMatchObject({ nonce: 5 })
		expect(c.sent).toHaveLength(1)
	})

	it("names the pause's hash and a fixed reason when its block is reorged out", async () => {
		const { c, l1, guardian } = chainOf()
		// The receipt's block is not the finalized one at its height, and the endpoint's receipt names another
		// transaction hash; the error names the one this pause signed.
		const read = l1.getTransactionReceipt
		;(l1 as { getTransactionReceipt: unknown }).getTransactionReceipt = async (q: Parameters<typeof read>[0]) => ({
			...(await read(q)),
			blockHash: w(0x999),
			transactionHash: w(0xbad),
		})
		const e = await pauseEntries(target(l1), guardian, FAST).catch((x: unknown) => x)
		expect(c.sent).toHaveLength(1)
		expect(e).toMatchObject({ code: "PAUSE_UNCONFIRMED", hash: c.sent[0]?.hash, reason: "mined; its block was reorged out" })
	})

	it("names the last send and a fixed reason when a pause reverts, or the next send cannot be prepared", async () => {
		const reverted = chainOf()
		reverted.c.onSend = (tx) => {
			reverted.mine(tx)
			const r = reverted.c.receipts.get(tx.hash)
			if (r) reverted.c.receipts.set(tx.hash, { ...r, status: "reverted" })
		}
		const revertedErr = await pauseEntries(target(reverted.l1), reverted.guardian, FAST).catch((x: unknown) => x)
		expect(revertedErr).toMatchObject({
			code: "PAUSE_UNCONFIRMED",
			hash: reverted.c.sent[0]?.hash,
			reason: "mined; it reverted",
		})
		const unprepared = chainOf()
		unprepared.c.onSend = (tx) => {
			unprepared.c.latest = tx.nonce + 1
			unprepared.c.pending = unprepared.c.latest
		}
		let fees = 0
		const estimate = unprepared.l1.estimateFeesPerGas
		;(unprepared.l1 as { estimateFeesPerGas: unknown }).estimateFeesPerGas = async (...a: Parameters<typeof estimate>) => {
			if (fees++ > 0) throw Object.assign(new Error("upstream said: node text"), { name: "TimeoutError" })
			return estimate(...a)
		}
		const e = await pauseEntries(target(unprepared.l1), unprepared.guardian, FAST).catch((x: unknown) => x)
		expect(unprepared.c.sent).toHaveLength(1)
		expect(e).toMatchObject({
			code: "PAUSE_UNCONFIRMED",
			nonce: 5,
			hash: unprepared.c.sent[0]?.hash,
			reason: "another transaction took the last send's nonce, preparing the next send failed (TimeoutError)",
		})
	})

	it("takes its own receipt for a rejected duplicate before buying another pause, though the receipt shows late", async () => {
		const { c, l1, guardian, mine } = chainOf({ receiptMisses: 2 })
		c.onSend = (tx) => {
			mine(tx)
			c.sendError = "nonce too low" // the same signed pause, mined before this broadcast's answer
		}
		const send = guardian.sendRawTransaction
		guardian.sendRawTransaction = (async (q: never) => {
			await send(q)
			throw new Error(c.sendError)
		}) as never
		const r = await pauseEntries(target(l1), guardian, FAST)
		expect(c.sent.map((t) => t.nonce)).toEqual([5])
		expect(r.nonce).toBe(5)
	})

	it("signs different bytes for two pauses at one nonce and one fee, each a call to setEntriesPaused(true)", async () => {
		const data: Hex[] = []
		for (const run of [chainOf(), chainOf()]) {
			const sign = run.guardian.signTransaction
			run.guardian.signTransaction = (async (r: { data: Hex }) => {
				data.push(r.data)
				return sign(r as never)
			}) as never
			await pauseEntries(target(run.l1), run.guardian, FAST)
		}
		const [a, b] = data as [Hex, Hex]
		expect(a).not.toBe(b)
		for (const d of [a, b])
			expect([decodeFunctionData({ abi: PORTAL_FACTORY_ABI, data: d.slice(0, 74) as Hex }), size(d)]).toEqual([
				{ functionName: "setEntriesPaused", args: [true] },
				4 + 32 + 16,
			])
	})

	/** An earlier run's pause at 5, mined, then counts that answer 5 though nonce 5 is spent. */
	async function afterAnOldPause() {
		const chain = chainOf({ paused: true })
		await pauseEntries(target(chain.l1), chain.guardian, FAST)
		Object.assign(chain.c, { latest: 5, pending: 5, takenBelow: 6 })
		return { ...chain, old: chain.c.sent[0] as Tx }
	}

	it("counts no earlier pause's receipt as its own: counts that lag once end it paused at the next nonce", async () => {
		const { c, l1, guardian, old } = await afterAnOldPause()
		let reads = 0
		c.tick = () => {
			if (++reads === 3) Object.assign(c, { latest: 6, pending: 6 })
		}
		const r = await pauseEntries(target(l1), guardian, FAST)
		expect([r.nonce, c.sent.map((t) => (t.hash === old.hash ? "old" : t.nonce))]).toEqual([6, ["old", 6]])
	})

	it("ends PAUSE_UNCONFIRMED after one signature sent three times, never paused, while the counts lag below a spent nonce", async () => {
		const { c, l1, guardian, old } = await afterAnOldPause()
		const signed: number[] = []
		const sent: Hex[] = []
		const send = guardian.sendRawTransaction
		guardian.sendRawTransaction = (async (q: { serializedTransaction: Hex }) => {
			sent.push(keccak256(q.serializedTransaction))
			return send(q as never)
		}) as never
		const e = await pauseEntries(target(l1), guardian, { ...FAST, onSigned: (s) => signed.push(s.nonce) }).catch((x: unknown) => x)
		expect([e, signed, sent.length, new Set(sent).size, c.sent]).toMatchObject([
			{ code: "PAUSE_UNCONFIRMED", nonce: 5, hash: sent[0] },
			[5],
			3,
			1,
			[old],
		])
	})

	it("ends PAUSE_UNCONFIRMED when the pause's block, the one at its height, is not in the finalized header's history", async () => {
		// Mined at 11 on a branch the chain left; three blocks on, that chain's header is final.
		const { c, l1, guardian, mine } = chainOf({ offBranch: [11n] })
		c.onSend = (tx) => {
			mine(tx)
			c.block += 3n
		}
		const e = await pauseEntries(target(l1), guardian, FAST).catch((x: unknown) => x)
		expect(e).toMatchObject({ code: "PAUSE_UNCONFIRMED", nonce: 5, hash: c.sent[0]?.hash, reason: "mined; its block was reorged out" })
	})

	it("pauses again when an open queued behind the gap it filled mines after it, reading each state at a header's hash", async () => {
		const { c, l1, guardian, mine } = chainOf()
		let first = true
		c.onSend = (tx) => {
			mine(tx)
			if (!first) return
			first = false
			mine({ nonce: tx.nonce + 1, maxFeePerGas: 100n, maxPriorityFeePerGas: 10n, hash: w(0x0e), paused: false })
		}
		const r = await pauseEntries(target(l1), guardian, FAST)
		expect(c.sent.map((t) => t.nonce)).toEqual([5, 7])
		expect(r.nonce).toBe(7)
		expect(c.paused).toBe(true)
		expect(c.pins.length).toBeGreaterThan(0)

		// The queued open runs right after the pause in the pause's own block.
		const sameBlock = chainOf()
		let once = true
		sameBlock.c.onSend = (tx) => {
			sameBlock.mine(tx)
			if (!once) return
			once = false
			sameBlock.mine({ nonce: tx.nonce + 1, maxFeePerGas: 100n, maxPriorityFeePerGas: 10n, hash: w(0x0e), paused: false }, true)
		}
		expect(await pauseEntries(target(sameBlock.l1), sameBlock.guardian, FAST)).toMatchObject({ nonce: 7 })

		const reopening = chainOf()
		reopening.c.onSend = (tx) => {
			reopening.mine(tx)
			reopening.mine({ nonce: tx.nonce + 1, maxFeePerGas: 100n, maxPriorityFeePerGas: 10n, hash: w(0x0e + tx.nonce), paused: false })
		}
		await expect(pauseEntries(target(reopening.l1), reopening.guardian, FAST)).rejects.toMatchObject({
			code: "PAUSE_UNCONFIRMED",
			nonce: 9,
			message: expect.stringMatching(/reopened/),
		})
	})

	it("reads the fresh head no lower than the finalized one: a lagging head can predate an open that mined", async () => {
		const { c, l1, guardian, mine } = chainOf({ paused: true })
		let first = true
		c.onSend = (tx) => {
			mine(tx)
			if (!first) {
				c.finalized = undefined
				return
			}
			first = false
			c.finalized = c.block
			mine({ nonce: tx.nonce + 1, maxFeePerGas: 100n, maxPriorityFeePerGas: 10n, hash: w(0x0e), paused: false })
			c.latestLag = [2n]
		}
		expect(await pauseEntries(target(l1), guardian, FAST)).toMatchObject({ nonce: 7 })
		expect(c.sent.map((t) => t.nonce)).toEqual([5, 7])

		const behind = chainOf()
		behind.c.onSend = (tx) => {
			behind.mine(tx)
			behind.c.latestLag = Array.from({ length: 1_000 }, () => 1n)
		}
		await expect(pauseEntries(target(behind.l1), behind.guardian, FAST)).rejects.toMatchObject({
			code: "PAUSE_UNCONFIRMED",
			message: expect.stringMatching(/stayed below finalized/),
		})
	})

	it("names the send as PAUSE_UNCONFIRMED when a read after its receipt fails, with a reason in fixed words", async () => {
		const { c, l1, guardian } = chainOf()
		;(l1 as { getBlock: unknown }).getBlock = async () => {
			throw Object.assign(new Error("block not found: hash 0x01"), { name: "TimeoutError" })
		}
		const e = await pauseEntries(target(l1), guardian, FAST).catch((x: unknown) => x)
		expect(c.sent).toHaveLength(1)
		expect(e).toMatchObject({
			code: "PAUSE_UNCONFIRMED",
			nonce: 5,
			hash: c.sent[0]!.hash,
			message: expect.stringContaining(c.sent[0]!.hash),
			reason: "mined; reading its state failed (TimeoutError)",
		})
	})

	it("names a nonce gap, a stalled next nonce and an occupied nonce for the owner, and replaces at four times", async () => {
		const gap = chainOf()
		gap.c.onSend = () => {}
		await expect(pauseEntries(target(gap.l1), gap.guardian, { ...FAST, nonce: 7 })).rejects.toMatchObject({
			code: "PAUSE_BLOCKED",
			nonce: 5,
		})
		const stalled = chainOf()
		stalled.c.onSend = () => {}
		await expect(pauseEntries(target(stalled.l1), stalled.guardian, FAST)).rejects.toMatchObject({ code: "PAUSE_STALLED", nonce: 5 })
		const occupied = chainOf({ sendError: "replacement transaction underpriced" })
		await expect(pauseEntries(target(occupied.l1), occupied.guardian, FAST)).rejects.toMatchObject({
			code: "PAUSE_NONCE_OCCUPIED",
			nonce: 5,
		})
	})

	describe("a send path's conflict, read by its kind and the endpoint's words in data", () => {
		const conflict = (words: string) =>
			Object.assign(new Error("RPC Request failed."), {
				cause: Object.assign(new Error(`${w(0x0c)} lost nonce 5 to another transaction`), {
					name: "SendPathError",
					kind: "conflict",
					data: words,
				}),
			})

		it.each(["-32003 replacement transaction underpriced", "-32000 replacement underpriced"])(
			"names %s as an occupied nonce",
			async (words) => {
				const { l1, guardian } = chainOf()
				;(guardian as { sendRawTransaction: unknown }).sendRawTransaction = async () => {
					throw conflict(words)
				}
				await expect(pauseEntries(target(l1), guardian, FAST)).rejects.toMatchObject({ code: "PAUSE_NONCE_OCCUPIED", nonce: 5 })
			},
		)

		it("takes nonce too low as the nonce taken, and finds its own mined pause", async () => {
			const { c, l1, guardian } = chainOf()
			const send = guardian.sendRawTransaction
			;(guardian as { sendRawTransaction: unknown }).sendRawTransaction = async (q: Parameters<typeof send>[0]) => {
				await send(q)
				throw conflict("-32000 nonce too low")
			}
			expect(await pauseEntries(target(l1), guardian, FAST)).toMatchObject({ nonce: 5 })
			expect(c.sent.map((t) => t.nonce)).toEqual([5])
		})
	})

	it("replaces a transaction pending at five times the estimate, outbidding each fee field by a quarter", async () => {
		const { c, l1, guardian } = chainOf({ pendingAt: new Map([[5, { maxFeePerGas: 500n, maxPriorityFeePerGas: 50n }]]) })
		const pending = { hash: w(9), from: GUARDIAN, nonce: 5, maxFeePerGas: 500n, maxPriorityFeePerGas: 50n }
		const r = await pauseEntries(target(l1), guardian, { ...FAST, nonce: 5, replace: pending })
		expect(r).toMatchObject({ nonce: 5 })
		expect(c.sent).toHaveLength(1)
		expect(c.sent[0]).toMatchObject({ maxFeePerGas: 625n, maxPriorityFeePerGas: 63n })
		const cheap = chainOf()
		await pauseEntries(target(cheap.l1), cheap.guardian, {
			...FAST,
			nonce: 5,
			replace: { ...pending, maxFeePerGas: 20n, maxPriorityFeePerGas: 2n },
		})
		expect(cheap.c.sent[0]).toMatchObject({ maxFeePerGas: 400n, maxPriorityFeePerGas: 40n })
	})

	it("refuses to replace another account's transaction or one at another nonce, with nothing signed", async () => {
		const pending = { hash: w(9), from: GUARDIAN, nonce: 5, maxFeePerGas: 500n, maxPriorityFeePerGas: 50n }
		for (const replace of [
			{ ...pending, from: "0x00000000000000000000000000000000000000ee" as Address },
			{ ...pending, nonce: 6 },
		]) {
			const { c, l1, guardian } = chainOf()
			await expect(pauseEntries(target(l1), guardian, { ...FAST, nonce: 5, replace })).rejects.toBeInstanceOf(OpenRefusedError)
			expect(c.sent).toEqual([])
		}
	})

	it("names the signed pause in PAUSE_UNCONFIRMED when its broadcast or its receipt read fails, and takes anvil's duplicate answer", async () => {
		const lost = chainOf({ sendError: "fetch failed" })
		const signed: string[] = []
		const e = await pauseEntries(target(lost.l1), lost.guardian, { ...FAST, onSigned: (s) => signed.push(s.hash) }).catch(
			(x: unknown) => x,
		)
		expect(e).toMatchObject({ code: "PAUSE_UNCONFIRMED", nonce: 5, hash: signed[0] })
		const unread = chainOf()
		;(unread.l1 as { getTransactionReceipt: unknown }).getTransactionReceipt = async () => {
			throw new Error("fetch failed")
		}
		const u = await pauseEntries(target(unread.l1), unread.guardian, FAST).catch((x: unknown) => x)
		expect(u).toMatchObject({ code: "PAUSE_UNCONFIRMED", nonce: 5, hash: unread.c.sent[0]?.hash })
		const dup = chainOf()
		const send = dup.guardian.sendRawTransaction
		;(dup.guardian as { sendRawTransaction: unknown }).sendRawTransaction = async (a: Parameters<typeof send>[0]) => {
			await send(a)
			throw new Error("transaction already imported")
		}
		await expect(pauseEntries(target(dup.l1), dup.guardian, FAST)).resolves.toMatchObject({ nonce: 5 })
	})

	it("fails PAUSE_UNFINALIZED when finality never reaches the receipt, and refuses another chain before signing", async () => {
		const late = chainOf({ finalized: 0n })
		await expect(pauseEntries(target(late.l1), late.guardian, FAST)).rejects.toBeInstanceOf(PauseError)
		await expect(pauseEntries(target(late.l1), late.guardian, FAST)).rejects.toMatchObject({ code: "PAUSE_UNFINALIZED" })
		const other = chainOf()
		await expect(pauseEntries({ ...target(other.l1), chainId: 1 }, other.guardian, FAST)).rejects.toBeInstanceOf(OpenRefusedError)
		expect(other.c.sent).toEqual([])
	})
})

describe("openDeployedEntries", () => {
	it("refuses with nothing signed: no roles, no ASP pair, a portal without its token, another account, another wallet chain", async () => {
		const base = (await world()).ctx
		const { c, l1, guardian } = chainOf({ paused: true })
		const ctx = { ...base, l1: { ...l1, ...base.l1 } as GuardianL1 }
		const { registryRoles: _, ...noRoles } = ctx.expected
		await expect(openDeployedEntries({ ...ctx, expected: noRoles }, guardian, FAST)).rejects.toEqual(refusedAt(/registryRoles/))
		const { asp: __, ...noAsp } = ctx.expected
		await expect(openDeployedEntries({ ...ctx, expected: noAsp }, guardian, FAST)).rejects.toEqual(refusedAt(/^asp$/))
		await expect(openDeployedEntries({ ...ctx, portals: [{ asset: ASSET, portal: PORTAL }] }, guardian, FAST)).rejects.toEqual(
			refusedAt(/portals/),
		)
		await expect(openDeployedEntries({ ...ctx, expected: { ...ctx.expected, guardian: a(0x99) } }, guardian, FAST)).rejects.toEqual(
			refusedAt(/^guardian$/),
		)
		await expect(openDeployedEntries(ctx, { ...guardian, getChainId: async () => 1 } as GuardianWallet, FAST)).rejects.toEqual(
			refusedAt(/wallet\.chainId/),
		)
		expect(c.sent).toEqual([])
	})

	it("reports the signed hash before broadcasting and opens", async () => {
		const base = (await world()).ctx
		const { c, l1, guardian } = chainOf({ paused: true })
		const reads = base.l1.readContract
		const ctx = {
			...base,
			l1: {
				...l1,
				...base.l1,
				readContract: (async (q: { functionName: string }) =>
					q.functionName === "entriesPaused" ? c.paused : reads(q as never)) as GuardianL1["readContract"],
			} as GuardianL1,
		}
		const order: string[] = []
		const send = guardian.sendRawTransaction
		guardian.sendRawTransaction = (async (q: never) => {
			order.push("broadcast")
			return send(q)
		}) as never
		const hash = await openDeployedEntries(ctx, guardian, { ...FAST, onSigned: () => order.push("signed") })
		expect(order).toEqual(["signed", "broadcast"])
		expect(hash).toBe(c.sent[0]?.hash)
		expect(c.paused).toBe(false)
	})

	it.each([
		["the registry moved", `${ROLLUP.l1Registry}.getCanonicalRollup`, a(0x20), /getCanonicalRollup/],
		["an ownership transfer is pending", `${FACTORY}.pendingOwner`, a(0xbeef), /pendingOwner/],
	])("reads again after signing and broadcasts nothing once %s", async (_, key, value, check) => {
		const w0 = await world()
		const { c, l1, guardian } = chainOf({ paused: true })
		const ctx = { ...w0.ctx, l1: { ...l1, ...w0.ctx.l1 } as GuardianL1 }
		const sign = guardian.signTransaction
		guardian.signTransaction = (async (q: never) => {
			w0.l1Reads[key] = value
			return sign(q)
		}) as never
		const signed = vi.fn()
		await expect(openDeployedEntries(ctx, guardian, { ...FAST, onSigned: signed })).rejects.toEqual(refusedAt(check))
		expect(signed).not.toHaveBeenCalled()
		expect(c.sent).toEqual([])
	})

	it.each([
		// A max fee under the base fee: the open never mines.
		["never mines", (_c: Chain, _tx: Tx) => {}, /timed out/],
		// A gas limit under what the call uses: it mines, out of gas, and takes its nonce.
		[
			"reverts",
			(c: Chain, tx: Tx) => {
				c.block += 1n
				c.receipts.set(tx.hash, {
					status: "reverted",
					blockNumber: c.block,
					blockHash: w(Number(c.block)),
					transactionHash: tx.hash,
				})
				c.latest = tx.nonce + 1
			},
			/reverted/,
		],
	])(
		"sends its one transaction at the caps, and one that %s leaves what an uncapped open leaves, naming the caps",
		async (_, onSend, why) => {
			const run = async (caps?: OpenCaps) => {
				const base = (await world()).ctx
				const { c, l1, guardian } = chainOf({ paused: true })
				c.onSend = (tx) => onSend(c, tx)
				const prepared: unknown[] = []
				const prepare = guardian.prepareTransactionRequest
				guardian.prepareTransactionRequest = (async (r: never) => {
					prepared.push(r)
					return prepare(r)
				}) as never
				const reads = base.l1.readContract
				const ctx = {
					...base,
					l1: {
						...l1,
						...base.l1,
						readContract: (async (q: { functionName: string }) =>
							q.functionName === "entriesPaused" ? c.paused : reads(q as never)) as GuardianL1["readContract"],
					} as GuardianL1,
				}
				const error = await openDeployedEntries(ctx, guardian, { ...FAST, ...(caps && { caps }) }).catch((e: Error) => e)
				const state = { paused: c.paused, sent: c.sent.map((t) => t.nonce), latest: c.latest }
				return { error: error instanceof Error ? error.message : "opened", state, prepared }
			}
			const caps = { gas: 30_000n, maxFeePerGas: 7n, maxPriorityFeePerGas: 1n }
			const [capped, uncapped] = [await run(caps), await run()]
			expect(capped.prepared).toEqual([expect.objectContaining(caps)])
			expect(capped.error).toMatch(why)
			expect(capped.error).toMatch(/^the open was capped at 30000 gas and 7 wei per gas; /)
			expect(uncapped.error).toMatch(why)
			expect(uncapped.error).not.toMatch(/capped/)
			expect([capped.state, capped.state.paused]).toEqual([uncapped.state, true])
		},
	)

	it.each([
		["a higher fee", { maxFeePerGas: 70n }, "the wallet prepared maxFeePerGas 70, not 7"],
		["another nonce", { nonce: 9 }, "the wallet prepared nonce 9, not 5"],
		["a blob transaction", { type: "eip4844" }, "the wallet prepared type eip4844, not eip1559"],
		["a blob fee", { maxFeePerBlobGas: 1n }, "the wallet prepared maxFeePerBlobGas, which this open does not carry"],
	])("signs nothing when the wallet prepares %s, as an eth_fillTransaction answer can", async (_, change, message) => {
		const base = (await world()).ctx
		const { c, l1, guardian } = chainOf({ paused: true })
		const prepare = guardian.prepareTransactionRequest
		guardian.prepareTransactionRequest = (async (r: object) => ({ ...(await prepare(r as never)), ...change })) as never
		const sign = vi.spyOn(guardian, "signTransaction")
		const ctx = { ...base, l1: { ...l1, ...base.l1 } as GuardianL1 }
		const caps = { gas: 30_000n, maxFeePerGas: 7n, maxPriorityFeePerGas: 1n }
		await expect(openDeployedEntries(ctx, guardian, { ...FAST, caps, nonce: 5 })).rejects.toThrow(message)
		expect([sign.mock.calls.length, c.sent]).toEqual([0, []])
	})

	it("signs nothing when the wallet prepares another nonce than the one given, with no caps", async () => {
		const base = (await world()).ctx
		const { c, l1, guardian } = chainOf({ paused: true })
		const prepare = guardian.prepareTransactionRequest
		guardian.prepareTransactionRequest = (async (r: object) => ({ ...(await prepare(r as never)), nonce: 9 })) as never
		const sign = vi.spyOn(guardian, "signTransaction")
		const ctx = { ...base, l1: { ...l1, ...base.l1 } as GuardianL1 }
		await expect(openDeployedEntries(ctx, guardian, { ...FAST, nonce: 5 })).rejects.toThrow("the wallet prepared nonce 9, not 5")
		expect([sign.mock.calls.length, c.sent]).toEqual([0, []])
	})

	it("refuses another transaction's receipt at its nonce, even one that opened entries", async () => {
		const base = (await world()).ctx
		const { c, l1, guardian } = chainOf({ paused: true })
		const reads = base.l1.readContract
		const ctx = {
			...base,
			l1: {
				...l1,
				...base.l1,
				readContract: (async (q: { functionName: string }) =>
					q.functionName === "entriesPaused" ? c.paused : reads(q as never)) as GuardianL1["readContract"],
				waitForTransactionReceipt: (async ({ hash }: { hash: Hex }) => ({
					...c.receipts.get(hash),
					transactionHash: w(0xab),
				})) as never,
			} as GuardianL1,
		}
		await expect(openDeployedEntries(ctx, guardian, FAST)).rejects.toThrow(/mined at this open's nonce instead/)
	})
})
