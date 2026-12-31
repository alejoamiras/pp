import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import {
	type BatchItem,
	type BridgeClient,
	type BridgeReceipt,
	OUTPUT_SEED_SLOT,
	type openBridgeSession,
	outputSeedCapsule,
	sponsoredFpcAddress,
} from "@pp/bridge-core"
import type { Address, Hash, Hex } from "viem"
import { describe, expect, test, vi } from "vitest"
import type { StackManifestJson } from "../../build/target"
import { createBridgeDriver, createOutstanding } from "../bridge-driver"
import { createSendLock } from "../send-lock"
import type { BatchPick, BridgeEvent } from "../bridge-machine"
import { stageManifest } from "../capabilities"
import { BridgeFailure } from "../errors"
import { parseAztecAddress } from "../parse"
import type { Attempt, BatchPort, SubmitHooks } from "../ports"
import type { AztecAddress, BridgeRecordView } from "../stack-types"
import type { HeldWallet } from "../wallet/connector"
import { parseGrant } from "../wallet/grant"
import type { AztecDeps } from "./aztec"
import type { ClaimSealer } from "./claim-s1"
import type { DelegatingProver } from "./prover"
import { type PageStorage, type SessionDeps, stackSessions } from "./session"
import { hubStorage } from "../../test-utils/hub-tee"
import { QUIET_WATCH } from "../../test-utils/signer"
import type { SignerVerdict } from "../signer-verdict"

const A20 = (n: string) => `0x${n.repeat(20)}` as Address
const A32 = (n: string) => `0x${n.repeat(32)}`
const OWNER: Address = "0x00000000000000000000000000000000000000a1"
const SENDER: Address = "0x00000000000000000000000000000000000000b2"
const TX: Hash = `0x${"ab".repeat(32)}`
const RECIPIENT = A32("1c") as AztecAddress
/** What a claim's caller showed: `RECIPIENT`, and each record's amount in order, each with `receipt`'s message. */
const checked = (...amounts: bigint[]) => ({ from: RECIPIENT, amounts, receipts: amounts.map((_, i) => receipt(BigInt(91 + i))) })
const HUB = A32("08") as AztecAddress
const TOKEN = A32("09") as AztecAddress
const MANIFEST: StackManifestJson = {
	version: 1,
	chainId: 31337,
	l1Rpc: "http://127.0.0.1:8545",
	aztecNode: "http://127.0.0.1:8080",
	pool: {
		poolVault: A20("01"),
		entrypoint: A20("02"),
		aspRegistry: A20("03"),
		keystore: A20("04"),
		asset: A20("05"),
		deployBlock: "12",
		aspApiUrl: "http://127.0.0.1:8600",
	},
	bridge: {
		factory: A20("06"),
		portal: A20("07"),
		hub: HUB,
		token: TOKEN,
		registry: A32("0a"),
		deployBlock: "34",
		decimals: 6,
		nameWord: "0x0054657374000000000000000000000000000000000000000000000000000000",
		symbolWord: "0x0054535400000000000000000000000000000000000000000000000000000000",
	},
}

const receipt = (nullifier: bigint): BridgeReceipt => ({
	l1TxHash: TX,
	portal: A20("07"),
	messageKey: A32("33") as Hex,
	leafIndex: nullifier,
	nullifier,
	changeCommitment: 11n,
	amount: 70n,
	asset: A20("05"),
})
const view = (id: string, nullifier: bigint, step: unknown) => ({
	id,
	nullifier,
	recipient: { toString: () => RECIPIENT },
	amount: 70n,
	step,
	receipt: receipt(nullifier),
})

const attempt = (seq: number, note: bigint): Attempt =>
	Object.freeze({
		seq,
		owner: OWNER,
		sender: SENDER,
		demo: false,
		recipient: RECIPIENT,
		deployment: `31337:${A20("07")}:${HUB}`,
		chainId: 31337,
		epoch: 1,
		note,
		amount: 70n,
	})

const storage = (): PageStorage => ({ getItem: () => null, setItem: () => {}, removeItem: () => {}, key: () => null, length: 0 })

/** A stack session over a fake bridge client and Aztec wallet, the grant naming the SponsoredFPC bridge-core pays through. */
async function rig(sealer?: ClaimSealer) {
	const fpc = parseAztecAddress((await sponsoredFpcAddress()).toString()) as AztecAddress
	const manifest = stageManifest("2a", { hub: HUB, token: TOKEN, sponsoredFpc: fpc, claimS1: sealer !== undefined })
	const grant = parseGrant(manifest, {
		granted: manifest.capabilities.map((c) => (c.type === "accounts" ? { ...c, accounts: [{ alias: "a", item: RECIPIENT }] } : c)),
	})
	const sends: ExecutionPayload[] = []
	const wallet = {
		getChainInfo: async () => ({ chainId: new Fr(31337n), version: new Fr(5n) }),
		getAccounts: async () => [{ alias: "a", item: SdkAddress.fromStringUnsafe(RECIPIENT) }],
		registerContract: async () => {},
		sendTx: vi.fn(async (payload: ExecutionPayload) => {
			sends.push(payload)
			return { txHash: { toString: () => A32("dd") } }
		}),
	}
	const held: HeldWallet = { epoch: 1, wallet: wallet as unknown as Wallet, grant, kind: "extension" }
	const mined = {
		status: "proposed",
		isPending: () => false,
		isDropped: () => false,
		isMined: () => true,
		hasExecutionSucceeded: () => true,
	}
	const aztec: AztecDeps = {
		deployment: { hub: HUB, token: TOKEN, chainId: 31337 },
		node: {
			getContract: async (a: unknown) => ({ address: a }),
			getTxReceipt: async (txHash: unknown) => ({ ...mined, txHash }),
			getNodeInfo: async () => ({ l1ChainId: 31337, rollupVersion: 5 }),
			getPublicStorageAt: hubStorage(HUB),
		} as never,
		current: () => held,
		hubTee: NO_HUB_TEE,
	}
	/** As bridge-core builds a claim: unpaid, with an output seed of its own for the token. */
	const claimPart = (n: bigint) =>
		new ExecutionPayload(
			[{ to: SdkAddress.fromStringUnsafe(HUB), name: "claim_from_pool", args: [new Fr(n)] } as never],
			[],
			[outputSeedCapsule(SdkAddress.fromStringUnsafe(TOKEN))],
			[],
			undefined,
		)
	const client = {
		records: vi.fn(async () => [view("r1", 91n, "claimable"), view("r2", 92n, "claimable")]),
		recover: vi.fn(async () => []),
		checkSponsor: vi.fn(async (_limit: bigint) => {}),
		claimCall: vi.fn(async (_s: unknown, r: BridgeReceipt) => claimPart(r.nullifier)),
		submitBatch: vi.fn(async (): Promise<readonly BatchItem[]> => []),
		waitClaimable: vi.fn(async () => {}),
	}
	const deps: SessionDeps = {
		manifest: MANIFEST,
		deposit: null,
		reads: {} as SessionDeps["reads"],
		prover: { cancel: vi.fn() } as unknown as DelegatingProver,
		artifacts: { kind: "gateway", urls: ["http://127.0.0.1:5173"] },
		l1: { spendWallet: vi.fn(() => ({ marker: "pinned client" })) } as unknown as SessionDeps["l1"],
		aztec,
		storage: storage(),
		open: (async () => ({ l1Address: OWNER, pool: { notes: async () => [] } })) as unknown as typeof openBridgeSession,
		checkPool: async () => {},
		prepare: (async (_s: unknown, r: { note: bigint }) => ({
			nullifier: r.note + 84n,
			amount: 70n,
			change: { label: 3n, value: 30n },
		})) as unknown as SessionDeps["prepare"],
		client: client as unknown as BridgeClient,
		...(sealer ? { sealer } : {}),
	}
	const session = await stackSessions(deps).open({ owner: OWNER, sign: async () => `0x${"5a".repeat(65)}` })
	return { session, batch: session.batch as BatchPort, client, wallet, sends, fpc }
}

const hooks: SubmitHooks = { reproving: () => {}, handoff: () => {}, sent: () => {} }
const on = { epoch: 1, handoff: () => {} }

describe("the stack session's batches", () => {
	test("places each outcome on its own note with the journal's record; a bridged one whose record cannot be read is uncertain", async () => {
		const r = await rig()
		const [a7, a8] = [attempt(1, 7n), attempt(2, 8n)]
		const [p7, p8] = [await r.session.prove(a7), await r.session.prove(a8)]
		r.client.submitBatch.mockResolvedValueOnce([
			{ nullifier: 92n, outcome: "open", code: "REVERTED", l1TxHash: TX, stale: null },
			{ nullifier: 91n, outcome: "bridged", receipt: receipt(91n) },
		])
		r.client.records.mockResolvedValueOnce([view("r2", 92n, { error: "REVERTED" })])
		const outcomes = await r.batch.submit([p7, p8], [a7, a8], hooks)
		expect(outcomes.map((o) => [o.note, o.outcome, "code" in o ? o.code : null, "record" in o ? o.record?.id : null])).toEqual([
			[8n, "open", "REVERTED", "r2"],
			[7n, "uncertain", "MINED_UNREAD", null],
		])
		await expect(r.batch.submit([p7, p8], [a7, a8], hooks), "each proof spends once").rejects.toMatchObject({ code: "SPEND_MISMATCH" })
		expect(r.client.submitBatch).toHaveBeenCalledTimes(1)
	})

	test("a bridged item whose journal record has no receipt yet carries core's verified one, so its claim can be waited on", async () => {
		const r = await rig()
		const [a7, a8] = [attempt(1, 7n), attempt(2, 8n)]
		const [p7, p8] = [await r.session.prove(a7), await r.session.prove(a8)]
		r.client.submitBatch.mockResolvedValueOnce([
			{ nullifier: 91n, outcome: "bridged", receipt: receipt(91n) },
			{ nullifier: 92n, outcome: "bridged", receipt: receipt(92n) },
		])
		r.client.records.mockResolvedValue([{ ...view("r1", 91n, "submitted"), receipt: undefined }, view("r2", 92n, "mined")] as never)
		const outcomes = await r.batch.submit([p7, p8], [a7, a8], hooks)
		expect(outcomes.map((o) => [o.note, o.outcome, "record" in o ? o.record?.receipt : null])).toEqual([
			[7n, "bridged", receipt(91n)],
			[8n, "bridged", receipt(92n)],
		])
		await r.session.waitClaimable({ id: "r1", receipt: receipt(91n) }, new AbortController().signal)
		expect(r.client.waitClaimable).toHaveBeenCalledWith(receipt(91n), expect.anything())
	})

	// Fails if a bridged item carries the journal's receipt of its own transaction at an earlier leaf, which a
	// reorganisation dropped and a read behind still shows.
	test("a bridged item over a journal record of its transaction at another leaf carries core's receipt", async () => {
		const r = await rig()
		const [a7, a8] = [attempt(1, 7n), attempt(2, 8n)]
		const [p7, p8] = [await r.session.prove(a7), await r.session.prove(a8)]
		r.client.submitBatch.mockResolvedValueOnce([
			{ nullifier: 91n, outcome: "bridged", receipt: receipt(91n) },
			{ nullifier: 92n, outcome: "bridged", receipt: receipt(92n) },
		])
		const earlier: BridgeReceipt = { ...receipt(91n), leafIndex: 5n, messageKey: A32("34") as Hex }
		r.client.records.mockResolvedValue([{ ...view("r1", 91n, "mined"), receipt: earlier }, view("r2", 92n, "mined")] as never)
		const [bridged] = await r.batch.submit([p7, p8], [a7, a8], hooks)
		expect(bridged && "record" in bridged ? bridged.record?.receipt : null).toEqual(receipt(91n))
		await r.session.waitClaimable({ id: "r1", receipt: receipt(91n) }, new AbortController().signal)
		expect(r.client.waitClaimable).toHaveBeenCalledWith(receipt(91n), expect.anything())
	})

	test("a bridged item over an earlier attempt's record of another amount and recipient carries core's receipt, amount and recipient", async () => {
		const r = await rig()
		const [a7, a8] = [attempt(1, 7n), attempt(2, 8n)]
		const [p7, p8] = [await r.session.prove(a7), await r.session.prove(a8)]
		const copied: BridgeReceipt = { ...receipt(91n), l1TxHash: A32("c0") as Hash }
		r.client.submitBatch.mockResolvedValueOnce([
			{ nullifier: 91n, outcome: "bridged", receipt: copied },
			{ nullifier: 92n, outcome: "open", code: "REVERTED", l1TxHash: TX, stale: null },
		])
		// A copy of the spend landed before the batch replaced the journal's reverted attempt of 50 to another account.
		const stale = { ...view("r1", 91n, { error: "REVERTED" }), recipient: { toString: () => A32("2d") }, amount: 50n, l1TxHash: TX }
		r.client.records.mockResolvedValueOnce([{ ...stale, receipt: undefined }] as never)
		const [bridged] = await r.batch.submit([p7, p8], [a7, a8], hooks)
		expect(bridged).toMatchObject({
			note: 7n,
			outcome: "bridged",
			record: { id: "r1", amount: 70n, recipient: RECIPIENT, l1TxHash: copied.l1TxHash, receipt: copied },
		})
	})

	test("claims a copied bridge recover lists with the receipt being claimed, over the journal's record of an earlier attempt under its id", async () => {
		const r = await rig()
		const [a7, a8] = [attempt(1, 7n), attempt(2, 8n)]
		const [p7, p8] = [await r.session.prove(a7), await r.session.prove(a8)]
		const copied: BridgeReceipt = { ...receipt(91n), l1TxHash: A32("c0") as Hash }
		r.client.submitBatch.mockResolvedValueOnce([
			{ nullifier: 91n, outcome: "bridged", receipt: copied },
			{ nullifier: 92n, outcome: "open", code: "REVERTED", l1TxHash: TX, stale: null },
		])
		// Core reads the journal's attempt of 50 against the copy's spend: consumed elsewhere.
		const stale = { ...view("r1", 91n, { error: "CONSUMED_ELSEWHERE" }), amount: 50n, l1TxHash: TX, receipt: undefined }
		r.client.records.mockResolvedValue([stale] as never)
		await r.batch.submit([p7, p8], [a7, a8], hooks)
		r.client.recover.mockResolvedValue([{ id: "r1", ...copied, step: "claimable" }] as never)
		const shown = { ...checked(copied.amount), receipts: [copied] }
		await expect(r.batch.claim(["r1"], on, shown)).resolves.toEqual({ txHash: A32("dd"), status: "success" })
		expect(r.client.claimCall).toHaveBeenCalledWith(expect.anything(), copied)

		r.client.recover.mockResolvedValue([{ id: "r1", ...copied, l1TxHash: TX, step: "claimable" }] as never)
		await expect(r.batch.claim(["r1"], on, shown), "another receipt under the id").rejects.toMatchObject({
			code: "NOT_CLAIMABLE",
		})
		expect(r.sends).toHaveLength(1)
	})

	test("refuses a chunk holding a record claimed since it was read, or one not to the checked recipient at its checked amount, before asking the wallet, and sends a ready one once", async () => {
		const r = await rig()
		const both = checked(70n, 70n)
		r.client.records.mockResolvedValue([view("r1", 91n, "claimable"), view("r2", 92n, "claimed")])
		await expect(r.batch.claim(["r1", "r2"], on, both)).rejects.toMatchObject({ code: "NOT_CLAIMABLE", claimed: ["r2"] })
		// A claimed record under the id at another amount (an earlier attempt) refuses the chunk without being named claimed.
		r.client.records.mockResolvedValue([view("r1", 91n, "claimable"), { ...view("r2", 92n, "claimed"), amount: 50n }])
		await expect(r.batch.claim(["r1", "r2"], on, both)).rejects.toMatchObject({ code: "NOT_CLAIMABLE", claimed: [] })
		// So does one at the same amount claimed under another message's receipt: another bridge of the note.
		const other = { ...receipt(92n), messageKey: A32("36") as Hex }
		r.client.records.mockResolvedValue([view("r1", 91n, "claimable"), { ...view("r2", 92n, "claimed"), receipt: other }])
		await expect(r.batch.claim(["r1", "r2"], on, both)).rejects.toMatchObject({ code: "NOT_CLAIMABLE", claimed: [] })
		// One claimed under its message from a replacement transaction is its claim: one claim consumes the message.
		const replaced = { ...receipt(92n), l1TxHash: A32("37") as Hex }
		r.client.records.mockResolvedValue([view("r1", 91n, "claimable"), { ...view("r2", 92n, "claimed"), receipt: replaced }])
		await expect(r.batch.claim(["r1", "r2"], on, both)).rejects.toMatchObject({ code: "NOT_CLAIMABLE", claimed: ["r2"] })
		r.client.records.mockResolvedValue([view("r1", 91n, "claimable"), view("r2", 92n, "claimable")])
		await expect(r.batch.claim(["r1", "r2"], on, { ...both, from: A32("2d") as AztecAddress })).rejects.toMatchObject({
			code: "NOT_CLAIMABLE",
		})
		await expect(r.batch.claim(["r1", "r2"], on, checked(70n, 71n))).rejects.toMatchObject({ code: "NOT_CLAIMABLE" })
		expect(r.wallet.sendTx).not.toHaveBeenCalled()

		await expect(r.batch.claim(["r1", "r2"], on, both)).resolves.toEqual({ txHash: A32("dd"), status: "success" })
		const [payload] = r.sends
		expect(payload?.calls.map((c) => [parseAztecAddress(c.to), c.name])).toEqual([
			[r.fpc, "sponsor_unconditionally"],
			[HUB, "claim_from_pool"],
			[HUB, "claim_from_pool"],
		])
		const seeds = payload?.capsules.map((c) => [parseAztecAddress(c.contractAddress), c.storageSlot.toString()])
		expect(seeds, "one output seed for the transaction, not one per claim").toEqual([[TOKEN, OUTPUT_SEED_SLOT.toString()]])
		expect(r.sends).toHaveLength(1)
	})

	// Fails if a chunk hands the wallet a receipt the latest reads no longer show: its transaction dropped, and the
	// note bridged again at the same amount and recipient, which the journal and `recover` now answer under its id.
	test("refuses a chunk whose receipt the reads before the wallet no longer show", async () => {
		const r = await rig()
		r.client.records.mockResolvedValue([view("r1", 91n, "claimable")])
		await r.session.records()
		const again: BridgeReceipt = { ...receipt(91n), l1TxHash: A32("c2") as Hash, messageKey: A32("35") as Hex }
		r.client.records.mockResolvedValue([{ ...view("r1", 91n, "claimable"), receipt: again }])
		r.client.recover.mockResolvedValue([{ id: "r1", ...again, step: "claimable" }] as never)
		await expect(r.batch.claim(["r1"], on, checked(70n))).rejects.toMatchObject({ code: "NOT_CLAIMABLE" })
		expect(r.wallet.sendTx).not.toHaveBeenCalled()
	})

	// Fails if a batch whose claims publish an S1 sends without it, or seals other claims than the ones it sends, in
	// another order or to another recipient.
	test("where claims publish an S1, a chunk sends the sealed batch of its receipts in order, and a landed one is let go", async () => {
		let sealed: ExecutionPayload | undefined
		const emit = { to: SdkAddress.fromStringUnsafe(TOKEN), name: "emit_validity", args: [] } as never
		const seal = async (c: Parameters<ClaimSealer["seal"]>[0]) => {
			sealed = new ExecutionPayload([...c.claims.calls, emit], [], [], [], c.claims.feePayer)
			return sealed
		}
		const sealer = {
			ready: vi.fn(async () => {}),
			seal: vi.fn(seal),
			landed: vi.fn(),
			forget: vi.fn(),
			unsent: vi.fn(async () => undefined),
			watch: QUIET_WATCH,
		}
		const r = await rig(sealer)
		await expect(r.batch.claim(["r1", "r2"], on, checked(70n, 70n))).resolves.toMatchObject({ status: "success" })
		const [asked] = sealer.seal.mock.calls[0] ?? []
		if (!asked) throw new Error("the chunk was not sealed")
		expect(asked.receipts.map((x) => x.nullifier)).toEqual([91n, 92n])
		expect(asked.recipient).toBe(RECIPIENT)
		expect(asked.claims.calls.map((c) => c.name)).toEqual(["sponsor_unconditionally", "claim_from_pool", "claim_from_pool"])
		expect(r.sends).toEqual([sealed])
		expect(sealer.landed.mock.calls).toEqual([[RECIPIENT, asked.receipts]])
	})

	// Fails if a verdict on the signer written after the claims' seal signed lets the chunk reach the wallet, while the page
	// says it claims nothing more through the signer.
	test("where claims publish an S1, a verdict written after the seal stops the chunk before the wallet", async () => {
		let standing: SignerVerdict | null = null
		const sealer = {
			ready: vi.fn(async () => {}),
			seal: vi.fn(async (c: Parameters<ClaimSealer["seal"]>[0]) => {
				standing = { kind: "unreachable", code: "SIGNER_UNREACHABLE" }
				return c.claims
			}),
			landed: vi.fn(),
			forget: vi.fn(),
			unsent: vi.fn(async () => undefined),
			pinner: vi.fn(),
			watch: { ...QUIET_WATCH, verdict: () => standing },
		}
		const r = await rig(sealer)
		await expect(r.batch.claim(["r1", "r2"], on, checked(70n, 70n))).rejects.toMatchObject({ code: "SIGNER_UNREACHABLE" })
		expect([sealer.seal.mock.calls.length, r.wallet.sendTx.mock.calls.length, sealer.landed.mock.calls.length]).toEqual([1, 0, 0])
	})

	// Fails if a chunk whose session closed while its claims were read, as Forget this device closes it, still asks the
	// enclave for its S1.
	test("where claims publish an S1, a chunk whose session closes while its claims are read seals and sends nothing", async () => {
		const sealer = {
			ready: vi.fn(),
			seal: vi.fn(),
			landed: vi.fn(),
			forget: vi.fn(),
			unsent: vi.fn(),
			watch: QUIET_WATCH,
		}
		const r = await rig(sealer)
		let reach = () => {}
		const reached = new Promise<void>((x) => (reach = x))
		let release = () => {}
		const read = new Promise<void>((x) => (release = x))
		const part = r.client.claimCall.getMockImplementation() as (s: unknown, x: BridgeReceipt) => Promise<unknown>
		r.client.claimCall.mockImplementationOnce(async (s: unknown, x: BridgeReceipt) => {
			reach()
			await read
			return part(s, x) as never
		})
		const run = r.batch.claim(["r1", "r2"], on, checked(70n, 70n))
		await reached
		r.session.close()
		release()
		await expect(run).rejects.toMatchObject({ code: "SESSION_CLOSED" })
		expect([sealer.seal.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([0, 0])
	})

	test("a chunk an empty sponsor cannot pay for fails before the wallet sees it; only emptiness is checked", async () => {
		const r = await rig()
		const { BridgeClientError } = await import("@pp/bridge-core")
		r.client.checkSponsor.mockRejectedValueOnce(new BridgeClientError("SPONSOR_SHORT"))
		await expect(r.batch.claim(["r1", "r2"], on, checked(70n, 70n))).rejects.toMatchObject({ code: "SPONSOR_SHORT" })
		expect(r.client.checkSponsor.mock.calls).toEqual([[0n]])
		expect([r.wallet.sendTx.mock.calls.length, r.client.claimCall.mock.calls.length]).toEqual([0, 0])
	})

	test("a chunk whose recover read fails still names the record the journal read claimed, and the driver places that pick claimed", async () => {
		const r = await rig()
		// The page and the driver's read before the chunk saw r2 claimable; another device claimed it since.
		r.client.records.mockResolvedValueOnce([view("r2", 92n, "claimable")])
		const [record] = (await r.session.records()) as [BridgeRecordView]
		r.client.records.mockResolvedValueOnce([view("r2", 92n, "claimable")])
		r.client.recover.mockResolvedValueOnce([])
		r.client.records.mockResolvedValueOnce([view("r2", 92n, "claimed")])
		r.client.recover.mockRejectedValueOnce(new BridgeFailure("RPC_FAILED"))
		const deployment = attempt(1, 7n).deployment
		const driver = createBridgeDriver({
			outstanding: createOutstanding(createSendLock()),
			session: r.session,
			deployment: { id: deployment, chainId: 31337 },
			timer: { now: () => 0, sleep: async () => true },
			frame: async () => {},
			context: () => ({
				owner: OWNER,
				account: SENDER,
				selected: SENDER,
				demo: false,
				chainId: 31337,
				deployment,
				epoch: 1,
				aztecAccounts: [RECIPIENT],
			}),
			claimRefusal: () => null,
			sendRefusal: () => null,
		})
		const events: BridgeEvent[] = []
		const pick: BatchPick = { note: 7n, amount: 70n, state: "bridged", record, claim: "ready" }
		await driver.claimBatch([pick], (e) => events.push(e), new AbortController().signal)
		expect(events).toContainEqual({ type: "picks", picks: [{ note: 7n, state: "claimed", record }] })
		expect(events.at(-1)).toMatchObject({ type: "failed", failure: { code: "NOT_CLAIMABLE" } })
		expect(r.wallet.sendTx).not.toHaveBeenCalled()
	})
})
