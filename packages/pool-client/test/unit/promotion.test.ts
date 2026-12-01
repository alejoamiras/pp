import {
	AddressSchema,
	type Hex,
	NoteManager,
	NoteStatus,
	PoolSessionDeposit,
	PoolSessionExport,
	PoolSessionNoteDiscovery,
	PoolSessionNoteManager,
} from "@0xbow/privacy-pools-v2-sdk"
import { toHex } from "viem"
import { describe, expect, it } from "vitest"

type DiscoveryConfig = ConstructorParameters<typeof PoolSessionNoteDiscovery>[0]
type DepositConfig = ConstructorParameters<typeof PoolSessionDeposit>[0]
type ExportConfig = ConstructorParameters<typeof PoolSessionExport>[0]
type NotesConfig = ConstructorParameters<typeof PoolSessionNoteManager>[0]
type DepositResult = Parameters<PoolSessionDeposit["executeDeposit"]>[0]
type ReceivedNote = Parameters<PoolSessionExport["importReceivedNote"]>[0]
type AddNotes = Parameters<PoolSessionNoteManager["addNotes"]>[0]

const DEPLOY = 10n
const OWNER = "0x00000000000000000000000000000000000000a1"
const TOKEN = "0x00000000000000000000000000000000000000b2"
const word = (n: bigint): Hex => toHex(n, { size: 32 }) as Hex
/** The same number as `hex`, spelled without its leading zeros. */
const respell = (hex: Hex): Hex => toHex(BigInt(hex)) as Hex

type Deposit = { commitment: Hex; label: Hex; block: bigint; scanned: boolean }

/**
 * One owner and an ASP that serves the empty deployment snapshot pp-env's stand-ins serve, so every piece of promotion
 * evidence must come from the chain or from the session's own reads. Every scanned deposit is the owner's.
 */
function world() {
	const deposits: Deposit[] = []
	const approved = new Set<Hex>()
	const failingLookups = new Set<Hex>()
	let head = DEPLOY
	/** Runs once inside the next association-set read, while a sync is waiting on it. */
	let whileSyncWaits: (() => Promise<void>) | undefined
	const noteManager = new NoteManager({})
	noteManager.setSyncCursor(toHex(DEPLOY) as Hex)

	/** A vault interactor over `held`, the deposits that vault's storage and logs hold. */
	function vault(held: () => Deposit[]) {
		const inRange = (from: string, to: string) => held().filter((d) => d.block >= BigInt(from) && d.block <= BigInt(to))
		return {
			getCurrentCursor: async () => toHex(head),
			getNoteEvents: async (from: string, to: string) => inRange(from, to).filter((d) => d.scanned),
			getCommitmentTimestamp: async (commitment: Hex) => {
				if (failingLookups.has(commitment)) throw new Error("rpc unavailable")
				const d = held().find((x) => BigInt(x.commitment) === BigInt(commitment))
				return d === undefined ? "0x0" : toHex(1_800_000_000n + d.block)
			},
			resolveTokenId: async (tokenId: Hex) => tokenId,
			getDepositedEvents: async (from: string, to: string) =>
				inRange(from, to).map((d) => ({ outputCommitment: d.commitment, blockNumber: toHex(d.block) })),
			getTransactedEvents: async () => [],
			getRagequitEvents: async () => [],
		}
	}
	const noteFields = (d: Deposit) => ({
		commitment: d.commitment,
		value: "0x5",
		tokenId: TOKEN,
		label: d.label,
		noteSecret: word(BigInt(d.commitment) + 1n),
	})
	const pendingNote = (d: Deposit) => ({
		...noteFields(d),
		noteAddressHash: word(3n),
		status: NoteStatus.PENDING,
		isOwned: true,
		ownerAddress: OWNER,
	})
	const ours = vault(() => deposits)
	const discoveryOn = (poolVaultInteractor: ReturnType<typeof vault>) =>
		new PoolSessionNoteDiscovery({
			ownerAddress: OWNER,
			noteManager,
			poolVaultInteractor,
			noteDiscoveryService: {
				scanCatchAll: (events: Deposit[]) =>
					events.map((d) => ({ ...noteFields(d), blockNumber: toHex(d.block), txHash: word(BigInt(d.commitment) + 2n) })),
				scanPaymentRequests: () => [],
			},
			paymentRequestService: { getScannableRequests: async () => [], markFulfilled: async () => {} },
			keystoreManager: { getViewingKeyPair: () => ({ privateKey: word(1n) }), getPrivateNullifyingKey: () => word(2n) },
			noteComputationService: {
				computeNoteAddressHash: () => word(3n),
				computeNullifier: (_key: Hex, commitment: Hex) => word(BigInt(commitment) + 3n),
				computeLabelHash: (label: Hex) => label,
			},
			addressFieldConverter: { toField: () => word(4n) },
			aspDataProvider: {
				getNoteEvents: async () => {
					throw new Error("this ASP serves no note events")
				},
				getEventSnapshot: async () => ({ snapshotBlockNumber: toHex(DEPLOY), deposits: [], transacts: [], ragequits: [] }),
			},
			aspClient: {
				async getAssociationSetLeaves() {
					const hook = whileSyncWaits
					whileSyncWaits = undefined
					await hook?.()
					return [...approved]
				},
			},
		} as unknown as DiscoveryConfig)
	const discovery = discoveryOn(ours)
	const depositor = new PoolSessionDeposit({
		ownerAddress: OWNER,
		addressSchema: AddressSchema,
		noteManager,
		poolVaultInteractor: ours,
		preparedTxVerifier: { assertMatches: () => {} },
		entrypointInteractor: { getAddress: () => OWNER, submitTransaction: async () => word(7n) },
		rpcInteractor: { waitForTransactionReceipt: async () => ({ status: true, txHash: word(7n) }) },
	} as unknown as DepositConfig)
	const exporter = new PoolSessionExport({
		ownerAddress: OWNER,
		chainId: 31337,
		addressSchema: AddressSchema,
		noteManager,
		noteComputationService: {
			computeNoteAddressHash: () => word(3n),
			computeFullCommitment: ({ label }: { label: Hex }) => deposits.find((d) => d.label === label)?.commitment,
		},
		addressFieldConverter: { toField: () => word(4n), toTokenIdField: (tokenId: Hex) => tokenId },
		addressEqualityComparator: { equals: (a: string, b: string) => a.toLowerCase() === b.toLowerCase() },
	} as unknown as ExportConfig)
	const registry = new PoolSessionNoteManager({
		noteManager,
		poolVaultInteractor: ours,
		addressSchema: AddressSchema,
	} as unknown as NotesConfig)

	function mine(n: bigint, scanned = true): Deposit {
		head += 1n
		const d = { commitment: word(0x1000n + n), label: word(0x2000n + n), block: head, scanned }
		deposits.push(d)
		return d
	}

	return {
		noteManager,
		failingLookups,
		approve: (d: { label: Hex }) => approved.add(d.label),
		/** A deposit only discovery can find: another device or another sender made it. */
		depositElsewhere: async (n: bigint) => mine(n),
		/** A deposit this session sends and stores itself. */
		async depositHere(n: bigint): Promise<Deposit> {
			const d = mine(n)
			await depositor.executeDeposit({
				pendingNote: pendingNote(d),
				depositTx: {},
				approvalTxs: [],
				approvalTx: null,
			} as unknown as DepositResult)
			return d
		},
		/** A deposit this owner's scan never finds, for `register` to add. */
		depositUnscanned: (n: bigint) => mine(n, false),
		register: (d: Deposit) => registry.addNotes([{ pendingNote: pendingNote(d), txHash: word(8n) }] as unknown as AddNotes),
		copyOf: (d: Deposit) => ({ ...noteManager.getNote(d.commitment) }),
		/** What a received note's import stores: the sender's copy, under whatever spelling it carries. */
		receive: (copy: object, commitment: Hex) => exporter.importReceivedNote({ ...copy, commitment } as unknown as ReceivedNote),
		reorgOut: (d: Deposit) => deposits.splice(deposits.indexOf(d), 1),
		whileNextSyncWaits(hook: () => Promise<void>) {
			whileSyncWaits = hook
		},
		async sync() {
			head += 1n
			await discovery.discoverNotes()
		},
		/** A sync by a second session on the same NoteManager, over a vault that holds none of these deposits. */
		async syncOtherVault() {
			head += 1n
			await discoveryOn(vault(() => [])).discoverNotes()
		},
		status: (commitment: Hex) => noteManager.getNotes().find((n) => n.commitment === commitment)?.status,
	}
}

describe("a pending deposit's promotion", () => {
	it.each([
		["found by discovery", "depositElsewhere"],
		["sent by this session", "depositHere"],
	] as const)("follows the approval on a client that synced while the deposit, %s, was pending", async (_, how) => {
		const w = world()
		const d = await w[how](1n)
		await w.sync()
		expect(w.status(d.commitment)).toBe(NoteStatus.PENDING)
		w.approve(d)
		await w.sync()
		expect(w.status(d.commitment)).toBe(NoteStatus.ACTIVE)
	})

	it("follows the approval when the deposit's first timestamp lookup failed", async () => {
		const w = world()
		const d = await w.depositElsewhere(1n)
		w.approve(d)
		w.failingLookups.add(d.commitment)
		await w.sync()
		expect(w.status(d.commitment)).toBeUndefined()
		w.failingLookups.clear()
		await w.sync()
		expect(w.status(d.commitment)).toBe(NoteStatus.ACTIVE)
	})

	it("is not inherited by an imported copy under another spelling, a note stored again, or a note re-keyed", async () => {
		const w = world()
		const d = await w.depositElsewhere(1n)
		await w.sync()
		const copy = w.copyOf(d)
		await w.receive(copy, respell(d.commitment))
		w.approve(d)
		await w.sync()
		expect([w.status(d.commitment), w.status(respell(d.commitment))]).toEqual([NoteStatus.ACTIVE, NoteStatus.PENDING])

		w.noteManager.deleteNote(d.commitment)
		await w.receive(copy, d.commitment)
		await w.sync()
		expect(w.status(d.commitment)).toBe(NoteStatus.PENDING)

		const e = await w.depositElsewhere(2n)
		await w.sync()
		w.noteManager.updateNote(e.commitment, word(0x9999n), "0x5")
		w.approve(e)
		await w.sync()
		expect(w.status(word(0x9999n))).toBe(NoteStatus.PENDING)
	})

	it("is read from the note stored when the sync decides, not one that replaced it while the sync waited", async () => {
		const w = world()
		const d = await w.depositElsewhere(1n)
		await w.sync()
		const copy = { ...w.copyOf(d), createdAtBlock: "0x1" }
		w.approve(d)
		w.whileNextSyncWaits(async () => {
			w.noteManager.deleteNote(d.commitment)
			await w.receive(copy, d.commitment)
		})
		await w.sync()
		expect(w.status(d.commitment)).toBe(NoteStatus.PENDING)
	})

	it("is not taken from a read in another session's vault", async () => {
		const w = world()
		const d = await w.depositElsewhere(1n)
		await w.sync()
		w.approve(d)
		await w.syncOtherVault()
		expect(w.status(d.commitment)).toBe(NoteStatus.PENDING)
	})

	// A registered note may be older than the cursor, so a spend of it may lie outside every scan this client runs.
	it("is not taken from the read behind a note registered after the cursor passed it", async () => {
		const w = world()
		const old = w.depositUnscanned(1n)
		w.approve(old)
		await w.sync()
		await w.register(old)
		await w.sync()
		expect(w.status(old.commitment)).toBe(NoteStatus.PENDING)
	})

	// The sync has no demotion for a commitment that leaves the chain. Such a note cannot be spent: no state root the
	// vault knows holds its leaf, so the proof finds no leaf or the vault refuses the root, and nothing moves.
	it("is not withdrawn when a reorg drops the deposit after this session read it from the vault", async () => {
		const w = world()
		const d = await w.depositElsewhere(1n)
		await w.sync()
		w.reorgOut(d)
		w.approve(d)
		await w.sync()
		expect(w.status(d.commitment)).toBe(NoteStatus.ACTIVE)
	})
})
