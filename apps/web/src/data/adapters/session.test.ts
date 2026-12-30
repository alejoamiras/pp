import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import type { BridgeClient, BridgeReceipt, BridgeSession, openBridgeSession, PreparedBridgeSpend } from "@pp/bridge-core"
import { tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import { openPoolClient, PoolClientError, secretDerivationTypedData } from "@pp/pool-client"
import { createArtifacts } from "@pp/pool-client/circuits"
import { bridgeKeysTypedData } from "@pp/bridge-spec"
import { type Address, BaseError, type Hash, type Hex, TransactionNotFoundError, TransactionReceiptNotFoundError } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, test, vi } from "vitest"
import type { StackManifestJson } from "../../build/target"
import { virtualTimer } from "../../test-utils/timer"
import { createBridgeDriver, createOutstanding, type LiveContext } from "../bridge-driver"
import type { BridgeEvent } from "../bridge-machine"
import { openOwnerSession } from "../chain"
import { createSendLock } from "../send-lock"
import { stageManifest } from "../capabilities"
import { BridgeFailure, codeOf, isUserRejection, isWalletRefusal, messageOf, ProviderError, type UiCode } from "../errors"
import type { Attempt, L1Port, Proved, SubmitHooks } from "../ports"
import { registerOwner } from "../register"
import type { AztecAddress, BridgeRecordView } from "../stack-types"
import { readPool } from "../reconcile"
import type { HeldWallet } from "../wallet/connector"
import { parseGrant } from "../wallet/grant"
import type { WalletKind } from "../wallet/types"
import type { AztecDeps, DiscoveryPinning } from "./aztec"
import { type ClaimSealer, staleAnchor } from "./claim-s1"
import { type InjectedWallet, stackL1 } from "./l1"
import type { DelegatingProver } from "./prover"
import { JOURNAL_PREFIX, journalStore, l1TxState, type PageStorage, type SessionDeps, stackSessions } from "./session"
import { QUIET_WATCH } from "../../test-utils/signer"
import { signerCheck } from "../signer-verdict"
import { handled } from "../../test-utils/handled"

vi.mock("@pp/pool-client", async (actual) => {
	const m = await actual<typeof import("@pp/pool-client")>()
	return { ...m, openPoolClient: vi.fn(m.openPoolClient) }
})

vi.mock("@pp/pool-client/circuits", async (actual) => {
	const m = await actual<typeof import("@pp/pool-client/circuits")>()
	return { ...m, createArtifacts: vi.fn(m.createArtifacts) }
})

const A20 = (n: string) => `0x${n.repeat(20)}`
const A32 = (n: string) => `0x${n.repeat(32)}`
const OWNER: Address = "0x00000000000000000000000000000000000000a1"
const SENDER: Address = "0x00000000000000000000000000000000000000b2"
const SIGNATURE: Hex = `0x${"5a".repeat(65)}`
const TX: Hash = `0x${"ab".repeat(32)}`
const MINED_IN: Hash = `0x${"b1".repeat(32)}`
const RECIPIENT = A32("1c") as AztecAddress
const HUB = A32("08") as AztecAddress
const TOKEN = A32("09") as AztecAddress
const FPC = A32("0c") as AztecAddress
const ROLLUP = 5
const chainInfo = (version = ROLLUP) => ({ chainId: new Fr(31337n), version: new Fr(BigInt(version)) })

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
const DEPLOYMENT_ID = `31337:${A20("07")}:${HUB}`

const RECEIPT: BridgeReceipt = {
	l1TxHash: TX,
	portal: A20("07") as Address,
	messageKey: A32("33") as Hex,
	leafIndex: 4n,
	nullifier: 9n,
	changeCommitment: 11n,
	amount: 70n,
	asset: A20("05") as Address,
}

const missingReceipt = () => Promise.reject(new TransactionReceiptNotFoundError({ hash: TX }))
const missingTx = () => Promise.reject(new TransactionNotFoundError({ hash: TX }))

/** The 2a grant as a wallet that echoes the request answers it. */
/** The stage's grant, with `accounts` as the wallet's shared accounts. */
const grantOf = (...accounts: AztecAddress[]) =>
	parseGrant(stageManifest("2a", { hub: HUB, token: TOKEN, sponsoredFpc: FPC }), {
		granted: stageManifest("2a", { hub: HUB, token: TOKEN, sponsoredFpc: FPC }).capabilities.map((c) =>
			c.type === "accounts" ? { ...c, accounts: accounts.map((item, i) => ({ alias: `a${i}`, item })) } : c,
		),
	})
const GRANT = grantOf(RECIPIENT)

const CLAIM: ExecutionPayload = {
	calls: [
		{ to: FPC, name: "sponsor_unconditionally" },
		{ to: HUB, name: "claim_from_pool" },
	],
} as unknown as ExecutionPayload

function attempt(seq: number): Attempt {
	return Object.freeze({
		seq,
		owner: OWNER,
		sender: SENDER,
		demo: false,
		recipient: RECIPIENT,
		deployment: DEPLOYMENT_ID,
		chainId: 31337,
		epoch: 1,
		note: 7n,
		amount: 70n,
	})
}

const minedReceipt = {
	status: "proposed",
	isPending: () => false,
	isDropped: () => false,
	isMined: () => true,
	hasExecutionSucceeded: () => true,
}

/** A fresh Aztec wallet that records what it is asked. */
function freshWallet() {
	const calls: string[] = []
	const wallet = {
		getChainInfo: vi.fn(async () => {
			calls.push("getChainInfo")
			return chainInfo()
		}),
		getAccounts: vi.fn(async () => {
			calls.push("getAccounts")
			return [{ alias: "a", item: SdkAddress.fromStringUnsafe(RECIPIENT) }]
		}),
		simulateTx: vi.fn(async () => calls.push("simulateTx")),
		registerContract: vi.fn(async () => void calls.push("registerContract")),
		sendTx: vi.fn(async () => {
			calls.push("sendTx")
			return { txHash: { toString: () => A32("dd") } }
		}),
	}
	return { wallet, calls, asWallet: wallet as unknown as Wallet }
}

function memoryStorage(seed: Record<string, string> = {}): PageStorage & { data: Map<string, string> } {
	const data = new Map(Object.entries(seed))
	return {
		data,
		getItem: (k) => data.get(k) ?? null,
		setItem: (k, v) => void data.set(k, v),
		removeItem: (k) => void data.delete(k),
		key: (i) => [...data.keys()][i] ?? null,
		get length() {
			return data.size
		},
	}
}

/** A stack session over fakes at the bridge client, the Ethereum client and the Aztec wallet. */
function rig(
	o: Partial<Pick<SessionDeps, "open" | "checkPool" | "prepare" | "reads" | "l1" | "manifest" | "sealer">> = {},
	pin?: DiscoveryPinning,
) {
	const aztecWallet = freshWallet()
	let held: HeldWallet | null = { epoch: 1, wallet: aztecWallet.asWallet, grant: GRANT, kind: "extension" }
	const gate: { reached: () => void; open: Promise<void>; release: () => void } = {
		reached: () => {},
		open: Promise.resolve(),
		release: () => {},
	}
	const client = {
		preflight: vi.fn(async () => {}),
		checkSponsor: vi.fn(async (_limit: bigint) => {}),
		submitBatch: vi.fn(async () => []),
		submit: vi.fn(async () => RECEIPT),
		waitClaimable: vi.fn(async () => {}),
		claimPayload: vi.fn(async () => {
			gate.reached()
			await gate.open
			return CLAIM
		}),
		recover: vi.fn(async () => [{ ...RECEIPT, id: "r1", step: "claimable" }]),
		records: vi.fn(async () => [
			{ id: "r1", nullifier: 9n, recipient: { toString: () => RECIPIENT }, amount: 70n, step: "mined", receipt: RECEIPT },
		]),
	} as unknown as BridgeClient & Record<keyof BridgeClient, ReturnType<typeof vi.fn>>
	const spendWallet = vi.fn(() => ({ marker: "pinned client" }))
	const aztec: AztecDeps = {
		deployment: { hub: HUB, token: TOKEN, chainId: 31337 },
		node: {
			getContract: vi.fn(async (a) => ({ address: a })),
			getTxReceipt: vi.fn(async (txHash: unknown) => ({ ...minedReceipt, txHash })),
			getNodeInfo: vi.fn(async () => ({ l1ChainId: 31337, rollupVersion: ROLLUP })),
		} as never,
		current: () => held,
		...(pin ? { pin } : {}),
	}
	const spend = { amount: 70n, change: { label: 3n, value: 30n } } as unknown as PreparedBridgeSpend
	const prepare = vi.fn(async () => spend)
	const storage = memoryStorage({ other: "kept" })
	const deps: SessionDeps = {
		manifest: MANIFEST,
		deposit: null,
		reads: { getTransaction: missingTx, getTransactionReceipt: missingReceipt } as unknown as SessionDeps["reads"],
		prover: { cancel: vi.fn() } as unknown as DelegatingProver,
		artifacts: { kind: "gateway", urls: ["http://127.0.0.1:5173"] },
		l1: { spendWallet } as unknown as SessionDeps["l1"],
		aztec,
		storage,
		open: (async () => ({ l1Address: OWNER, pool: { notes: async () => [] } })) as unknown as typeof openBridgeSession,
		checkPool: async () => {},
		prepare: prepare as unknown as SessionDeps["prepare"],
		client,
		...o,
	}
	return {
		client,
		spend,
		spendWallet,
		prepare,
		aztecWallet,
		storage,
		open: () => stackSessions(deps).open({ owner: OWNER, sign: async () => SIGNATURE }),
		sessions: () => stackSessions(deps),
		replaceConnection: (next: HeldWallet | null) => {
			held = next
		},
		holdPayload: () => {
			let reach = () => {}
			const reached = new Promise<void>((r) => (reach = r))
			gate.reached = reach
			gate.open = new Promise<void>((r) => (gate.release = r))
			return reached
		},
		gate,
	}
}

const hooks = (): SubmitHooks & { reproved: string[] } => {
	const reproved: string[] = []
	return { reproved, reproving: (c) => reproved.push(c), handoff: () => {}, sent: () => {} }
}

describe("the stack session", () => {
	test("asks the pool's sign-in, checks it, then asks the bridge-keys signature, opens the bridge session with both, the page's prover and own origin, and reads notes through it", async () => {
		const prover = { cancel: vi.fn() } as unknown as DelegatingProver
		const artifacts: SessionDeps["artifacts"] = { kind: "gateway", urls: ["http://127.0.0.1:5173"] }
		const notes = [{ commitment: 1n }]
		const order: string[] = []
		const open = vi.fn(async () => ({ l1Address: OWNER, pool: { notes: async () => notes } }) as unknown as BridgeSession)
		const checkPool = vi.fn(async () => {
			order.push("check")
		})
		const BRIDGE_SIGNATURE: Hex = `0x${"6b".repeat(65)}`
		const sign = vi.fn(async (_td: unknown, step: string) => {
			order.push(step)
			return step === "pool" ? SIGNATURE : BRIDGE_SIGNATURE
		})
		const r = rig()
		const sessions = stackSessions({
			manifest: MANIFEST,
			deposit: null,
			reads: {} as SessionDeps["reads"],
			prover,
			artifacts,
			l1: {} as SessionDeps["l1"],
			aztec: {} as AztecDeps,
			storage: r.storage,
			open: open as typeof openBridgeSession,
			checkPool,
			client: r.client,
		})

		const session = await sessions.open({ owner: OWNER, sign })
		expect(order).toEqual(["pool", "check", "bridge"])
		expect(sign.mock.calls).toEqual([
			[secretDerivationTypedData(OWNER), "pool"],
			[bridgeKeysTypedData({ l1Address: OWNER, chainId: 31337, portal: MANIFEST.bridge.portal as Address }), "bridge"],
		])
		expect(checkPool).toHaveBeenCalledWith(OWNER, SIGNATURE)
		expect(open).toHaveBeenCalledWith(
			expect.objectContaining({
				l1Address: OWNER,
				signature: SIGNATURE,
				bridgeSignature: BRIDGE_SIGNATURE,
				artifacts,
				prover,
				manifest: expect.objectContaining({ chainId: 31337 }),
			}),
		)
		await expect(session.notes()).resolves.toBe(notes)
		session.cancelProve()
		expect(prover.cancel).toHaveBeenCalledOnce()
	})

	test("a pool sign-in that is not the owner's own stops before the second prompt, and the page gets POOL_SIGNATURE_INVALID", async () => {
		const open = vi.fn()
		// As bridge-core's `checkPoolSignature` refuses a signature that is not the owner's.
		const checkPool = vi.fn(async () => {
			throw new BridgeFailure("POOL_SIGNATURE_INVALID")
		})
		const r = rig({ open: open as typeof openBridgeSession, checkPool })
		const prompts: string[] = []
		const l1 = {
			accounts: async () => [OWNER],
			chainId: async () => 31337,
			signTypedData: async (_owner: Address, td: { primaryType: string }) => {
				prompts.push(td.primaryType)
				return `0x${"11".repeat(65)}`
			},
		} as unknown as L1Port
		const selected = () => ({ account: OWNER, chainId: 31337 })
		const opened = await openOwnerSession({ l1, sessions: r.sessions(), chainId: 31337, selected, current: () => true })
		expect(opened).toEqual({ ok: false, code: "POOL_SIGNATURE_INVALID", signed: 1 })
		expect([prompts, checkPool.mock.calls, open.mock.calls.length]).toEqual([
			[secretDerivationTypedData(OWNER).primaryType],
			[[OWNER, `0x${"11".repeat(65)}`]],
			0,
		])
	})

	test("a hash is mined or reverted by its receipt, pending with only a transaction, unknown with neither; an RPC failure is no answer", async () => {
		const found = () => Promise.resolve({ blockNumber: null })
		const state = (getTransactionReceipt: () => Promise<unknown>, getTransaction: () => Promise<unknown>) =>
			l1TxState({ getTransactionReceipt, getTransaction } as unknown as SessionDeps["reads"], TX)
		await expect(state(async () => ({ status: "success" }), missingTx)).resolves.toBe("mined")
		await expect(state(async () => ({ status: "reverted" }), found)).resolves.toBe("reverted")
		await expect(state(missingReceipt, found)).resolves.toBe("pending")
		await expect(state(missingReceipt, missingTx)).resolves.toBe("unknown")
		await expect(state(() => Promise.reject(new Error("fetch failed")), found)).rejects.toThrow("fetch failed")
		// In a block by the transaction read: its receipt, read again, decides, and one still missing reads pending.
		const inBlock = async () => ({ blockNumber: 9n })
		const then = (second: () => Promise<unknown>) => {
			const receipts = [missingReceipt, second]
			return () => (receipts.shift() ?? missingReceipt)()
		}
		await expect(
			state(
				then(async () => ({ status: "success" })),
				inBlock,
			),
		).resolves.toBe("mined")
		await expect(
			state(
				then(async () => ({ status: "reverted" })),
				inBlock,
			),
		).resolves.toBe("reverted")
		await expect(state(then(missingReceipt), inBlock)).resolves.toBe("pending")
		await expect(
			state(
				then(() => Promise.reject(new Error("fetch failed"))),
				inBlock,
			),
		).rejects.toThrow("fetch failed")
	})

	test("reads the owner's ETH at the endpoint's head, or at a block no earlier than one it is given, and names that block", async () => {
		const getBalance = vi.fn(async (_: { address: Address; blockNumber?: bigint }) => 5n)
		const r = rig({ reads: { getBalance, getBlockNumber: async () => 20n } as unknown as SessionDeps["reads"] })
		const session = await r.open()
		const reads = []
		for (const after of [undefined, 30n, 10n]) reads.push(await session.ethBalance(after))
		expect(reads).toEqual([
			{ wei: 5n, at: 20n },
			{ wei: 5n, at: 30n },
			{ wei: 5n, at: 20n },
		])
		expect(getBalance.mock.calls.map(([a]) => a.blockNumber)).toEqual([20n, 30n, 20n])
	})

	test("a reverted retry beside an earlier attempt still out is unconfirmed after a reload, never a bridge", async () => {
		const note = { commitment: 7n, label: 3n, value: 100n, asset: A20("05"), status: "approved" }
		const r = rig({
			open: (async () => ({
				l1Address: OWNER,
				pool: { notes: async () => [note], nullifierOf: async () => 9n },
			})) as unknown as typeof openBridgeSession,
			reads: {
				getTransactionReceipt: async () => ({ status: "reverted" }),
				getTransaction: async () => ({}),
			} as unknown as SessionDeps["reads"],
		})
		// bridge-core's view of it: no event, so no receipt, and the latest attempt's hash.
		r.client.records.mockResolvedValue([
			{ id: "r1", nullifier: 9n, recipient: { toString: () => RECIPIENT }, amount: 70n, l1TxHash: TX, step: "submitted" },
		])
		r.client.recover.mockResolvedValue([])
		const pool = await readPool(await r.open(), [RECIPIENT])
		expect(pool.bridges).toEqual([])
		expect([...pool.uncertain.keys()]).toEqual([7n])
	})

	test("a proof made under one attempt is refused under another before the bridge client sees it, and spends once", async () => {
		const r = rig()
		const session = await r.open()
		const a = attempt(1)
		const proved = await session.prove(a)
		expect(proved).toMatchObject({ note: 7n, label: 3n, amount: 70n, change: 30n })
		await expect(session.submit(proved, attempt(2), hooks())).rejects.toMatchObject({ code: "SPEND_MISMATCH" })
		await expect(session.submit(proved, a, hooks())).rejects.toMatchObject({ code: "SPEND_MISMATCH" })
		await expect(session.submit({ ...proved } as Proved, a, hooks())).rejects.toMatchObject({ code: "SPEND_MISMATCH" })
		expect(r.client.submit).not.toHaveBeenCalled()
		expect(r.spendWallet).not.toHaveBeenCalled()

		const again = await session.prove(a)
		const record = await session.submit(again, a, hooks())
		expect(r.client.submit).toHaveBeenCalledOnce()
		expect(r.client.submit.mock.calls[0]?.[0]).toBe(r.spend)
		expect(record).toMatchObject({ id: "r1", recipient: RECIPIENT, step: "mined" })
	})

	test("a spend goes through the client pinned to its attempt, shows each re-proof, and takes the override only when asked", async () => {
		const r = rig()
		const session = await r.open()
		const a = attempt(1)
		const on = hooks()
		r.client.submit.mockImplementationOnce(async (_s: unknown, _w: unknown, _b: unknown, o: { onReprove: (c: string) => void }) => {
			o.onReprove("ASP_ROOT_STALE")
			return RECEIPT
		})
		await session.submit(await session.prove(a), a, on)
		expect(r.spendWallet).toHaveBeenCalledWith(a, on.handoff, on)
		expect(r.client.submit.mock.calls[0]?.[1]).toEqual({ marker: "pinned client" })
		expect(r.client.submit.mock.calls[0]?.[3]).not.toHaveProperty("acceptUncertain")
		expect(on.reproved).toEqual(["ASP_ROOT_STALE"])

		await session.submit(await session.prove(a), a, hooks(), { acceptUncertain: true })
		expect(r.client.submit.mock.calls[1]?.[3]).toMatchObject({ acceptUncertain: true })

		const { BridgeClientError } = await import("@pp/bridge-core")
		r.client.submit.mockRejectedValueOnce(new BridgeClientError("RPC_FAILED", { source: "UserRejectedRequestError" }))
		const declined = await session.submit(await session.prove(a), a, hooks()).catch((e: unknown) => e)
		expect(isUserRejection(declined)).toBe(true)
		// A verified receipt that neither the journal nor the chain names still went through.
		r.client.submit.mockResolvedValueOnce({ ...RECEIPT, nullifier: 99n })
		await expect(session.submit(await session.prove(a), a, hooks())).rejects.toMatchObject({ code: "MINED_UNREAD", l1TxHash: TX })
		const { bridge: _bridge, ...unbridged } = MANIFEST
		expect(() => rig({ manifest: unbridged as SessionDeps["manifest"] }).sessions()).toThrow(
			expect.objectContaining({ code: "DEPLOYMENT_MISMATCH" }),
		)
	})

	test("a bridge whose verified receipt came back reads MINED_UNREAD with its hash when its record cannot be read, and as the bridge when the journal lacks the receipt", async () => {
		const { BridgeClientError } = await import("@pp/bridge-core")
		const r = rig()
		const session = await r.open()
		const a = attempt(1)
		r.client.records.mockRejectedValueOnce(new BridgeClientError("RPC_FAILED", { source: "HttpRequestError" }))
		r.client.recover.mockRejectedValueOnce(new BridgeClientError("RPC_FAILED", { source: "HttpRequestError" }))
		const err = await session.submit(await session.prove(a), a, hooks()).catch((e: unknown) => e)
		const code = codeOf(err)
		expect({ code, l1TxHash: (err as { l1TxHash?: unknown }).l1TxHash }).toEqual({ code: "MINED_UNREAD", l1TxHash: TX })
		expect(messageOf("MINED_UNREAD")).not.toMatch(/try again/i)
		// A journal record that does not carry the receipt yet reads as the bridge, under its id.
		r.client.records.mockResolvedValueOnce([
			{ id: "r1", nullifier: 9n, recipient: { toString: () => RECIPIENT }, amount: 70n, step: { error: "MINED_UNREAD" } },
		])
		expect(await session.submit(await session.prove(a), a, hooks())).toMatchObject({ id: "r1", step: "mined", receipt: RECEIPT })
	})

	test("preflight hands the bridge client only the live connection's three calls, and simulations the grant allows", async () => {
		const r = rig()
		const session = await r.open()
		await session.preflight(RECIPIENT, 1)
		const { wallet } = r.client.preflight.mock.calls[0]![0] as {
			recipient: { toString(): string }
			wallet: Record<string, (...a: unknown[]) => Promise<unknown>>
		}
		expect(Object.keys(wallet).sort()).toEqual(["getAccounts", "getChainInfo", "simulateTx"])
		await wallet.getChainInfo?.()
		await wallet.getAccounts?.()
		await wallet.simulateTx?.({ calls: [{ to: FPC, name: "sponsor_unconditionally" }] }, { from: RECIPIENT })
		await expect(wallet.simulateTx?.({ calls: [{ to: TOKEN, name: "transfer_public" }] }, { from: RECIPIENT })).rejects.toMatchObject({
			code: "NOT_GRANTED",
		})
		expect(r.aztecWallet.calls).toEqual(["getChainInfo", "getAccounts", "simulateTx"])

		r.replaceConnection({ epoch: 2, wallet: freshWallet().asWallet, grant: GRANT, kind: "extension" })
		await expect(wallet.getAccounts?.()).rejects.toMatchObject({ code: "CONTEXT_CHANGED" })
		expect(r.aztecWallet.calls).toHaveLength(3)
	})

	// Fails if a wallet whose discovery cannot be pinned passes the preflight, so the Ethereum spend goes out for a claim
	// that wallet could never show; if a wallet the client's checks refuse (another network) is pinned at all; or if an
	// unpinned build registers anything there.
	test("where discovery is pinned, preflight pins the wallet after the client's checks, and a failed pin stops it", async () => {
		const to = vi.fn(async (_w: unknown) => {})
		to.mockRejectedValueOnce(new BridgeFailure("SYNCED_BEFORE_PIN"))
		const prepare = vi.fn(async () => to)
		const r = rig({}, { scopes: [], prepare })
		const session = await r.open()
		r.client.preflight.mockRejectedValueOnce(new BridgeFailure("CHAIN_MISMATCH"))
		await expect(session.preflight(RECIPIENT, 1)).rejects.toMatchObject({ code: "CHAIN_MISMATCH" })
		expect([prepare.mock.calls.length, r.aztecWallet.calls.includes("registerContract")]).toEqual([0, false])
		await expect(session.preflight(RECIPIENT, 1)).rejects.toMatchObject({ code: "SYNCED_BEFORE_PIN" })
		await session.preflight(RECIPIENT, 1)
		expect(r.client.preflight).toHaveBeenCalledTimes(3)
		expect(to.mock.calls.map(([w]) => w)).toEqual([r.aztecWallet.asWallet, r.aztecWallet.asWallet])
		const plain = rig()
		await (await plain.open()).preflight(RECIPIENT, 1)
		expect(plain.aztecWallet.calls).not.toContain("registerContract")
	})

	// Fails if a pinned build's spend can leave from a wallet whose discovery could not be pinned because the client's
	// preflight passed before the pin failed, or if that refusal spends the proof.
	test("where discovery is pinned, a spend pins its wallet first, and a failed pin sends nothing and keeps the proof", async () => {
		const to = vi.fn(async (_w: unknown) => {})
		const r = rig({}, { scopes: [], prepare: async () => to })
		const session = await r.open()
		const a = attempt(1)
		const proved = await session.prove(a)
		to.mockRejectedValue(new BridgeFailure("PIN_DIFFERS"))
		await expect(session.preflight(RECIPIENT, 1)).rejects.toMatchObject({ code: "PIN_DIFFERS" })
		expect(r.client.preflight).toHaveBeenCalledOnce()
		await expect(session.submit(proved, a, hooks())).rejects.toMatchObject({ code: "PIN_DIFFERS" })
		await expect(session.batch?.submit([proved], [a], hooks())).rejects.toMatchObject({ code: "PIN_DIFFERS" })
		expect([r.client.submit.mock.calls.length, r.client.submitBatch.mock.calls.length, r.spendWallet.mock.calls.length]).toEqual([
			0, 0, 0,
		])
		to.mockResolvedValue(undefined)
		await session.submit(proved, a, hooks())
		expect(r.client.submit).toHaveBeenCalledOnce()
	})

	// Fails if a build whose claims need the enclave's S1 spends on Ethereum while that signer refuses this page, which
	// would leave the bridged amount unclaimable from it, or if that refusal spends the proof.
	test("where claims publish an S1, preflight and each spend check the signer first, and a refusal sends nothing and keeps the proof", async () => {
		const ready = vi.fn(async () => {})
		const sealer = { ready, seal: vi.fn(), landed: vi.fn(), forget: vi.fn(), unsent: vi.fn(), pinner: vi.fn(), watch: QUIET_WATCH }
		const r = rig({ sealer })
		const session = await r.open()
		const a = attempt(1)
		const proved = await session.prove(a)
		ready.mockRejectedValue(new BridgeFailure("SIGNER_UNREACHABLE"))
		r.client.preflight.mockRejectedValueOnce(new BridgeFailure("CHAIN_MISMATCH"))
		await expect(session.preflight(RECIPIENT, 1)).rejects.toMatchObject({ code: "CHAIN_MISMATCH" })
		expect(ready).not.toHaveBeenCalled()
		await expect(session.preflight(RECIPIENT, 1)).rejects.toMatchObject({ code: "SIGNER_UNREACHABLE" })
		await expect(session.submit(proved, a, hooks())).rejects.toMatchObject({ code: "SIGNER_UNREACHABLE" })
		await expect(session.batch?.submit([proved], [a], hooks())).rejects.toMatchObject({ code: "SIGNER_UNREACHABLE" })
		expect([r.client.submit.mock.calls.length, r.client.submitBatch.mock.calls.length, r.spendWallet.mock.calls.length]).toEqual([
			0, 0, 0,
		])
		ready.mockResolvedValue(undefined)
		await session.submit(proved, a, hooks())
		expect([ready.mock.calls.length, r.client.submit.mock.calls.length]).toEqual([4, 1])
	})

	// Fails if a clear verdict stands in for the check before a spend: the signer can turn after the page's last check.
	test("a clear verdict is no pass: each spend checks the signer again, and one that turned since sends nothing", async () => {
		let failing: UiCode | null = null
		const { run, watch } = signerCheck(
			async () => {
				if (failing !== null) throw new BridgeFailure(failing)
			},
			{ timer: virtualTimer(), classify: codeOf, timedOut: () => new BridgeFailure("SIGNER_UNREACHABLE") },
		)
		const sealer = { ready: vi.fn(run), seal: vi.fn(), landed: vi.fn(), forget: vi.fn(), unsent: vi.fn(), pinner: vi.fn(), watch }
		const r = rig({ sealer })
		const session = await r.open()
		const a = attempt(1)
		const proved = await session.prove(a)
		await session.preflight(RECIPIENT, 1)
		expect(watch.verdict()).toBeNull()
		failing = "SIGNER_UNTRUSTED"
		await expect(session.submit(proved, a, hooks())).rejects.toMatchObject({ code: "SIGNER_UNTRUSTED" })
		expect([sealer.ready.mock.calls.length, r.client.submit.mock.calls.length, watch.verdict()?.kind]).toEqual([2, 0, "untrusted"])
	})

	// Fails if the pin comes before the signer check, which would pin a wallet for a bridge the signer then stops, or if a
	// refused check pins at all.
	test("where claims publish an S1 and discovery is pinned, the signer check comes first, and a refused one pins nothing", async () => {
		const order: string[] = []
		const ready = vi.fn(async () => {
			order.push("ready")
		})
		const to = vi.fn(async (_w: unknown) => {
			order.push("pin")
		})
		const sealer = { ready, seal: vi.fn(), landed: vi.fn(), forget: vi.fn(), unsent: vi.fn(), pinner: vi.fn(), watch: QUIET_WATCH }
		const r = rig({ sealer }, { scopes: [], prepare: async () => to })
		const session = await r.open()
		ready.mockImplementationOnce(async () => {
			order.push("ready")
			throw new BridgeFailure("SIGNER_UNTRUSTED")
		})
		await expect(session.preflight(RECIPIENT, 1)).rejects.toMatchObject({ code: "SIGNER_UNTRUSTED" })
		expect(to).not.toHaveBeenCalled()
		await session.preflight(RECIPIENT, 1)
		expect(order).toEqual(["ready", "ready", "pin"])
	})

	// Fails if a spend's own checks pin before the signer check, from a Submit or a batch's Submit that no preflight
	// warmed, or if a refused check pins at all.
	test.each(["submit", "batch"] as const)(
		"where claims publish an S1 and discovery is pinned, a %s with a cold pin checks the signer first",
		async (path) => {
			const order: string[] = []
			const ready = vi.fn(async () => {
				order.push("ready")
			})
			const to = vi.fn(async (_w: unknown) => {
				order.push("pin")
			})
			const sealer = { ready, seal: vi.fn(), landed: vi.fn(), forget: vi.fn(), unsent: vi.fn(), pinner: vi.fn(), watch: QUIET_WATCH }
			const r = rig({ sealer }, { scopes: [], prepare: async () => to })
			const session = await r.open()
			const a = attempt(1)
			const proved = await session.prove(a)
			const send = () => (path === "submit" ? session.submit(proved, a, hooks()) : session.batch?.submit([proved], [a], hooks()))
			ready.mockImplementationOnce(async () => {
				order.push("ready")
				throw new BridgeFailure("SIGNER_UNTRUSTED")
			})
			await expect(send()).rejects.toMatchObject({ code: "SIGNER_UNTRUSTED" })
			expect(to).not.toHaveBeenCalled()
			await send()
			expect(order).toEqual(["ready", "ready", "pin"])
		},
	)

	// Fails if a proof the spend refuses (another attempt's, spent, or a batch that is not one run) reaches the wallet's
	// pin before its refusal, or if a connection replaced while the pin runs still gets the spend.
	test("where discovery is pinned, a refused proof never reaches the pin, and a connection replaced during it sends nothing", async () => {
		let land: (() => void) | null = null
		const to = vi.fn((_w: unknown) => (land === null ? Promise.resolve() : new Promise<void>((resolve) => (land = resolve))))
		const r = rig({}, { scopes: [], prepare: async () => to })
		const session = await r.open()
		const a = attempt(1)
		const [proved, other] = [await session.prove(a), await session.prove(attempt(2))]
		await expect(session.submit(proved, attempt(2), hooks())).rejects.toMatchObject({ code: "SPEND_MISMATCH" })
		await expect(session.batch?.submit([proved, other], [a], hooks())).rejects.toMatchObject({ code: "SPEND_MISMATCH" })
		const twice = await session.prove(a)
		await expect(session.batch?.submit([twice, twice], [a, a], hooks())).rejects.toMatchObject({ code: "SPEND_MISMATCH" })
		expect(to).not.toHaveBeenCalled()

		const kept = await session.prove(a)
		land = () => {}
		const sent = handled(session.submit(kept, a, hooks()))
		await vi.waitFor(() => expect(to).toHaveBeenCalledOnce())
		r.replaceConnection({ epoch: 2, wallet: freshWallet().asWallet, grant: GRANT, kind: "extension" })
		land()
		await expect(sent).rejects.toMatchObject({ code: "CONTEXT_CHANGED" })
		expect(r.client.submit).not.toHaveBeenCalled()
		// The proof was kept: back on its own connection, the pin is cached and the same proof sends.
		r.replaceConnection({ epoch: 1, wallet: r.aztecWallet.asWallet, grant: GRANT, kind: "extension" })
		await session.submit(kept, a, hooks())
		expect([to.mock.calls.length, r.client.submit.mock.calls.length]).toEqual([1, 1])
	})

	test("records and recover carry the recipient as the app's hex, recover keeps the step core read, and a claim waits on and sends the record they named", async () => {
		const r = rig()
		const session = await r.open()
		const [recovered] = await session.recover(RECIPIENT)
		expect(recovered).toMatchObject({ id: "r1", recipient: RECIPIENT, step: "claimable", l1TxHash: TX })
		expect(recovered?.receipt, "the receipt a claim sends carries no id or step").toEqual(RECEIPT)
		r.client.recover.mockResolvedValueOnce([{ ...RECEIPT, id: "r1", step: "mined" }])
		expect((await session.recover(RECIPIENT))[0]?.step).toBe("mined")
		const [listed] = await session.records()
		expect(listed?.recipient).toBe(RECIPIENT)
		const signal = new AbortController().signal
		await session.waitClaimable({ id: "r1", receipt: RECEIPT }, signal)
		expect(r.client.waitClaimable).toHaveBeenCalledWith(RECEIPT, { signal })
		await expect(session.waitClaimable({ id: "unknown", receipt: RECEIPT }, signal)).rejects.toMatchObject({ code: "NOT_CLAIMABLE" })
		r.client.records.mockResolvedValueOnce([
			{ id: "r2", nullifier: 9n, recipient: { toString: () => "not hex" }, amount: 70n, step: "mined" },
		])
		await expect(session.records()).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	test("a claim reads the records it has not seen, a recovered record stays claimable, and a receipt is found in the journal or else on the chain", async () => {
		const r = rig()
		const signal = new AbortController().signal
		const first = await r.open()
		// A row shown before its receipt waits on the journal's.
		await first.waitClaimable({ id: "r1" }, signal)
		r.client.records.mockResolvedValueOnce([
			{ id: "r2", nullifier: 8n, recipient: { toString: () => RECIPIENT }, amount: 70n, step: "submitted" },
		])
		await expect(first.waitClaimable({ id: "r2" }, signal)).rejects.toMatchObject({ code: "NOT_CLAIMABLE" })
		const second = await r.open()
		await second.recover(RECIPIENT)
		const reads = r.client.records.mock.calls.length
		await second.waitClaimable({ id: "r1", receipt: RECEIPT }, signal)
		expect(r.client.records.mock.calls.length).toBe(reads)
		const a = attempt(1)
		r.client.records.mockResolvedValueOnce([])
		expect(await second.submit(await second.prove(a), a, hooks())).toMatchObject({ id: "r1" })
		r.client.recover.mockResolvedValueOnce([])
		expect(await second.submit(await second.prove(a), a, hooks())).toMatchObject({ id: "r1" })
	})

	test("a closed session refuses each step before the bridge client or the wallet is asked", async () => {
		const r = rig()
		const session = await r.open()
		session.close()
		const claim = { epoch: 1, handoff: () => {} }
		const steps = [
			() => session.preflight(RECIPIENT, 1),
			() => session.prove(attempt(1)),
			() => session.submit({} as never, attempt(1), hooks()),
			() => session.claim("r1", claim, { from: RECIPIENT, amounts: [70n], receipts: [RECEIPT] }),
			() => session.registrationStep(),
			() => session.sendRegistration({ function: "setAuthPolicy", from: OWNER, to: OWNER, data: "0x01", value: 0n }, () => {}),
		]
		for (const step of steps) await expect(step()).rejects.toMatchObject({ code: "SESSION_CLOSED" })
		expect([r.client.preflight, r.client.submit, r.client.claimPayload, r.prepare].map((f) => f.mock.calls.length)).toEqual([
			0, 0, 0, 0,
		])
	})

	test("warms up only the circuit the app proves", async () => {
		const ensure = vi.fn(async () => {})
		vi.mocked(createArtifacts).mockReturnValueOnce({ ensure } as never)
		await (await rig().open()).warmUp()
		expect(ensure.mock.calls).toEqual([["transact_1x1"]])
	})

	test("the warm-up reads a failed proving file as PROVING_FILES_FAILED, checks again after any failure, and passes once for every sign-in", async () => {
		const other = new Error("the worker crashed")
		const ensure = vi
			.fn<() => Promise<void>>()
			.mockRejectedValueOnce(new PoolClientError("ARTIFACT_MISMATCH", "transact_1x1 provingKey: HTTP 404"))
			.mockRejectedValueOnce(other)
			.mockResolvedValueOnce(undefined)
		const files = { ensure } as never
		vi.mocked(createArtifacts).mockReturnValueOnce(files).mockReturnValueOnce(files).mockReturnValueOnce(files)
		const sessions = rig().sessions()
		const signIn = () => sessions.open({ owner: OWNER, sign: async () => SIGNATURE })
		const first = await signIn()
		await expect(first.warmUp()).rejects.toMatchObject({ name: "BridgeFailure", code: "PROVING_FILES_FAILED" })
		await expect(first.warmUp()).rejects.toBe(other)
		await first.warmUp()
		await (await signIn()).warmUp()
		expect(ensure).toHaveBeenCalledTimes(3)
	})

	test("a proof or a re-proof whose proving files failed reads PROVING_FILES_FAILED; a spend that failed its checks keeps SPEND_MISMATCH", async () => {
		const { BridgeClientError } = await import("@pp/bridge-core")
		const filesFailed = () => new BridgeClientError("SPEND_MISMATCH", { source: "ARTIFACT_MISMATCH" })
		const r = rig()
		const session = await r.open()
		const a = attempt(1)
		r.prepare.mockRejectedValueOnce(filesFailed())
		await expect(session.prove(a)).rejects.toMatchObject({ name: "BridgeFailure", code: "PROVING_FILES_FAILED" })
		r.client.submit.mockRejectedValueOnce(filesFailed())
		await expect(session.submit(await session.prove(a), a, hooks())).rejects.toMatchObject({
			name: "BridgeFailure",
			code: "PROVING_FILES_FAILED",
		})
		const spend = new BridgeClientError("SPEND_MISMATCH", { source: "ASSET_MISMATCH" })
		r.prepare.mockRejectedValueOnce(spend)
		await expect(session.prove(a)).rejects.toBe(spend)
	})

	test("a proof or a re-proof the prover could not make reads PROVE_FAILED; another unknown failure keeps RPC_FAILED", async () => {
		const { checkPoolSignature, openBridgeSession, prepareBridgeSpend } = await import("@pp/bridge-core")
		// The pool SDK's error as the built page holds it: the minifier renamed the class, not the name it sets.
		class XE extends Error {
			constructor(name: string) {
				super("x")
				this.name = name
			}
		}
		const prepareSpend = vi.fn(async (): Promise<unknown> => ({ amount: 70n, change: { label: 3n, value: 30n }, spentCommitment: 1n }))
		const unused = {
			changeOpening: vi.fn(),
			nullifierOf: vi.fn(),
			assertRecoverable: vi.fn(),
			assertFresh: vi.fn(),
			registrationStep: vi.fn(),
			prepareDeposit: vi.fn(),
		}
		const pool = { notes: async () => [], prepareSpend, ...unused }
		vi.mocked(openPoolClient).mockResolvedValue(pool as never)
		const r = rig({ open: openBridgeSession, checkPool: checkPoolSignature, prepare: prepareBridgeSpend })
		// As the bridge client's submit re-proves: `prepareBridgeSpend` over the session, before any send.
		r.client.submit.mockImplementation((s: PreparedBridgeSpend, _wallet: unknown, session: BridgeSession) =>
			prepareBridgeSpend(session, {
				note: s.spentCommitment,
				amount: s.amount,
				portal: MANIFEST.bridge.portal as Address,
				recipient: s.recipient,
			}),
		)
		// A real session checks both signatures and derives its claim key from the second: anvil's key #2 signs them.
		const owner = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a")
		const session = await r.sessions().open({ owner: owner.address, sign: (td) => owner.signTypedData(td as never) })
		const a = attempt(1)
		const proved = await session.prove(a)

		prepareSpend.mockRejectedValue(new XE("ProofGenerationFailed"))
		await expect(session.submit(proved, a, hooks())).rejects.toMatchObject({ name: "BridgeFailure", code: "PROVE_FAILED" })
		await expect(session.prove(a)).rejects.toMatchObject({ name: "BridgeFailure", code: "PROVE_FAILED" })
		prepareSpend.mockRejectedValue(new XE("WitnessPreparationFailed"))
		await expect(session.prove(a)).rejects.toMatchObject({
			name: "BridgeClientError",
			code: "RPC_FAILED",
			source: "WitnessPreparationFailed",
		})
	})

	test("the journal keeps to the app's prefix, and forgetting deletes only it and the claims' kept seeds", async () => {
		const sealer = {
			ready: vi.fn(),
			seal: vi.fn(),
			landed: vi.fn(),
			forget: vi.fn(),
			unsent: vi.fn(),
			pinner: vi.fn(),
			watch: QUIET_WATCH,
		}
		const r = rig({ sealer })
		const store = journalStore(r.storage)
		store.setItem("pp.bridge.j0.y", "read back")
		expect(store.getItem("pp.bridge.j0.y")).toBe("read back")
		store.removeItem("pp.bridge.j0.y")
		expect([...r.storage.data.keys()]).toEqual(["other"])
		journalStore(r.storage).setItem("pp.bridge.j1.x", "sealed")
		expect([...r.storage.data.keys()]).toEqual(["other", `${JOURNAL_PREFIX}pp.bridge.j1.x`])
		await r.sessions().forget()
		expect([[...r.storage.data.keys()], sealer.forget.mock.calls.length]).toEqual([["other"], 1])
	})
})

describe("a claim's handoff", () => {
	const RECORD: BridgeRecordView = {
		id: "r1",
		nullifier: 9n,
		recipient: RECIPIENT,
		amount: 70n,
		step: "claimable",
		l1TxHash: TX,
		receipt: RECEIPT,
	}

	async function claimRig(o: Parameters<typeof rig>[0] = {}) {
		const r = rig(o)
		const session = await r.open()
		await session.recover(RECIPIENT)
		const ctx: { -readonly [K in keyof LiveContext]: LiveContext[K] } = {
			owner: OWNER,
			account: SENDER,
			selected: SENDER,
			demo: false,
			chainId: 31337,
			deployment: DEPLOYMENT_ID,
			epoch: 1,
			aztecAccounts: [RECIPIENT],
		}
		let granted = true
		const events: string[] = []
		const driver = createBridgeDriver({
			outstanding: createOutstanding(createSendLock()),
			session,
			deployment: { id: DEPLOYMENT_ID, chainId: 31337 },
			timer: virtualTimer(),
			frame: async () => {},
			context: () => ({ ...ctx }),
			claimRefusal: () => (granted ? null : "NOT_GRANTED"),
			sendRefusal: () => null,
		})
		const seen: unknown[] = []
		const dispatch = (e: BridgeEvent) => {
			events.push(e.type)
			seen.push(e)
		}
		const claim = () => driver.claim(RECORD, dispatch, new AbortController().signal)
		const follow = (record: BridgeRecordView) => driver.follow(record, dispatch, new AbortController().signal)
		return { ...r, session, ctx, events, seen, claim, follow, revoke: () => (granted = false) }
	}

	// Fails if a single claim goes out against a message the reads show claimed, or no longer show unclaimed under its
	// receipt (claimable in the journal, or listed by `recover`), as a batch's chunk is refused: the chain refuses it
	// only past the handoff, where the page cannot tell it from a claim out.
	test("a single claim the reads do not show unclaimed under its receipt is refused before the payload or the wallet", async () => {
		const c = await claimRig()
		const at = (step: string) => [{ ...RECORD, recipient: { toString: () => RECIPIENT }, step, receipt: RECEIPT }]
		c.client.records.mockResolvedValue(at("claimed"))
		await c.claim()
		c.client.records.mockResolvedValue(at("mined"))
		c.client.recover.mockResolvedValue([])
		await c.claim()
		const ends = c.seen.filter((e) => ["failed", "claimed"].includes((e as BridgeEvent).type)) as BridgeEvent[]
		expect(ends.map((e) => (e.type === "failed" ? [e.failure.code, e.failure.offer] : e.type))).toEqual([
			"claimed",
			["NOT_CLAIMABLE", "check"],
		])
		expect([c.client.claimPayload.mock.calls.length, c.aztecWallet.wallet.sendTx.mock.calls.length]).toEqual([0, 0])
		c.client.records.mockResolvedValue(at("claimable"))
		await c.claim()
		expect(c.aztecWallet.wallet.sendTx).toHaveBeenCalledOnce()
	})

	// Fails if a follow or a claim sends another message's receipt cached under the row's id, as a later `recover`
	// leaves it (a node behind, a reorganisation), or the journal's; or if the claim goes while no read shows the row's
	// receipt unclaimed.
	test.each([
		["another transaction's", { l1TxHash: A32("d1") as Hash }],
		["its own transaction's, included again at another leaf", { leafIndex: 5n, messageKey: A32("34") as Hex }],
	])("a follow and a claim send the receipt their row shows, whatever a later read answered under its id: %s", async (_case, moved) => {
		const c = await claimRig()
		const dropped: BridgeReceipt = { ...RECEIPT, ...moved }
		c.client.recover.mockResolvedValue([{ ...dropped, id: "r1", step: "claimable" }])
		await c.session.recover(RECIPIENT)
		// The row is the bridge `recover` listed first; the journal has no record of it.
		c.client.records.mockResolvedValue([])
		await c.follow({ ...RECORD, step: "mined" })
		await c.claim()
		expect([c.client.claimPayload.mock.calls.length, c.aztecWallet.wallet.sendTx.mock.calls.length]).toEqual([0, 0])
		// Once the journal reads the row's receipt claimable, the claim goes with it.
		c.client.records.mockResolvedValue([{ ...RECORD, recipient: { toString: () => RECIPIENT }, step: "claimable", receipt: RECEIPT }])
		await c.claim()
		expect([c.client.waitClaimable.mock.calls[0]?.[0], c.client.claimPayload.mock.calls[0]?.[1]]).toEqual([RECEIPT, RECEIPT])
		expect(c.aztecWallet.wallet.sendTx).toHaveBeenCalledOnce()
	})

	test("sends from the recipient, paid inside the payload, after teaching a fresh wallet the hub and the token", async () => {
		const c = await claimRig()
		await c.claim()
		expect(c.aztecWallet.wallet.sendTx).toHaveBeenCalledOnce()
		const [payload, opts] = c.aztecWallet.wallet.sendTx.mock.calls[0] as unknown as [
			ExecutionPayload,
			{ from: { toString(): string }; wait: unknown },
		]
		expect(payload).toBe(CLAIM)
		expect([opts.from.toString(), opts.wait]).toEqual([RECIPIENT, "NO_WAIT"])
		const taught = c.aztecWallet.wallet.registerContract.mock.calls as unknown as [{ address: { toString(): string } }, unknown][]
		expect(taught.map(([i]) => i.address.toString())).toEqual([HUB, TOKEN])
		expect(taught[0]?.[1]).toBe(tokenBridgeHubArtifact)
		expect(c.events.at(-1)).toBe("claimed")
	})

	test("an empty sponsor ends the claim before the wallet sees it, offering the claim again; only emptiness is checked", async () => {
		const c = await claimRig()
		const { BridgeClientError } = await import("@pp/bridge-core")
		c.client.checkSponsor.mockRejectedValueOnce(new BridgeClientError("SPONSOR_SHORT"))
		await c.claim()
		expect(c.client.checkSponsor.mock.calls).toEqual([[0n]])
		expect([c.aztecWallet.wallet.sendTx.mock.calls.length, c.client.claimPayload.mock.calls.length]).toEqual([0, 0])
		expect(c.seen.at(-1)).toMatchObject({ type: "failed", failure: { code: "SPONSOR_SHORT", during: "claiming", offer: "claim" } })
	})

	describe("where claims publish an S1", () => {
		const SEALED = {
			calls: [...CLAIM.calls, { to: TOKEN, name: "emit_validity" }],
		} as unknown as ExecutionPayload
		const S1_GRANT = parseGrant(stageManifest("2a", { hub: HUB, token: TOKEN, sponsoredFpc: FPC, claimS1: true }), {
			granted: stageManifest("2a", { hub: HUB, token: TOKEN, sponsoredFpc: FPC, claimS1: true }).capabilities.map((c) =>
				c.type === "accounts" ? { ...c, accounts: [{ alias: "a0", item: RECIPIENT }] } : c,
			),
		})
		async function sealRig(seal: ClaimSealer["seal"], kind: WalletKind = "web") {
			const sealer = {
				ready: vi.fn(async () => {}),
				seal: vi.fn(seal),
				landed: vi.fn(),
				forget: vi.fn(),
				unsent: vi.fn(staleAnchor),
				pinner: vi.fn(),
				watch: QUIET_WATCH,
			}
			const c = await claimRig({ sealer })
			c.replaceConnection({ epoch: 1, wallet: c.aztecWallet.asWallet, grant: S1_GRANT, kind })
			return { ...c, sealer }
		}

		// Fails if a build whose claims publish an S1 sends a claim without it, or keeps its seed and anchor once it landed.
		test("the wallet sends the sealed claim of the record's receipt to its recipient, and a landed one is let go", async () => {
			const c = await sealRig(async () => SEALED)
			await c.claim()
			expect(c.sealer.seal).toHaveBeenCalledOnce()
			expect(c.sealer.seal.mock.calls[0]?.[0]).toMatchObject({ receipts: [RECEIPT], recipient: RECIPIENT, claims: CLAIM })
			const [sent] = c.aztecWallet.wallet.sendTx.mock.calls[0] as unknown as [ExecutionPayload]
			expect(sent).toBe(SEALED)
			expect(c.sealer.landed.mock.calls).toEqual([[RECIPIENT, [RECEIPT]]])
			expect(c.events.at(-1)).toBe("claimed")
		})

		// Fails if a claim whose session closed while it was prepared, as Forget this device closes it, still asks the
		// enclave for its S1 and leaves the sealer a seed and anchor the forget dropped.
		test("a claim whose session closes while its payload is read seals and sends nothing", async () => {
			const c = await sealRig(async () => SEALED)
			const reached = c.holdPayload()
			const run = c.claim()
			await reached
			c.session.close()
			c.gate.release()
			await run
			expect([c.sealer.seal.mock.calls.length, c.aztecWallet.wallet.sendTx.mock.calls.length]).toEqual([0, 0])
			expect(c.seen.at(-1)).toMatchObject({ type: "failed" })
		})

		// Fails if a claim whose signer refused, or answered for another request, reaches the wallet at all.
		test("a seal the signer refused reaches no sendTx, and offers the claim again in its words", async () => {
			const c = await sealRig(async () => Promise.reject(new BridgeFailure("SIGNER_REFUSED")))
			await c.claim()
			expect(c.aztecWallet.wallet.sendTx).not.toHaveBeenCalled()
			expect(c.seen.at(-1)).toMatchObject({ type: "failed", failure: { code: "SIGNER_REFUSED", during: "claiming", offer: "claim" } })
		})

		// Fails if a seal refused for an enclave the app does not trust reaches the wallet, or takes the claim's offer away
		// for good: the page's verdict withholds it while it stands, and gives it back with a pass.
		test("a seal refused for an enclave the app does not trust reaches no sendTx, and keeps the claim's offer", async () => {
			const c = await sealRig(async () => Promise.reject(new BridgeFailure("SIGNER_UNTRUSTED")))
			await c.claim()
			expect(c.aztecWallet.wallet.sendTx).not.toHaveBeenCalled()
			expect(c.seen.at(-1)).toMatchObject({
				type: "failed",
				failure: { code: "SIGNER_UNTRUSTED", during: "claiming", offer: "claim" },
			})
		})

		// Fails if a wallet that could not prove the S1's anchor, past the handoff, reads as a claim that may be out, or if
		// any other failure, or the same words from a kind of wallet they were not measured on, reads as nothing sent.
		test("a wallet behind the S1's anchor sent nothing: the claim fails in plain words and is offered again", async () => {
			const c = await sealRig(async () => SEALED)
			const behind = "Assertion failed: Last archive block number is smaller than the block number we want to prove against"
			c.aztecWallet.wallet.sendTx.mockRejectedValueOnce(new Error(JSON.stringify(behind)))
			await c.claim()
			expect(c.seen.at(-1)).toMatchObject({ type: "failed", failure: { code: "CLAIM_ANCHOR_STALE", offer: "claim" } })
			expect(c.sealer.landed).not.toHaveBeenCalled()
			// Any other failure past the handoff may follow a broadcast.
			c.aztecWallet.wallet.sendTx.mockRejectedValueOnce(new Error("socket hang up"))
			await c.claim()
			expect(c.events.at(-1)).toBe("claim-pending")
			const extension = await sealRig(async () => SEALED, "extension")
			extension.aztecWallet.wallet.sendTx.mockRejectedValueOnce(new Error(JSON.stringify(behind)))
			await extension.claim()
			expect(extension.events.at(-1)).toBe("claim-pending")
		})
	})

	const OTHER = A32("2d") as AztecAddress
	test.each([
		["at another amount", RECIPIENT, 71n],
		["to another recipient", OTHER, 70n],
	] as const)("a receipt read under the record's id since it was shown, %s, reaches no sendTx", async (_case, to, amount) => {
		const c = await claimRig()
		// Both accounts shared by the wallet, so only the claim's own check can refuse the other.
		c.aztecWallet.wallet.getAccounts.mockResolvedValue(
			[RECIPIENT, OTHER].map((a) => ({ alias: a, item: SdkAddress.fromStringUnsafe(a) })),
		)
		c.replaceConnection({ epoch: 1, wallet: c.aztecWallet.asWallet, grant: grantOf(RECIPIENT, OTHER), kind: "extension" })
		// The pool's poll reads `recover`, which caches what it lists under each id.
		c.client.recover.mockResolvedValueOnce([{ ...RECEIPT, amount, id: "r1", step: "claimable" }] as never)
		await c.session.recover(to)
		await c.claim()
		expect(c.aztecWallet.wallet.sendTx).not.toHaveBeenCalled()
		expect(c.events.at(-1)).toBe("failed")
	})

	const CHANGES = {
		account: (c: Awaited<ReturnType<typeof claimRig>>) =>
			Object.assign(c.ctx, {
				account: "0x00000000000000000000000000000000000000c3",
				selected: "0x00000000000000000000000000000000000000c3",
			}),
		chain: (c: Awaited<ReturnType<typeof claimRig>>) => Object.assign(c.ctx, { chainId: 1 }),
		epoch: (c: Awaited<ReturnType<typeof claimRig>>) => {
			c.ctx.epoch = 2
			c.replaceConnection({ epoch: 2, wallet: freshWallet().asWallet, grant: GRANT, kind: "extension" })
		},
		grant: (c: Awaited<ReturnType<typeof claimRig>>) => c.revoke(),
		"connection replaced before the page hears of it": (c: Awaited<ReturnType<typeof claimRig>>) =>
			c.replaceConnection({ epoch: 2, wallet: freshWallet().asWallet, grant: GRANT, kind: "extension" }),
		// The same channel, no disconnect: only the wallet's own answers show these.
		"recipient dropped by the wallet": (c: Awaited<ReturnType<typeof claimRig>>) =>
			c.aztecWallet.wallet.getAccounts.mockResolvedValue([]),
		"wallet moved to another rollup": (c: Awaited<ReturnType<typeof claimRig>>) =>
			c.aztecWallet.wallet.getChainInfo.mockResolvedValue(chainInfo(ROLLUP + 1)),
	} as const

	test.each(Object.keys(CHANGES) as (keyof typeof CHANGES)[])(
		"a change while the claim is held (%s) reaches no sendTx",
		async (change) => {
			const c = await claimRig()
			const reached = c.holdPayload()
			const run = c.claim()
			await reached
			CHANGES[change](c)
			c.gate.release()
			await run
			expect(c.aztecWallet.wallet.sendTx).not.toHaveBeenCalled()
			expect(c.events.at(-1)).toBe("failed")
		},
	)
})

describe("registration through the stack session", () => {
	const KEYSTORE: Address = "0x00000000000000000000000000000000000000c3"
	const call = (from: Address) => ({ function: "setAuthPolicy" as const, from, to: KEYSTORE, data: "0x01" as Hex, value: 0n as const })

	/**
	 * The real Ethereum port over an injected wallet on `chainId`, whose sends do `onSend`; `chainRead`
	 * holds its answer to viem's chain read before the send.
	 */
	function registering(
		o: {
			onSend?: (from: Address) => unknown
			chainId?: number
			step?: (after: bigint | undefined, owner: Address) => Promise<unknown>
			mined?: unknown
			/** The receipt each hash asked for answers with: its block and sender. */
			receipts?: Record<Hash, { blockNumber: bigint; from: Address }>
			chainRead?: Promise<void>
		} = {},
	) {
		const sends: { method: string; from: unknown }[] = []
		const wallet: InjectedWallet = {
			async request({ method, params }) {
				if (method === "eth_chainId")
					return o.chainRead?.then(() => `0x${(o.chainId ?? 31337).toString(16)}`) ?? `0x${(o.chainId ?? 31337).toString(16)}`
				if (method !== "eth_sendTransaction" && method !== "wallet_sendTransaction") throw new Error(`${method} unexpected`)
				const from = (params as [{ from: Address }])[0].from
				sends.push({ method, from })
				return (o.onSend ?? (() => TX))(from)
			},
		}
		const step = o.step ?? (async () => ({ status: "send", call: call(OWNER) }))
		const open = (async ({ l1Address }: { l1Address: Address }) => ({
			l1Address,
			pool: { registrationStep: (after?: bigint) => step(after, l1Address) },
		})) as unknown as typeof openBridgeSession
		const reads = {
			waitForTransactionReceipt: async ({ hash }: { hash: Hash }) => ({
				status: "success",
				blockNumber: o.receipts?.[hash]?.blockNumber ?? 7n,
				blockHash: MINED_IN,
				from: o.receipts?.[hash]?.from ?? OWNER,
				transactionHash: "mined" in o ? o.mined : hash,
			}),
		} as unknown as SessionDeps["reads"]
		return { r: rig({ open, reads, l1: stackL1({ l1ChainId: 31337, l1RpcUrl: MANIFEST.l1Rpc }, wallet) }), sends }
	}

	test("reads the pool client's keystore refusals in the page's codes", async () => {
		for (const [poolCode, code] of [
			["KEYSTORE_MISMATCH", "KEYSTORE_MISMATCH"],
			["REGISTERED_TO_OTHER_KEYS", "KEYS_REGISTERED_ELSEWHERE"],
		] as const) {
			const { r } = registering({ step: async () => Promise.reject(new PoolClientError(poolCode, "x")) })
			await expect((await r.open()).registrationStep()).rejects.toMatchObject({ code })
		}
	})

	test("passes any other failure through as it came: another pool-client code, or a plain error that names one", async () => {
		const plain = (code: string) => Object.assign(new Error("not the pool client"), { code })
		for (const failure of [new PoolClientError("ARTIFACT_MISMATCH", "x"), plain("KEYSTORE_MISMATCH")]) {
			const { r } = registering({ step: async () => Promise.reject(failure) })
			await expect((await r.open()).registrationStep()).rejects.toBe(failure)
		}
		for (const failure of [new PoolClientError("KEYSTORE_MISMATCH", "x"), plain("ARTIFACT_MISMATCH")]) {
			vi.mocked(createArtifacts).mockReturnValueOnce({ ensure: async () => Promise.reject(failure) } as never)
			await expect((await rig().open()).warmUp()).rejects.toBe(failure)
		}
	})

	test("sends only the owner's call, from the owner; the wallet's no reads as a refusal, its other chain as CHAIN_MISMATCH before the handoff", async () => {
		const handoff = vi.fn()
		const declined = registering({
			onSend: () => {
				throw new ProviderError(4001, "User rejected the request.")
			},
		})
		const s = await declined.r.open()
		await expect(s.sendRegistration(call(SENDER), handoff)).rejects.toMatchObject({ code: "REGISTER_FROM_OWNER" })
		expect(isWalletRefusal(await s.sendRegistration(call(OWNER), handoff).catch((e: unknown) => e))).toBe(true)
		expect(declined.sends).toEqual([{ method: "eth_sendTransaction", from: OWNER }])
		expect(handoff).toHaveBeenCalledTimes(1)

		const elsewhere = registering({ chainId: 1 })
		await expect((await elsewhere.r.open()).sendRegistration(call(OWNER), handoff)).rejects.toMatchObject({ code: "CHAIN_MISMATCH" })
		expect(elsewhere.sends).toEqual([])
		expect(handoff).toHaveBeenCalledTimes(1)
	})

	test.each(["User rejected the request: execution reverted", "User denied it: nonce too low"])(
		"reads the wallet's own no as a refusal though its text makes viem relabel it (%j)",
		async (message) => {
			const declined = registering({
				onSend: () => {
					throw new ProviderError(4001, message)
				},
			})
			const s = await declined.r.open()
			expect(isWalletRefusal(await s.sendRegistration(call(OWNER), () => {}).catch((e: unknown) => e))).toBe(true)
		},
	)

	test("sends as the owner, never the demo sender, and passes a wallet failure that is neither a no nor the chain check through as it came", async () => {
		const open = (async () => ({ l1Address: OWNER, pool: {} })) as unknown as typeof openBridgeSession
		for (const failure of [new Error("not viem's"), new BaseError("the node is down")]) {
			const settleWallet = vi.fn(() => ({ chain: undefined, sendTransaction: async () => Promise.reject(failure) }))
			const session = await rig({ open, l1: { settleWallet } as unknown as SessionDeps["l1"] }).open()
			await expect(session.sendRegistration(call(OWNER), () => {})).rejects.toBe(failure)
			expect(settleWallet).toHaveBeenCalledWith({ sender: OWNER, demo: false }, expect.any(Function))
		}
	})

	test.each([
		[-32000, "the node refused the transaction"],
		[-32000, "insufficient funds for gas * price + value"],
		[-32000, "nonce too low"],
		[-32000, "already known"],
		[-32000, "replacement transaction underpriced"],
		[-32602, "invalid params"],
	])("asks the wallet once when viem would retry a send failed with %i %j, and the run reads it as uncertain", async (code, message) => {
		const { r, sends } = registering({
			onSend: () => {
				throw Object.assign(new Error(message), { code })
			},
		})
		const session = await r.open()
		const live = { owner: OWNER, account: OWNER, chainId: 31337, epoch: null, aztecAccounts: [] }
		expect(await registerOwner({ session, live: () => live, chainId: 31337 })).toEqual({ ok: false, code: "UNCERTAIN" })
		expect(sends).toEqual([{ method: "eth_sendTransaction", from: OWNER }])
	})

	test("reads the step no earlier than the highest block a call the owner sent from this page mined at, across its sessions", async () => {
		const [OURS, LATER, FOREIGN, ELSEWHERE]: Hash[] = ["a1", "a2", "a3", "b1"].map((b) => `0x${b.repeat(32)}` as Hash)
		const sent: Record<Address, Hash[]> = { [OWNER]: [OURS, LATER, FOREIGN], [SENDER]: [ELSEWHERE] }
		const afters: [Address, bigint | undefined][] = []
		const { r } = registering({
			onSend: (from) => sent[from.toLowerCase() as Address]?.shift(),
			step: async (after, owner) => {
				afters.push([owner, after])
				return { status: "send", call: call(owner) }
			},
			receipts: {
				[OURS]: { blockNumber: 7n, from: OWNER },
				[LATER]: { blockNumber: 5n, from: OWNER },
				// A receipt from another sender raises no floor, whatever hash asked for it.
				[FOREIGN]: { blockNumber: 20n, from: SENDER },
				[ELSEWHERE]: { blockNumber: 9n, from: SENDER },
			},
		})
		const port = r.sessions()
		const signIn = (owner: Address) => port.open({ owner, sign: async () => SIGNATURE })
		const first = await signIn(OWNER)
		const other = await signIn(SENDER)
		// A receipt for a hash this owner's session did not send is none, and raises no floor.
		expect(await first.registrationReceipt(OURS)).toBeNull()
		await first.registrationStep()
		await other.registrationReceipt(await other.sendRegistration(call(SENDER), () => {}))
		expect(await first.registrationReceipt(ELSEWHERE)).toBeNull()
		await first.registrationStep()
		const receipts = []
		for (let i = 0; i < 3; i++) receipts.push(await first.registrationReceipt(await first.sendRegistration(call(OWNER), () => {})))
		// One from another sender is none: the run then reads its own hash as unconfirmed.
		expect(receipts.map((r) => r?.blockNumber ?? null)).toEqual([7n, 5n, null])
		await first.registrationStep()
		await first.registrationStep(5n)
		await first.registrationStep(9n)
		await (await signIn(OWNER.toUpperCase().replace("0X", "0x") as Address)).registrationStep()
		await other.registrationStep()
		expect(afters).toEqual([
			[OWNER, undefined],
			[OWNER, undefined],
			[OWNER, 7n],
			[OWNER, 7n],
			[OWNER, 9n],
			[OWNER.toUpperCase().replace("0X", "0x"), 7n],
			[SENDER, 9n],
		])
	})

	test("reads the hash of the transaction that mined, which is another when the wallet replaced the call", async () => {
		const REPLACEMENT: Hash = `0x${"ee".repeat(32)}`
		const { r } = registering({ mined: REPLACEMENT })
		const session = await r.open()
		expect(await session.registrationReceipt(await session.sendRegistration(call(OWNER), () => {}))).toEqual({
			status: "success",
			blockNumber: 7n,
			blockHash: MINED_IN,
			from: OWNER,
			hash: REPLACEMENT,
		})
		const nameless = registering({ mined: undefined })
		const unnamed = await nameless.r.open()
		expect(await unnamed.registrationReceipt(await unnamed.sendRegistration(call(OWNER), () => {}))).toBeNull()
	})

	test("never asks the wallet from a session closed while viem read the chain, even with the same owner signed in again", async () => {
		let release = () => {}
		const chainRead = new Promise<void>((r) => {
			release = r
		})
		const { r, sends } = registering({ chainRead })
		const s = await r.open()
		const handoff = vi.fn()
		const sent = s.sendRegistration(call(OWNER), handoff).catch((e: unknown) => e)
		await Promise.resolve()
		s.close()
		await r.open()
		release()
		expect(await sent).toMatchObject({ code: "SESSION_CLOSED" })
		expect(handoff).not.toHaveBeenCalled()
		expect(sends).toEqual([])
	})
})
