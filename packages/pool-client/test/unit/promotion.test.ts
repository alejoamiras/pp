import { AddressSchema, type Hex, NoteManager, NoteStatus, PoolSessionDeposit, PoolSessionNoteDiscovery } from "@0xbow/privacy-pools-v2-sdk"
import { toHex } from "viem"
import { describe, expect, it } from "vitest"

type DiscoveryConfig = ConstructorParameters<typeof PoolSessionNoteDiscovery>[0]
type DepositConfig = ConstructorParameters<typeof PoolSessionDeposit>[0]
type DepositResult = Parameters<PoolSessionDeposit["executeDeposit"]>[0]
type AddNote = Parameters<NoteManager["addNote"]>[0]

const DEPLOY = 10n
const OWNER = "0x00000000000000000000000000000000000000a1"
const TOKEN = "0x00000000000000000000000000000000000000b2"
const word = (n: bigint): Hex => toHex(n, { size: 32 }) as Hex

type Deposit = { commitment: Hex; label: Hex; block: bigint }

/**
 * One vault and one owner, with an ASP that serves the empty deployment snapshot pp-env's stand-ins serve, so every
 * piece of promotion evidence must come from the chain or from the session's own reads. Every deposit is the owner's.
 */
function world() {
	const deposits: Deposit[] = []
	const approved = new Set<Hex>()
	const failingLookups = new Set<Hex>()
	let head = DEPLOY
	const inRange = (from: string, to: string) => deposits.filter((d) => d.block >= BigInt(from) && d.block <= BigInt(to))

	const poolVaultInteractor = {
		getCurrentCursor: async () => toHex(head),
		getNoteEvents: async (from: string, to: string) => inRange(from, to),
		getCommitmentTimestamp: async (commitment: Hex) => {
			if (failingLookups.has(commitment)) throw new Error("rpc unavailable")
			const d = deposits.find((x) => x.commitment === commitment)
			return d === undefined ? "0x0" : toHex(1_800_000_000n + d.block)
		},
		resolveTokenId: async (tokenId: Hex) => tokenId,
		getDepositedEvents: async (from: string, to: string) =>
			inRange(from, to).map((d) => ({ outputCommitment: d.commitment, blockNumber: toHex(d.block) })),
		getTransactedEvents: async () => [],
		getRagequitEvents: async () => [],
	}
	const noteFields = (d: Deposit) => ({
		commitment: d.commitment,
		value: "0x5",
		tokenId: TOKEN,
		label: d.label,
		noteSecret: word(BigInt(d.commitment) + 1n),
	})
	const noteManager = new NoteManager({})
	noteManager.setSyncCursor(toHex(DEPLOY) as Hex)
	const discovery = new PoolSessionNoteDiscovery({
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
		aspClient: { getAssociationSetLeaves: async () => [...approved] },
	} as unknown as DiscoveryConfig)
	const depositor = new PoolSessionDeposit({
		ownerAddress: OWNER,
		addressSchema: AddressSchema,
		noteManager,
		poolVaultInteractor,
		preparedTxVerifier: { assertMatches: () => {} },
		entrypointInteractor: { getAddress: () => OWNER, submitTransaction: async () => word(7n) },
		rpcInteractor: { waitForTransactionReceipt: async () => ({ status: true, txHash: word(7n) }) },
	} as unknown as DepositConfig)

	function mine(n: bigint): Deposit {
		head += 1n
		const d = { commitment: word(0x1000n + n), label: word(0x2000n + n), block: head }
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
			const pendingNote = {
				...noteFields(d),
				noteAddressHash: word(3n),
				status: NoteStatus.PENDING,
				isOwned: true,
				ownerAddress: OWNER,
			}
			await depositor.executeDeposit({ pendingNote, depositTx: {}, approvalTxs: [], approvalTx: null } as unknown as DepositResult)
			return d
		},
		reorgOut: (d: Deposit) => deposits.splice(deposits.indexOf(d), 1),
		async sync() {
			head += 1n
			await discovery.discoverNotes()
		},
		status: (d: { commitment: Hex }) => noteManager.getNotes().find((n) => n.commitment === d.commitment)?.status,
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
		expect(w.status(d)).toBe(NoteStatus.PENDING)
		w.approve(d)
		await w.sync()
		expect(w.status(d)).toBe(NoteStatus.ACTIVE)
	})

	it("follows the approval when the deposit's first timestamp lookup failed", async () => {
		const w = world()
		const d = await w.depositElsewhere(1n)
		w.approve(d)
		w.failingLookups.add(d.commitment)
		await w.sync()
		expect(w.status(d)).toBeUndefined()
		w.failingLookups.clear()
		await w.sync()
		expect(w.status(d)).toBe(NoteStatus.ACTIVE)
	})

	it("never comes from an approved label alone", async () => {
		const w = world()
		const imported = { commitment: word(0x3000n), label: word(0x4000n) }
		w.noteManager.addNote({
			...imported,
			noteAddressHash: word(3n),
			value: "0x5",
			tokenId: TOKEN,
			status: NoteStatus.PENDING,
			ownerAddress: OWNER,
			noteSecret: word(5n),
			isOwned: true,
			createdAtBlock: "0x1",
			spentAtBlock: null,
			txHash: word(6n),
		} as unknown as AddNote)
		w.approve(imported)
		await w.sync()
		await w.sync()
		expect(w.status(imported)).toBe(NoteStatus.PENDING)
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
		expect(w.status(d)).toBe(NoteStatus.ACTIVE)
	})
})
