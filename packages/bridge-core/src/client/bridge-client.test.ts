import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { getContractClassFromArtifact } from "@aztec-labs/stdlib/contract"
import { GasFees } from "@aztec-labs/stdlib/gas"
import { deriveStorageSlotInMap } from "@aztec-labs/stdlib/hash"
import type { LabelPath } from "@pp/bridge-spec"
import { BOUNDED_HTTP_KEY } from "@pp/l1-http"
import { type Address, type Hex, type PublicClient, toHex } from "viem"
import { describe, expect, expectTypeOf, it, vi } from "vitest"
import {
	ASSET,
	aztecWallet,
	bridgeSpend,
	FakeChain,
	fakePool,
	HUB,
	IMPLEMENTATION,
	manifest,
	memoryStore,
	OWNER,
	openSession,
	PORTAL,
	randomRecipient,
	VAULT,
} from "../test/client-fakes"
import { MULTICALL3_RUNTIME } from "../../scripts/sandbox/multicall3"
import { parseStackManifest, type StackManifest, serializeStackManifest } from "../stack-manifest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../artifacts"
import { type BridgeClient, bridgeClientOver, type ClientIo, clientIo, createBridgeClient, l1Reader } from "./bridge-client"
import type { WaitClaimableOptions } from "./claim"
import { BridgeClientError } from "./errors"
import {
	type ClientCosigner,
	type ExitContext,
	type ExitCosignerFactory,
	type PolicyExitCosigner,
	settle,
	ticketExitId,
} from "./exits-chain"
import { MAX_SETTLES, MULTICALL3 } from "./multicall"
import { policyExitCosigner } from "./policy-signer"
import type { prepareBridgeSpend } from "./prepare"
import { MAX_BATCH } from "./select"
import type { BridgeSession } from "./session"
import type { SubmitOptions } from "./submit"
import { type ClientTiming, L1_READ_TIMEOUT_MS, LOCAL_TIMING, PUBLIC_CHAIN_TIMING } from "./timing"
import type { BridgeReceipt, ExitTicket } from "./types"

// A settle that reports the context the client built for it: its chain path is exits-chain's test.
vi.mock("./exits-chain", async (actual) => ({
	...(await actual<typeof import("./exits-chain")>()),
	settle: vi.fn(async (c: ExitContext) => c.timing),
}))

const INBOX: Address = "0x00000000000000000000000000000000000000b3"
const OUTBOX: Address = "0x00000000000000000000000000000000000000b4"
const OTHER: Address = "0x00000000000000000000000000000000000000b5"
const ROLLUP: Address = "0x00000000000000000000000000000000000000b2"
const TEE_REGISTRY: Address = "0x00000000000000000000000000000000000000b7"
const PORTAL_SLOT = await deriveStorageSlotInMap(tokenBridgeHubArtifact.storageLayout.portal_of!.slot, new Fr(7n))

/** The hub's storage binds the asset to token 7 and records `portal` for it; the SponsoredFPC's balance is the other read. */
const storageWith = (portal: bigint) => async (_block: unknown, contract: { toString(): string }, at?: Fr) => {
	if (BigInt(contract.toString()) !== BigInt(HUB)) return new Fr(10n ** 18n)
	return new Fr(at?.equals(PORTAL_SLOT) ? portal : 7n)
}

/** The reads `assertGenerationBindings` makes, answering as a generation bound to `manifest()` would. */
const BINDINGS: Record<string, unknown> = {
	IMPLEMENTATION,
	L2_HUB: HUB,
	owner: OWNER,
	INBOX,
	OUTBOX,
	ROLLUP_VERSION: 1n,
	FACTORY: manifest().bridge?.factory,
	POOL: VAULT,
	ROLLUP,
	TEE_REGISTRY,
	portalOf: PORTAL,
	underlying: ASSET,
}

type Setup = {
	chainId?: number
	l1ChainId?: number
	rollupVersion?: number
	reads?: Record<string, unknown>
	/** The L2 token the manifest names; the hub binds the asset to 7. */
	token?: Hex
	/** The block of the factory's `PortalCreated` for the manifest's portal; the manifest starts its scan at 100. */
	createdAt?: bigint
	/** The head viem's `getBlockNumber` serves at any `cacheTime`: its cache, or another caller's request in flight. */
	viemHead?: bigint
	timing?: ClientTiming
	/** What `eth_getCode` answers at Multicall3's address; an Error makes the read fail, a promise holds it. Unset, the read fails. */
	code?: Hex | Error | Promise<never>
	cosigner?: ClientCosigner
	/** The manifest's fields over `manifest()`'s, parsed as a reader parses them. */
	manifest?: (m: StackManifest) => StackManifest
}

function setup(o: Setup = {}) {
	const chain = new FakeChain()
	const answers = { ...BINDINGS, ...o.reads }
	const readContract = vi.fn(async (q: { functionName: string }) =>
		q.functionName in answers ? answers[q.functionName] : chain.reader.readContract(q as never),
	)
	const m = o.manifest ? parseStackManifest(JSON.parse(serializeStackManifest(o.manifest(manifest())))) : manifest()
	if (o.token) m.bridge!.token = o.token
	const created = { blockNumber: o.createdAt ?? 100n, removed: false }
	const getLogs = vi.fn(async (q: { address: Address; fromBlock: bigint; toBlock: bigint }) =>
		q.address === m.bridge!.factory
			? [created].filter((l) => l.blockNumber >= q.fromBlock && l.blockNumber <= q.toBlock)
			: chain.reader.getLogs(q as never),
	)
	const getBlockNumber = async () => o.viemHead ?? chain.head
	const waitForTransactionReceipt = vi.fn(chain.reader.waitForTransactionReceipt)
	const request = async (q: { method: string }) => {
		if (q.method !== "eth_getCode") return (chain.reader.request as (q: unknown) => Promise<unknown>)(q)
		if (o.code instanceof Promise) return o.code
		if (o.code === undefined || o.code instanceof Error) throw o.code ?? new Error("unexpected eth_getCode")
		return o.code
	}
	const reader = {
		...chain.reader,
		request,
		getChainId: vi.fn(async () => o.chainId ?? 31337),
		readContract,
		// The client expects no enclave registry of its own, only one with code.
		getCode: vi.fn(async (q: { address: Address }) => (q.address === TEE_REGISTRY ? "0x6001" : undefined)),
		getLogs,
		getBlockNumber,
		waitForTransactionReceipt,
	}
	const node = {
		getNodeInfo: vi.fn(async () => ({
			l1ChainId: o.l1ChainId ?? 31337,
			rollupVersion: o.rollupVersion ?? 1,
			l1ContractAddresses: { rollupAddress: ROLLUP, inboxAddress: INBOX, outboxAddress: OUTBOX },
		})),
		getPublicStorageAt: vi.fn(storageWith(BigInt(PORTAL))),
		// This commit's hub at HUB, its token everywhere else (the registry included, which need only exist).
		getContract: vi.fn(async (address: { toString(): string }) => {
			const artifact = BigInt(address.toString()) === BigInt(HUB) ? tokenBridgeHubArtifact : labelledTokenArtifact
			return { address, currentContractClassId: (await getContractClassFromArtifact(artifact)).id }
		}),
		getL1ToL2MessageIndex: vi.fn(async () => undefined),
		getBlockData: vi.fn(async () => undefined),
		getL1ToL2MessageMembershipWitness: vi.fn(async () => undefined),
		findLeavesIndexes: vi.fn(async () => []),
	}
	// The deposit's sponsor checks' own node, apart from `node`, so a check read through the wrong one is seen.
	const sponsorNode = {
		getNodeInfo: vi.fn(async () => ({ txsLimits: { gas: { daGas: 1_000, l2Gas: 1_000 } } })),
		// Free gas: a send's fee limit is zero, so the sponsor's balance always covers it.
		getPredictedMinFees: vi.fn(async () => []),
		getCurrentMinFees: vi.fn(async () => GasFees.empty()),
		getPublicStorageAt: vi.fn(async () => new Fr(10n ** 18n)),
	}
	const { store } = memoryStore()
	const io = { reader, node, sponsorNode, store } as unknown as ClientIo
	const client = bridgeClientOver(m, io, { ...(o.timing ? { timing: o.timing } : {}), ...(o.cosigner ? { cosigner: o.cosigner } : {}) })
	const bindingReads = () => readContract.mock.calls.filter(([q]) => q.functionName in BINDINGS).length
	return { chain, client, reader, node, sponsorNode, readContract, bindingReads }
}

describe("createBridgeClient", () => {
	it("checks the chain and the bindings once, then every method acts on that deployment", async () => {
		const t = setup()
		const pool = fakePool()
		const session = await openSession(pool)
		expect(await t.client.records(session)).toEqual([])
		const reads = t.bindingReads()
		expect(reads).toBeGreaterThan(0)
		expect(await t.client.recover(session, await randomRecipient())).toEqual([])
		expect(t.bindingReads()).toBe(reads)
		expect(t.reader.getChainId).toHaveBeenCalledOnce()
		expect(pool.notes).toHaveBeenCalledTimes(2)
	})

	it.each<[string, Parameters<typeof setup>[0], string]>([
		["an L1 RPC on another chain", { chainId: 1 }, "CHAIN_MISMATCH"],
		["a node following a rollup on another chain", { l1ChainId: 1 }, "CHAIN_MISMATCH"],
		["a node on another rollup version", { rollupVersion: 2 }, "DEPLOYMENT_MISMATCH"],
		["a portal bound to another hub", { reads: { L2_HUB: toHex(9n, { size: 32 }) } }, "DEPLOYMENT_MISMATCH"],
		["a portal bound to another vault", { reads: { POOL: OTHER } }, "DEPLOYMENT_MISMATCH"],
		["a portal bound to another rollup", { reads: { ROLLUP: OTHER } }, "DEPLOYMENT_MISMATCH"],
		["a portal whose enclave registry holds no code", { reads: { TEE_REGISTRY: OTHER } }, "DEPLOYMENT_MISMATCH"],
		["a portal the factory does not hold for the asset", { reads: { portalOf: OTHER } }, "DEPLOYMENT_MISMATCH"],
		["a portal that is not the factory's clone for the asset", { reads: { IMPLEMENTATION: OTHER } }, "DEPLOYMENT_MISMATCH"],
		["a manifest naming another L2 token than the hub binds", { token: toHex(8n, { size: 32 }) }, "DEPLOYMENT_MISMATCH"],
		["a scan start after the portal's creation", { createdAt: 99n }, "DEPLOYMENT_MISMATCH"],
	])("refuses %s before acting", async (_, o, code) => {
		const t = setup(o)
		const pool = fakePool()
		await expect(t.client.records(await openSession(pool))).rejects.toMatchObject({ code })
		expect(pool.notes).not.toHaveBeenCalled()
	})

	it("checks the sponsor against the fee limit it is given, once the deployment checks: SPONSOR_SHORT below it or at zero", async () => {
		const t = setup()
		// The fake sponsor holds 10^18.
		await expect(t.client.checkSponsor(10n ** 18n)).resolves.toBeUndefined()
		await expect(t.client.checkSponsor(10n ** 18n + 1n)).rejects.toMatchObject({ code: "SPONSOR_SHORT" })
		t.node.getPublicStorageAt.mockImplementation(async () => new Fr(0n))
		await expect(t.client.checkSponsor(0n)).rejects.toMatchObject({ code: "SPONSOR_SHORT" })
		const other = setup({ rollupVersion: 2 })
		await expect(other.client.checkSponsor(0n)).rejects.toMatchObject({ code: "DEPLOYMENT_MISMATCH" })
	})

	it("reports a binding read that fails as RPC_FAILED, and a hub with no binding for the asset as DEPLOYMENT_MISMATCH", async () => {
		const failing = setup()
		failing.readContract.mockImplementation(async (q: { functionName: string }) => {
			if (q.functionName === "L2_HUB") throw new Error("socket hang up")
			return BINDINGS[q.functionName]
		})
		await expect(failing.client.records(await openSession())).rejects.toMatchObject({ code: "RPC_FAILED" })
		const unbound = setup()
		unbound.node.getPublicStorageAt.mockImplementation(async (_block: unknown, contract: { toString(): string }) =>
			BigInt(contract.toString()) === BigInt(HUB) ? Fr.ZERO : new Fr(10n ** 18n),
		)
		await expect(unbound.client.records(await openSession())).rejects.toMatchObject({ code: "DEPLOYMENT_MISMATCH" })
	})

	it.each([
		["another portal", BigInt(OTHER)],
		["no portal", 0n],
	])("refuses a hub that records %s for the manifest's token", async (_, portal) => {
		const t = setup()
		t.node.getPublicStorageAt.mockImplementation(storageWith(portal))
		const pool = fakePool()
		await expect(t.client.records(await openSession(pool))).rejects.toMatchObject({ code: "DEPLOYMENT_MISMATCH" })
		expect(pool.notes).not.toHaveBeenCalled()
		expect(t.node.getPublicStorageAt.mock.calls.some(([, , at]) => at?.equals(PORTAL_SLOT))).toBe(true)
	})

	it("stops the scan for the portal's creation at the first window holding it", async () => {
		const t = setup()
		t.chain.head = 25_000n
		expect(await t.client.records(await openSession(fakePool()))).toEqual([])
		const factory = manifest().bridge!.factory
		expect(t.reader.getLogs.mock.calls.filter(([q]) => q.address === factory)).toHaveLength(1)
	})

	it("finds a portal created after the head viem's block-number read would share", async () => {
		const t = setup({ createdAt: 150n, viemHead: 120n })
		expect(await t.client.records(await openSession(fakePool()))).toEqual([])
	})

	it("stops waiting for a claim when aborted while the deployment check stalls", async () => {
		const t = setup()
		t.reader.getChainId.mockImplementationOnce(() => new Promise<number>(() => {}))
		const abort = new AbortController()
		const receipt = { messageKey: toHex(1n, { size: 32 }) } as BridgeReceipt
		const waiting = t.client.waitClaimable(receipt, { signal: abort.signal })
		abort.abort()
		await expect(waiting).rejects.toMatchObject({ code: "RPC_FAILED" })
	})

	it("checks again after a check that failed to read", async () => {
		const t = setup()
		t.reader.getChainId.mockRejectedValueOnce(new Error("socket hang up"))
		const session = await openSession()
		await expect(t.client.records(session)).rejects.toMatchObject({ code: "RPC_FAILED" })
		expect(await t.client.records(session)).toEqual([])
	})

	it("takes the spend before its first await, as submit alone does", async () => {
		const t = setup()
		const session = await openSession()
		const recipient = await randomRecipient()
		const wallet = {
			...aztecWallet([recipient]),
			getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337), version: new Fr(1) })),
			simulateTx: vi.fn(async () => ({})),
		}
		await t.client.preflight({ recipient, wallet: wallet as never })
		const spend = await bridgeSpend(recipient)
		const sent = t.client.submit(spend, t.chain.wallet(), session)
		const mutable = spend as unknown as { secretHash: Hex; proof: { pubSignals: bigint[][] } }
		mutable.secretHash = toHex(1n, { size: 32 })
		mutable.proof.pubSignals[5] = [1n]
		expect(await sent).toMatchObject({ amount: 70n })
		expect(t.chain.writeContract.mock.calls[0]?.[0].args[2]).not.toBe(mutable.secretHash)
	})

	it("reads the sponsor through its own node: SPONSOR_SHORT at a preflight, and at the Ethereum send once it fell below the floor", async () => {
		const t = setup()
		const session = await openSession()
		const recipient = await randomRecipient()
		const wallet = {
			...aztecWallet([recipient]),
			getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337), version: new Fr(1) })),
			simulateTx: vi.fn(async () => ({})),
		}
		t.sponsorNode.getPublicStorageAt.mockResolvedValueOnce(new Fr(0n))
		await expect(t.client.preflight({ recipient, wallet: wallet as never })).rejects.toMatchObject({ code: "SPONSOR_SHORT" })
		await t.client.preflight({ recipient, wallet: wallet as never })
		t.sponsorNode.getCurrentMinFees.mockResolvedValue(new GasFees(10n ** 18n, 10n ** 18n))
		await expect(t.client.submit(await bridgeSpend(recipient), t.chain.wallet(), session)).rejects.toMatchObject({
			code: "SPONSOR_SHORT",
		})
		expect(t.chain.writeContract).not.toHaveBeenCalled()
	})

	it("batches up to MAX_BATCH where Multicall3's pinned code is", async () => {
		const t = setup({ code: MULTICALL3_RUNTIME })
		expect(await t.client.batchLimits()).toEqual({ maxBatch: MAX_BATCH })
	})

	it("never holds an operation but a batch's on Multicall3's code read", async () => {
		const t = setup({ code: new Promise<never>(() => {}) })
		const hung = new Promise((resolve) => setTimeout(() => resolve("hung"), 300))
		expect(await Promise.race([t.client.records(await openSession()), hung])).toEqual([])
		expect(await Promise.race([t.client.settleLimit(), hung])).toBe("hung")
	})

	it("keeps no reading of Multicall3's code from an endpoint whose deployment check failed", async () => {
		const o: Setup = { chainId: 1, code: "0x" }
		const t = setup(o)
		await expect(t.client.batchLimits()).rejects.toMatchObject({ code: "CHAIN_MISMATCH" })
		o.chainId = 31337
		o.code = MULTICALL3_RUNTIME
		expect((await t.client.batchLimits()).maxBatch).toBe(MAX_BATCH)
	})

	it("offers batches again once Multicall3's code reads, after a read of it failed", async () => {
		const o: Setup = { code: new Error("socket hang up") }
		const t = setup(o)
		expect((await t.client.batchLimits()).maxBatch).toBe(1)
		expect(await t.client.settleLimit()).toBe(0)
		o.code = MULTICALL3_RUNTIME
		expect((await t.client.batchLimits()).maxBatch).toBe(MAX_BATCH)
		expect(await t.client.settleLimit()).toBe(MAX_SETTLES)
	})

	it("reads Multicall3's pinned code for a batch of spends and of tickets, which then pass the batch check", async () => {
		const t = setup({ code: MULTICALL3_RUNTIME })
		const session = await openSession()
		const recipient = await randomRecipient()
		const wallet = {
			...aztecWallet([recipient]),
			getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337), version: new Fr(1) })),
			simulateTx: vi.fn(async () => ({})),
		}
		await t.client.preflight({ recipient, wallet: wallet as never })
		const pair = [await bridgeSpend(recipient), await bridgeSpend(recipient, { note: 1 })]
		// Past the batch check, the batch is simulated as one call to Multicall3.
		await t.client.submitBatch(pair, t.chain.wallet(), session).catch(() => {})
		expect(t.chain.simulate).toHaveBeenCalledWith(expect.objectContaining({ address: MULTICALL3, functionName: "aggregate3" }))
		const ticket = (messageIndexInTx: number): ExitTicket => ({
			kind: "public",
			token: HUB,
			payee: "0x000000000000000000000000000000000000bEEF",
			amount: 1n,
			l2TxHash: toHex(1n, { size: 32 }),
			messageIndexInTx,
		})
		// A wallet client with no account fails right after the batch check.
		await expect(t.client.settleBatch([ticket(0), ticket(1)], {} as never)).rejects.toMatchObject({
			code: "RPC_FAILED",
			source: "AccountNotFoundError",
		})
	})

	it.each<[string, Hex | Error]>([
		["no code", "0x"],
		["other code", "0x6001"],
		["a failed read", new Error("socket hang up")],
	])("with %s at Multicall3's address, sends one spend at a time and still submits", async (_, code) => {
		const t = setup({ code })
		expect((await t.client.batchLimits()).maxBatch).toBe(1)
		const session = await openSession()
		const recipient = await randomRecipient()
		const wallet = {
			...aztecWallet([recipient]),
			getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337), version: new Fr(1) })),
			simulateTx: vi.fn(async () => ({})),
		}
		await t.client.preflight({ recipient, wallet: wallet as never })
		const pair = [await bridgeSpend(recipient), await bridgeSpend(recipient, { note: 1 })]
		await expect(t.client.submitBatch(pair, t.chain.wallet(), session)).rejects.toMatchObject({ code: "STAGE_UNSUPPORTED" })
		expect(await t.client.submit(await bridgeSpend(recipient), t.chain.wallet(), session)).toMatchObject({ amount: 70n })
	})

	it.each([
		["no timing", undefined, LOCAL_TIMING],
		["a public chain's timing", PUBLIC_CHAIN_TIMING, PUBLIC_CHAIN_TIMING],
	])("with %s, bounds the submit and settle receipt waits and polls as that timing says", async (_, given, want) => {
		const t = setup({ timing: given })
		const session = await openSession()
		const recipient = await randomRecipient()
		const wallet = {
			...aztecWallet([recipient]),
			getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337), version: new Fr(1) })),
			simulateTx: vi.fn(async () => ({})),
		}
		await t.client.preflight({ recipient, wallet: wallet as never })
		await t.client.submit(await bridgeSpend(recipient), t.chain.wallet(), session)
		expect(t.reader.waitForTransactionReceipt).toHaveBeenCalledWith(expect.objectContaining({ timeout: want.receiptTimeoutMs }))
		expect(await t.client.settle({} as ExitTicket, t.chain.wallet())).toEqual(want)
		const { reader } = clientIo(manifest(), memoryStore().store, given)
		expect((reader as unknown as PublicClient).pollingInterval).toBe(want.pollingIntervalMs)
	})

	it("reads L1 over the bounded transport, each attempt within 10 s, body included, with viem's three retries", () => {
		expect(L1_READ_TIMEOUT_MS).toBe(10_000)
		expect(l1Reader("http://127.0.0.1:9", LOCAL_TIMING).transport).toMatchObject({
			key: BOUNDED_HTTP_KEY,
			timeout: L1_READ_TIMEOUT_MS,
			retryCount: 3,
		})
	})

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("refuses a timing value of %s when it is built", (v) => {
		const journal = memoryStore().store
		for (const timing of [
			{ receiptTimeoutMs: v, pollingIntervalMs: 1_000 },
			{ receiptTimeoutMs: 1_000, pollingIntervalMs: v },
		])
			expect(() => createBridgeClient({ manifest: manifest(), journal, timing })).toThrow(RangeError)
	})

	it("refuses a manifest without a bridge when it is built", () => {
		const { bridge: _, ...noBridge } = manifest()
		expect(() => createBridgeClient({ manifest: noBridge, journal: memoryStore().store })).toThrow(
			expect.objectContaining({ code: "DEPLOYMENT_MISMATCH" }),
		)
	})

	it("offers no fee or payment option: every L2 transaction pays through the SponsoredFPC", () => {
		expectTypeOf<keyof Parameters<typeof createBridgeClient>[0]>().toEqualTypeOf<"manifest" | "journal" | "timing" | "cosigner">()
		expectTypeOf<keyof ClientTiming>().toEqualTypeOf<"receiptTimeoutMs" | "pollingIntervalMs">()
		expectTypeOf<keyof Parameters<typeof prepareBridgeSpend>[1]>().toEqualTypeOf<"note" | "amount" | "portal" | "recipient">()
		expectTypeOf<keyof Parameters<BridgeClient["preflight"]>[0]>().toEqualTypeOf<"recipient" | "wallet">()
		expectTypeOf<keyof SubmitOptions>().toEqualTypeOf<"onReprove" | "acceptUncertain">()
		expectTypeOf<keyof NonNullable<Parameters<BridgeClient["submitBatch"]>[3]>>().toEqualTypeOf<"onReprove">()
		expectTypeOf<Parameters<BridgeClient["claimCall"]>>().toEqualTypeOf<[BridgeSession, BridgeReceipt]>()
		expectTypeOf<keyof WaitClaimableOptions>().toEqualTypeOf<"forceBlock" | "signal">()
		expectTypeOf<Parameters<BridgeClient["claimPayload"]>>().toEqualTypeOf<[BridgeSession, BridgeReceipt]>()
		expectTypeOf<Parameters<BridgeClient["recover"]>>().toEqualTypeOf<[BridgeSession, AztecAddress]>()
		expectTypeOf<Parameters<BridgeClient["records"]>>().toEqualTypeOf<[BridgeSession]>()
		expectTypeOf<keyof Parameters<BridgeClient["ragequitPayload"]>[0]>().toEqualTypeOf<"payee" | "amount" | "label">()
		expectTypeOf<keyof Parameters<BridgeClient["exitPublicPayload"]>[0]>().toEqualTypeOf<"payee" | "amount">()
		expectTypeOf<keyof Parameters<BridgeClient["exitPrivatePayload"]>[0]>().toEqualTypeOf<"payee" | "amount" | "label" | "path">()
		expectTypeOf<keyof Parameters<BridgeClient["exitTickets"]>[0]>().toEqualTypeOf<"payee" | "fromBlock">()
	})

	// An app may pass the form model its user keeps editing, its fields getters over that input: the
	// payload must still be the one the user confirmed, though the build waits for the deployment check.
	class FormModel {
		input: { payee: Address; amount: bigint; label: bigint }
		constructor(input: FormModel["input"]) {
			this.input = input
		}
		get payee() {
			return this.input.payee
		}
		get amount() {
			return this.input.amount
		}
		get label() {
			return this.input.label
		}
	}
	it.each([
		["ragequitPayload", "ragequit", (c: BridgeClient, a: FormModel) => c.ragequitPayload(a)],
		["exitPublicPayload", "exit_public", (c: BridgeClient, a: FormModel) => c.exitPublicPayload(a)],
	] as const)(
		"%s builds the hub's %s from a getter-backed form as called, not as the caller edits it before it resolves",
		async (_, name, build) => {
			const form = new FormModel({ payee: "0x000000000000000000000000000000000000bEEF", amount: 1n, label: 3n })
			const built = build(setup().client, form)
			form.input = { payee: "0x000000000000000000000000000000000000dEaD", amount: 2n, label: 4n }
			const call = (await built).calls.find((c) => c.name === name)
			expect(call?.to.toString()).toBe(HUB)
			const asCalled = name === "ragequit" ? [0xbeefn, 1n, 3n] : [0xbeefn, 1n]
			expect(call?.args.slice(1).map((x) => x.toBigInt())).toEqual(asCalled)
		},
	)

	it.each([
		["ragequitPayload", (c: BridgeClient, a: FormModel) => c.ragequitPayload(a)],
		["exitPublicPayload", (c: BridgeClient, a: FormModel) => c.exitPublicPayload(a)],
	] as const)("%s rejects, never throws, when reading the request throws", async (_, build) => {
		const form = new FormModel({ payee: "0x000000000000000000000000000000000000bEEF", amount: 1n, label: 3n })
		Object.defineProperty(form, "payee", {
			get: () => {
				throw new Error("form torn down")
			},
		})
		let built: Promise<unknown> | undefined
		expect(() => {
			built = build(setup().client, form)
		}).not.toThrow()
		await expect(built).rejects.toBeInstanceOf(BridgeClientError)
	})

	it("exitPrivatePayload builds from the path as called, not as the caller edits its siblings before it resolves", async () => {
		const path: LabelPath & { siblings: bigint[] } = { index: 1, depth: 1, siblings: [5n, ...Array<bigint>(18).fill(0n)] }
		const form = new FormModel({ payee: "0x000000000000000000000000000000000000bEEF", amount: 1n, label: 3n })
		const built = setup().client.exitPrivatePayload(Object.assign(form, { path }))
		path.siblings[0] = 6n
		path.index = 0
		const call = (await built).calls.find((c) => c.name === "exit_private")
		expect(call?.args.slice(1, 7).map((x) => x.toBigInt())).toEqual([0xbeefn, 1n, 3n, 1n, 1n, 5n])
	})

	it("settleBatch checks and sends the tickets as called, not as the caller edits its list before it resolves", async () => {
		const ticket = (payee: Address, messageIndexInTx: number): ExitTicket => ({
			kind: "public",
			token: HUB,
			payee,
			amount: 1n,
			l2TxHash: toHex(1n, { size: 32 }),
			messageIndexInTx,
		})
		const given = [ticket("0x000000000000000000000000000000000000bEEF", 0), ticket("0x000000000000000000000000000000000000bEEF", 1)]
		const run = setup().client.settleBatch(given, {} as never)
		given[1] = ticket("0x000000000000000000000000000000000000dEaD", 1)
		await expect(run).rejects.toMatchObject({ code: "STAGE_UNSUPPORTED" })
	})

	describe("with a co-signer factory", () => {
		const TICKET: ExitTicket = {
			kind: "public",
			token: HUB,
			payee: "0x000000000000000000000000000000000000bEEF",
			amount: 1n,
			l2TxHash: toHex(1n, { size: 32 }),
			messageIndexInTx: 0,
		}
		const settled = vi.mocked(settle)

		it("calls it once, only after the deployment check passes, over the client's reader and node and a frozen copy of the checked deployment", async () => {
			const factory = vi.fn<ExitCosignerFactory>(() => ({ cosignTicket: vi.fn() }))
			const o: Setup = { chainId: 1, cosigner: factory }
			const t = setup(o)
			await expect(t.client.settle(TICKET, {} as never)).rejects.toMatchObject({ code: "CHAIN_MISMATCH" })
			expect(factory).not.toHaveBeenCalled()
			o.chainId = 31337
			await Promise.all([t.client.settle(TICKET, {} as never), t.client.settle(TICKET, {} as never)])
			await t.client.settle(TICKET, {} as never)
			expect(factory).toHaveBeenCalledOnce()
			const [ctx] = factory.mock.calls[0]!
			expect(ctx.reader).toBe(t.reader)
			expect(ctx.node).toBe(t.node)
			const checked = settled.mock.lastCall![0].deployment
			expect(ctx.deployment).toEqual(checked)
			expect(ctx.deployment.outbox).toBe(OUTBOX)
			expect(() => Object.assign(ctx.deployment, { portal: OTHER })).toThrow(TypeError)
			expect([ctx.deployment.portal, checked.portal]).toEqual([PORTAL, PORTAL])
		})

		it("keeps a settle on the policy path when the factory's result changes after it was made", async () => {
			const pin = { number: 9n, hash: toHex(9n, { size: 32 }) }
			const first = vi.fn(async () => ({ exitId: ticketExitId(TICKET) }) as never)
			const made: Record<string, unknown> = { cosignTicket: first }
			const t = setup({ cosigner: () => made as never })
			const seen: ExitContext["cosigner"][] = []
			settled.mockImplementation(async (c: ExitContext) => {
				seen.push(c.cosigner)
				return c.timing as never
			})
			try {
				await t.client.settle(TICKET, {} as never)
				Reflect.deleteProperty(made, "cosignTicket")
				made.signExit = vi.fn()
				await t.client.settle(TICKET, {} as never)
			} finally {
				settled.mockImplementation(async (c: ExitContext) => c.timing as never)
			}
			const kept = seen[1] as PolicyExitCosigner
			expect(Object.keys(kept)).toEqual(["cosignTicket"])
			await kept.cosignTicket(TICKET, pin)
			expect(first.mock.contexts).toHaveLength(1)
			expect(first.mock.contexts[0]).toBe(made)
		})

		it.each([
			["no object", null],
			["no cosignTicket", {}],
			["a cosignTicket that is not a function", { cosignTicket: "0x01" }],
		])("refuses a result with %s at each status read and settle, and sends no ticket", async (_, made) => {
			const factory = vi.fn(() => made as never)
			const t = setup({ cosigner: factory })
			const calls = settled.mock.calls.length
			const refused = { code: "COSIGNER_MISSING", source: "CosignerInvalid" }
			await expect(t.client.settle(TICKET, {} as never)).rejects.toMatchObject(refused)
			await expect(t.client.exitStatus(TICKET)).rejects.toMatchObject(refused)
			expect(settled.mock.calls.length).toBe(calls)
			expect(factory).toHaveBeenCalledOnce()
		})

		it("hands each settle its result, which asks for the request built over the checked context and refuses an answer for another exit", async () => {
			const pin = { number: 9n, hash: toHex(9n, { size: 32 }) }
			const signature = `0x${"cd".repeat(65)}`
			let exitId = ticketExitId(TICKET)
			const request = vi.fn(async (..._: unknown[]) => ({ checkpointNumber: 5n }) as never)
			const factory = vi.fn<ExitCosignerFactory>((ctx) =>
				policyExitCosigner(
					async () => JSON.stringify({ ok: true, result: { checkpointNumber: "5", exitId, signature } }),
					(ticket, at) => request(ctx, ticket, at),
				),
			)
			const t = setup({ cosigner: factory })
			settled.mockImplementation(async (c, ticket) => {
				if (!c.cosigner || !("cosignTicket" in c.cosigner)) throw new Error("no policy co-signer")
				return (await c.cosigner.cosignTicket(ticket, pin)).exitId
			})
			try {
				expect(await t.client.settle(TICKET, {} as never)).toBe(exitId)
				exitId = ticketExitId({ ...TICKET, messageIndexInTx: 1 })
				await expect(t.client.settle(TICKET, {} as never)).rejects.toMatchObject({
					code: "RPC_FAILED",
					source: "RESPONSE_MISMATCH",
				})
			} finally {
				settled.mockImplementation(async (c: ExitContext) => c.timing as never)
			}
			const [ctx] = factory.mock.calls[0]!
			expect(request.mock.calls).toEqual([
				[ctx, TICKET, pin],
				[ctx, TICKET, pin],
			])
		})
	})

	it("refuses to wait for a claim when the deployment check fails", async () => {
		const t = setup({ chainId: 1 })
		const receipt = { messageKey: toHex(1n, { size: 32 }) } as BridgeReceipt
		await expect(t.client.waitClaimable(receipt, { signal: AbortSignal.timeout(5_000) })).rejects.toMatchObject({
			code: "CHAIN_MISMATCH",
		})
		expect(t.node.getL1ToL2MessageIndex).not.toHaveBeenCalled()
	})

	const pin = {
		teeRegistry: "0x00000000000000000000000000000000000000e4",
		pcr0Hash: toHex(5n, { size: 32 }),
		teeL2Recipient: toHex(6n, { size: 32 }),
	} as const
	it.each<[string, number, Partial<NonNullable<StackManifest["bridge"]>>]>([
		["names a signer", 31337, { ...pin, signer: { url: "http://127.0.0.1:19004" } }],
		["pins an enclave off chain 31337", 11155111, pin],
		["leaves the pin out off chain 31337", 11155111, {}],
	])("builds no public exit where the manifest %s, reading nothing, and still builds a private one", async (_, chainId, bridge) => {
		const payee: Address = "0x000000000000000000000000000000000000bEEF"
		const t = setup({ chainId, l1ChainId: chainId, manifest: (m) => ({ ...m, chainId, bridge: { ...m.bridge!, ...bridge } }) })
		await expect(t.client.exitPublicPayload({ payee, amount: 1n })).rejects.toMatchObject({ code: "EXIT_WITHOUT_S1" })
		expect([t.reader.getChainId, t.node.getNodeInfo].map((f) => f.mock.calls.length)).toEqual([0, 0])
		// Its caller adds the S1 a private exit carries there.
		const path = { index: 1, depth: 1, siblings: [5n, ...Array<bigint>(18).fill(0n)] }
		const built = await t.client.exitPrivatePayload({ payee, amount: 1n, label: 3n, path })
		expect(built.calls.map((c) => c.name)).toContain("exit_private")
	})

	it("refuses a public exit when the deployment check fails", async () => {
		const payee: Address = "0x000000000000000000000000000000000000bEEF"
		await expect(setup({ chainId: 1 }).client.exitPublicPayload({ payee, amount: 1n })).rejects.toMatchObject({
			code: "CHAIN_MISMATCH",
		})
	})
})
