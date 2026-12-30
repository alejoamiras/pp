import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import { siloedRequestCompletion } from "@pp/bridge-spec/birth"
import { noteCommitment } from "@pp/bridge-spec/note-commitment"
import { BIRTH_INTAKE_SLOT } from "@pp/label-paths"
import { afterEach, describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { stageManifest } from "../capabilities"
import { BridgeFailure } from "../errors"
import { BN254_P } from "../parse"
import type { Stage } from "../ports"
import type { AztecAddress } from "../stack-types"
import type { HeldWallet } from "../wallet/connector"
import { parseGrant } from "../wallet/grant"
import type { AztecDeps } from "./aztec"
import { HISTORY_BUDGET_MS, MAX_PAID_PAGES, STATUS_WINDOW } from "./request-status"
import { stackRequests } from "./requests"
import { LEAN_TOKEN_MESSAGES as M, sdkFailure } from "../../test-utils/wallet-errors"
import { handled } from "../../test-utils/handled"
import { hubStorage } from "../../test-utils/hub-tee"

/** The token's `RequestPaid` logs in chain order (each paying 1 unless it says), and the most a page holds (the node's cap). */
type PaidLog = { commitment: bigint; block: number; tx?: number; log?: number; amount?: unknown }[]
const chain = vi.hoisted(() => ({ log: [] as PaidLog, cap: 20 }))
const birth = vi.hoisted(() => ({ fail: false }))

vi.mock("@aztec-labs/aztec.js/events", async (actual) => ({
	...(await actual<object>()),
	// The real one computes the event's tag and decodes each log; this one hands the node's page back.
	getPublicEvents: vi.fn(
		async (
			node: { getPublicLogsByTags(q: unknown): Promise<{ commitment: bigint; amount: unknown; blockNumber: number }[][]> },
			_meta: unknown,
			filter: { contractAddress: unknown; fromBlock?: number },
		) => {
			const [logs = []] = await node.getPublicLogsByTags({
				contractAddress: filter.contractAddress,
				tags: ["RequestPaid"],
				fromBlock: filter.fromBlock,
			})
			return {
				events: logs.map((l) => ({
					event: { commitment: l.commitment, amount: l.amount },
					metadata: { l2BlockNumber: l.blockNumber },
				})),
			}
		},
	),
}))
vi.mock("@pp/bridge-spec/birth", async (actual) => {
	const real = await actual<typeof import("@pp/bridge-spec/birth")>()
	return {
		...real,
		siloedRequestCompletion: async (a: Parameters<typeof real.siloedRequestCompletion>[0]) => {
			if (birth.fail) throw new Error("Barretenberg did not start")
			return real.siloedRequestCompletion(a)
		},
	}
})

// The rig's listings stand for openings that recompute for their owner without hashing: under the
// label they carry, the commitment is their randomness XOR their owner, so they open for that owner
// alone. Every other opening takes the real hash.
const LISTED = vi.hoisted(() => ({ label: 7n }))
vi.mock("@pp/bridge-spec/note-commitment", async (actual) => {
	const real = await actual<typeof import("@pp/bridge-spec/note-commitment")>()
	return {
		...real,
		noteCommitment: async (a: Parameters<typeof real.noteCommitment>[0]) =>
			a.label === LISTED.label ? a.randomness ^ a.owner : real.noteCommitment(a),
	}
})

afterEach(() => {
	chain.log = []
	chain.cap = 20
	birth.fail = false
})

/** `count` payments of other requests, one per block from block `from`. */
const othersPaid = (count: number, from = 1): PaidLog =>
	Array.from({ length: count }, (_, i) => ({ commitment: 0x1000n + BigInt(from + i), block: from + i }))

type Cursor = { blockNumber: number; txIndexWithinBlock: number; logIndexWithinTx: number }
const after = (l: Cursor, c: Cursor) => {
	if (l.blockNumber !== c.blockNumber) return l.blockNumber > c.blockNumber
	if (l.txIndexWithinBlock !== c.txIndexWithinBlock) return l.txIndexWithinBlock > c.txIndexWithinBlock
	return l.logIndexWithinTx > c.logIndexWithinTx
}

/** The node's answer to a tagged query: logs in `[fromBlock, toBlock)` after `afterLog`, at most `chain.cap`. */
async function servedPage(q: { tags: unknown[]; fromBlock?: number; toBlock?: number }) {
	const afterLog = (q.tags[0] as { afterLog?: Cursor } | undefined)?.afterLog
	const logs = chain.log
		.map((e) => ({
			blockNumber: e.block,
			txIndexWithinBlock: e.tx ?? 0,
			logIndexWithinTx: e.log ?? 0,
			commitment: e.commitment,
			amount: "amount" in e ? e.amount : 1n,
		}))
		.filter((l) => l.blockNumber >= (q.fromBlock ?? 1) && (q.toBlock === undefined || l.blockNumber < q.toBlock))
		.filter((l) => !afterLog || after(l, afterLog))
	return [logs.slice(0, chain.cap)]
}

const at = (n: string) => `0x${n.repeat(32)}` as AztecAddress
const [HUB, TOKEN, FPC, ME, REGISTRY, OTHER] = [at("08"), at("09"), at("0c"), at("1c"), at("0e"), at("2b")]
const T = { hub: HUB, token: TOKEN, sponsoredFpc: FPC }
const HASH = at("ab")
const CODE = { commitment: 0xc0n, key: 0x4e7n, ephX: 0x5e1n }
const hex = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`
const GAP_MS = 6_000

/** A `RequestOpened` event's commitment and opening for a note that pays `owner`, under `CODE`'s ephemeral key. */
const openedFor = async (owner: AztecAddress, label: bigint, randomness: bigint) => ({
	commitment: await noteCommitment({ owner: BigInt(owner), label, randomness }),
	label,
	randomness,
	eph_x: CODE.ephX,
})

function grantAt(stage: Stage, edit: (caps: Record<string, unknown>[]) => Record<string, unknown>[] = (c) => c, accounts = [ME]) {
	const manifest = stageManifest(stage, T)
	const caps = manifest.capabilities.map((c) => (c.type === "accounts" ? { ...c, accounts: accounts.map((item) => ({ item })) } : c))
	return parseGrant(manifest, { granted: edit(caps as Record<string, unknown>[]) })
}

type Tips = { proposed: number; finalized: number }

function rig(o: { grant?: HeldWallet["grant"]; publicBalance?: bigint; tips?: Tips } = {}) {
	const tips = { ...(o.tips ?? { proposed: 40_000, finalized: 39_990 }) }
	const wallet = {
		getAccounts: vi.fn(async () => [{ alias: "me", item: SdkAddress.fromStringUnsafe(ME) }]),
		getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337n), version: new Fr(5n) })),
		registerContract: vi.fn(async () => {}),
		simulateTx: vi.fn(async (_p: ExecutionPayload, _o: unknown): Promise<unknown> => ({ publicOutput: { gasUsed: {} } })),
		sendTx: vi.fn(async (_p: ExecutionPayload) => ({ txHash: { toString: () => HASH } })),
		getPrivateEvents: vi.fn(async (_meta: unknown, _filter: unknown): Promise<unknown> => []),
	}
	const held: HeldWallet = { epoch: 3, wallet: wallet as unknown as Wallet, grant: o.grant ?? grantAt("2e"), kind: "extension" }
	const node = {
		getContract: vi.fn(async (a: { toString(): string }) => ({ address: a })),
		getTxReceipt: vi.fn(async (txHash: unknown) => ({
			txHash,
			status: "proposed",
			isPending: () => false,
			isDropped: () => false,
			isMined: () => true,
			hasExecutionSucceeded: () => true,
		})),
		getNodeInfo: vi.fn(async () => ({ l1ChainId: 31337, rollupVersion: 5 })),
		/** The registry's birth intake: set unless a test pauses it. */
		getPublicStorageAt: vi.fn(async (_block: unknown, _contract: unknown, _slot: Fr) => new Fr(0x1eaen)),
		getChainTips: vi.fn(
			async (): Promise<unknown> => ({
				proposed: { number: tips.proposed, hash: at("cc") },
				finalized: { block: { number: tips.finalized, hash: at("dd") } },
			}),
		),
		getPublicLogsByTags: vi.fn(servedPage),
	}
	const clock = { now: 0, sleeps: [] as number[], failNext: false }
	const deadlines: { due: number; fire: () => void }[] = []
	const timer = {
		now: () => clock.now,
		sleep: (ms: number, signal?: AbortSignal): Promise<boolean> => {
			// A read's deadline, the one sleep with a signal, passes only at `expire`, or at `advance` past its due time.
			if (signal)
				return new Promise((resolve) => {
					signal?.addEventListener("abort", () => resolve(false))
					deadlines.push({ due: clock.now + ms, fire: () => resolve(true) })
				})
			if (clock.failNext) {
				clock.failNext = false
				return Promise.reject(new Error("clock gone"))
			}
			clock.sleeps.push(ms)
			clock.now += ms
			return Promise.resolve(true)
		},
	}
	const expire = () => {
		for (const { fire } of deadlines.splice(0)) fire()
	}
	const advance = (ms: number) => {
		clock.now += ms
		for (const d of deadlines) if (d.due <= clock.now) d.fire()
	}
	let connected = held
	/** The page connects again: the same account and grant through a wallet object it has not registered with. */
	const reconnect = () => {
		connected = { ...held, wallet: { ...wallet } as unknown as Wallet }
	}
	const aztec: AztecDeps = {
		deployment: { hub: HUB, token: TOKEN, chainId: 31337 },
		// The hub's reads answer an unchecked hub, so `node.getPublicStorageAt` sees only the registry's.
		node: { ...node, getPublicStorageAt: hubStorage(HUB, node.getPublicStorageAt) } as never,
		current: () => connected,
		hubTee: NO_HUB_TEE,
	}
	const requests = stackRequests({
		aztec,
		sponsoredFpc: FPC,
		publicBalance: async () => o.publicBalance ?? 100n,
		registry: REGISTRY,
		timer,
		statusGapMs: GAP_MS,
	})
	const handoff = vi.fn()
	/** The wallet's events for `rows`, opened for `owner`: each in its block, in a transaction of its own. */
	const events = (rows: { commitment: bigint; block: unknown }[], owner = ME) =>
		rows.map((r, i) => ({
			event: { commitment: r.commitment, key: 1n, label: LISTED.label, randomness: r.commitment ^ BigInt(owner), eph_x: 1n },
			metadata: { txHash: hex(BigInt(i + 1)), l2BlockNumber: r.block },
		}))
	/** Lists `rows` as `owner`'s wallet answers. The listing reads the tips once. */
	const list = async (rows: { commitment: bigint; block: unknown }[], owner = ME) => {
		wallet.getPrivateEvents.mockResolvedValueOnce(events(rows, owner))
		return requests.requestCodes(owner)
	}
	/** Starts a listing whose wallet answer waits for the returned function. */
	const listLater = (owner = ME) => {
		let answer = (_: unknown) => {}
		const answered = new Promise((resolve) => {
			answer = resolve
		})
		wallet.getPrivateEvents.mockImplementationOnce(() => answered)
		const listing = requests.requestCodes(owner)
		return (rows: { commitment: bigint; block: unknown }[]) => {
			answer(events(rows, owner))
			return listing
		}
	}
	const pageReads = () =>
		node.getPublicLogsByTags.mock.calls.map(([q]) => q as { fromBlock?: number; referenceBlock?: unknown; toBlock?: number })
	return {
		wallet,
		node,
		requests,
		handoff,
		clock,
		tips,
		expire,
		advance,
		events,
		list,
		listLater,
		reconnect,
		pageReads,
		on: () => ({ epoch: 3, handoff }),
	}
}
const calledFns = (p: ExecutionPayload) => p.calls.map((c) => c.name)
const pay = (r: ReturnType<typeof rig>, amount = 5n) => r.requests.payRequest(ME, { code: CODE, amount }, r.on())
const nothingSent = (r: ReturnType<typeof rig>) => expect([r.wallet.sendTx.mock.calls, r.handoff.mock.calls]).toEqual([[], []])

/** The AVM's refusal of a second payment, as measured on the local network, naming `value`. */
const collision = (value: bigint) =>
	`AVM simulation failed: [R_NULLIFIER_INSERTION] UNRECOVERABLE ERROR! Nullifier collision: Attempted to emit duplicate siloed nullifier ${hex(value)}`
const ownCompletion = () => siloedRequestCompletion({ token: SdkAddress.fromStringUnsafe(TOKEN), commitment: CODE.commitment })

describe("payment requests through the wallet", () => {
	test("request codes are read only under the events grant, parsed as untrusted, and matched by their own tx hash", async () => {
		const refused = rig({ grant: grantAt("2e", (caps) => caps.filter((c) => c.type !== "data")) })
		await expect(refused.requests.requestCodes(ME)).rejects.toMatchObject({ code: "NOT_GRANTED" })
		expect(refused.wallet.getPrivateEvents).not.toHaveBeenCalled()

		const r = rig()
		const own = await openedFor(ME, 0x7an, 0x2an)
		r.wallet.getPrivateEvents.mockResolvedValue([
			{
				event: { ...own, commitment: new Fr(own.commitment), key: CODE.key },
				metadata: { txHash: { toString: () => HASH.toUpperCase().replace("0X", "0x") } },
			},
			{ event: { ...own, key: 1n }, metadata: { txHash: at("cd") } },
			{ event: { ...own, commitment: 0xc1n, key: "" }, metadata: { txHash: at("cd") } },
			{ event: { ...own, commitment: 0xc2n, key: 2n }, metadata: {} },
			null,
		])
		await expect(r.requests.requestCodes(ME)).resolves.toEqual([
			{ commitment: own.commitment, key: CODE.key, ephX: CODE.ephX, txHash: HASH },
		])
		expect(r.wallet.getPrivateEvents.mock.calls[0]?.[1]).toMatchObject({ scopes: [SdkAddress.fromStringUnsafe(ME)] })
	})

	test("a request event that does not open for this account is not listed; this account's own request is", async () => {
		const r = rig()
		const [own, elsewhere] = [await openedFor(ME, 0x11n, 0x22n), await openedFor(OTHER, 0x33n, 0x44n)]
		r.wallet.getPrivateEvents.mockResolvedValue([
			{ event: { ...elsewhere, key: 0x55n }, metadata: { txHash: at("cd") } },
			{ event: { ...own, key: 0x66n }, metadata: { txHash: HASH } },
		])
		await expect(r.requests.requestCodes(ME)).resolves.toStrictEqual([
			{ commitment: own.commitment, key: 0x66n, ephX: CODE.ephX, txHash: HASH },
		])
	})

	test("a wallet whose answer aztec.js's schema refuses reads EVENTS_UNREADABLE; any other failure stays its own", async () => {
		const r = rig()
		const zod = z
			.object({ event: z.object({}) })
			.array()
			.safeParse([{ packedEvent: "0x01" }]).error
		r.wallet.getPrivateEvents.mockRejectedValueOnce(zod).mockRejectedValueOnce(new Error("socket closed"))
		await expect(r.requests.requestCodes(ME)).rejects.toMatchObject({ code: "EVENTS_UNREADABLE" })
		await expect(r.requests.requestCodes(ME)).rejects.toThrow("socket closed")
	})

	test("a payment over the balance, of a paid request, or one the dry run cannot meet sends nothing and never hands off", async () => {
		const paid = rig()
		paid.wallet.simulateTx.mockRejectedValue(new Error(JSON.stringify({ message: collision(await ownCompletion()) })))
		await expect(pay(paid)).rejects.toMatchObject({ code: "REQUEST_PAID" })
		expect(paid.node.getPublicLogsByTags).not.toHaveBeenCalled()
		const poor = rig({ publicBalance: 4n })
		await expect(pay(poor)).rejects.toMatchObject({ code: "OVER_PUBLIC_BALANCE" })
		const unknown = rig()
		unknown.wallet.simulateTx.mockRejectedValue(new Error("Assertion failed: reading an unknown nullifier 'validity'"))
		await expect(pay(unknown)).rejects.toMatchObject({ code: "REQUEST_UNKNOWN" })
		const other = rig()
		other.wallet.simulateTx.mockRejectedValue(new Error("node timeout"))
		await expect(pay(other)).rejects.toThrow("node timeout")
		for (const r of [paid, poor, unknown, other]) nothingSent(r)
	})

	// Fails if a refusal stops reading as before in the words a wallet holding the token without source lines
	// uses (an extension wallet that forwards them): each case is one matcher on the captured message.
	test.each([
		["DUPLICATE_NULLIFIER", async (): Promise<string> => M.duplicateNullifier(hex(await ownCompletion())), [], "REQUEST_PAID"],
		["UNKNOWN_REQUEST, unknown nullifier", async (): Promise<string> => M.unknownNullifier, [], "REQUEST_UNKNOWN"],
		[
			"STALE_REQUEST, intake changed while the intake reads another",
			async (): Promise<string> => M.intakeChanged,
			[0x1ean, 0x1ebn],
			"REQUEST_STALE",
		],
		["birth intake unset", async (): Promise<string> => M.birthIntakeUnset, [], "PAYMENT_PAUSED"],
		["intake changed while the intake reads zero", async (): Promise<string> => M.intakeChanged, [0x1ean, 0n], "PAYMENT_PAUSED"],
	] as const)("the dry run's refusal for the token without source lines: %s", async (_, message, intakes, code) => {
		const r = rig()
		r.wallet.simulateTx.mockRejectedValue(sdkFailure(await message()))
		for (const v of intakes) r.node.getPublicStorageAt.mockResolvedValueOnce(new Fr(v))
		await expect(pay(r)).rejects.toMatchObject({ code })
		nothingSent(r)
	})

	test("a zero intake, read first or met in the dry run, a moved intake and an amount pay_request cannot take refuse before the handoff", async () => {
		const paused = rig()
		paused.node.getPublicStorageAt.mockResolvedValue(Fr.ZERO)
		await expect(pay(paused)).rejects.toMatchObject({ code: "PAYMENT_PAUSED" })
		await expect(paused.requests.openRequest(ME, paused.on())).rejects.toMatchObject({ code: "INTAKE_PAUSED" })
		const read = ["latest", SdkAddress.fromStringUnsafe(REGISTRY), new Fr(BIRTH_INTAKE_SLOT)]
		expect(paused.node.getPublicStorageAt.mock.calls).toEqual([read, read])
		// Paused after that read: the token's own refusal in the dry run.
		const racing = rig()
		racing.wallet.simulateTx.mockRejectedValue(new Error("Assertion failed: birth intake unset 'intake'"))
		await expect(pay(racing)).rejects.toMatchObject({ code: "PAYMENT_PAUSED" })
		// Paused after the anchor: the public step's "intake changed" is a pause only while the intake reads zero.
		const changed = new Error("Assertion failed: intake changed")
		const late = rig()
		late.wallet.simulateTx.mockRejectedValue(changed)
		late.node.getPublicStorageAt.mockResolvedValueOnce(new Fr(0x1eaen)).mockResolvedValueOnce(Fr.ZERO)
		await expect(pay(late)).rejects.toMatchObject({ code: "PAYMENT_PAUSED" })
		const moved = rig()
		moved.wallet.simulateTx.mockRejectedValue(changed)
		moved.node.getPublicStorageAt.mockResolvedValueOnce(new Fr(0x1eaen)).mockResolvedValueOnce(new Fr(0x1ebn))
		await expect(pay(moved)).rejects.toMatchObject({ code: "REQUEST_STALE" })
		const unread = rig()
		unread.wallet.simulateTx.mockRejectedValue(changed)
		unread.node.getPublicStorageAt.mockResolvedValueOnce(new Fr(0x1eaen)).mockRejectedValueOnce(new Error("node down"))
		await expect(pay(unread)).rejects.toMatchObject({ code: "REQUEST_STALE" })
		const amounts = rig()
		for (const amount of [0n, -1n, 1n << 128n])
			await expect(pay(amounts, amount)).rejects.toMatchObject({ code: "PAYMENT_AMOUNT_INVALID" })
		for (const code of [
			{ ...CODE, commitment: BN254_P },
			{ ...CODE, key: BN254_P },
			{ ...CODE, ephX: BN254_P },
		])
			await expect(amounts.requests.payRequest(ME, { code, amount: 0n }, amounts.on())).rejects.toThrow(RangeError)
		for (const r of [paused, racing, late, moved, unread, amounts]) nothingSent(r)
	})

	test("a payment the dry run meets is sent as dry-run, sponsored, and the opening goes out the same way", async () => {
		const r = rig()
		await expect(pay(r)).resolves.toEqual({ txHash: HASH, status: "success" })
		const [simulated] = r.wallet.simulateTx.mock.calls[0] ?? []
		const [sent] = r.wallet.sendTx.mock.calls[0] ?? []
		expect(sent).toBe(simulated)
		expect(calledFns(sent as ExecutionPayload)).toEqual(["sponsor_unconditionally", "pay_request"])
		expect((sent as ExecutionPayload).calls[1]?.args.slice(0, 3)).toEqual([CODE.commitment, CODE.key, CODE.ephX].map((v) => new Fr(v)))
		await r.requests.openRequest(ME, r.on())
		expect(calledFns(r.wallet.sendTx.mock.calls[1]?.[0] as ExecutionPayload)).toEqual(["sponsor_unconditionally", "open_request"])
		expect(r.handoff).toHaveBeenCalledTimes(2)
	})
})

describe("paying past a long payment history", () => {
	test("pays an unpaid request after more payments than one read can page through, reading no payment page", async () => {
		chain.log = othersPaid(10_020)
		const r = rig()
		await expect(pay(r)).resolves.toEqual({ txHash: HASH, status: "success" })
		expect([r.node.getPublicLogsByTags.mock.calls, r.node.getChainTips.mock.calls]).toEqual([[], []])
		expect(r.handoff).toHaveBeenCalledOnce()
	})

	test("the request's own collision is paid wherever the wallet wraps it; another value or a failed hash stays the refusal", async () => {
		const own = await ownCompletion()
		const wrapped = rig()
		wrapped.wallet.simulateTx.mockRejectedValue(new Error("simulation failed", { cause: new Error(collision(own)) }))
		await expect(pay(wrapped)).rejects.toMatchObject({ code: "REQUEST_PAID" })
		const other = rig()
		const another = new Error(collision(own + 1n))
		other.wallet.simulateTx.mockRejectedValue(another)
		await expect(pay(other)).rejects.toBe(another)
		birth.fail = true
		const unhashed = rig()
		const refusal = new Error(collision(own))
		unhashed.wallet.simulateTx.mockRejectedValue(refusal)
		await expect(pay(unhashed)).rejects.toBe(refusal)
		for (const r of [wrapped, other, unhashed]) nothingSent(r)
	})

	test("a dry run without the public step's simulation is refused", async () => {
		for (const answer of [{}, { publicOutput: { revertReason: "reverted" } }, undefined]) {
			const r = rig()
			r.wallet.simulateTx.mockResolvedValue(answer)
			await expect(pay(r)).rejects.toThrow("the dry run did not simulate the public step")
			nothingSent(r)
		}
	})

	test("any other failure before the handoff is already-paid when the history shows the payment, else stays itself", async () => {
		chain.log = [...othersPaid(30), { commitment: CODE.commitment, block: 31 }]
		const unknown = rig()
		unknown.wallet.simulateTx.mockRejectedValue(new Error("Assertion failed: reading an unknown nullifier 'validity'"))
		await expect(pay(unknown)).rejects.toMatchObject({ code: "REQUEST_PAID" })
		const paused = rig()
		paused.node.getPublicStorageAt.mockResolvedValue(Fr.ZERO)
		await expect(pay(paused)).rejects.toMatchObject({ code: "REQUEST_PAID" })
		const privateOnly = rig()
		privateOnly.wallet.simulateTx.mockResolvedValue({})
		await expect(pay(privateOnly)).rejects.toMatchObject({ code: "REQUEST_PAID" })

		chain.log = othersPaid(MAX_PAID_PAGES * 20)
		const cut = rig()
		cut.wallet.simulateTx.mockRejectedValue(new Error("Assertion failed: reading an unknown nullifier 'validity'"))
		await expect(pay(cut)).rejects.toMatchObject({ code: "REQUEST_UNKNOWN" })
		expect(cut.node.getPublicLogsByTags).toHaveBeenCalledTimes(MAX_PAID_PAGES)
		for (const r of [unknown, paused, privateOnly, cut]) nothingSent(r)
	})

	test("a failure inside the send but before its handoff is already-paid when the history shows it; the page's own refusal at the handoff and one past it stay themselves", async () => {
		chain.log = [{ commitment: CODE.commitment, block: 31 }]
		const early = rig()
		early.node.getNodeInfo.mockRejectedValueOnce(new Error("node down"))
		await expect(pay(early)).rejects.toMatchObject({ code: "REQUEST_PAID" })
		nothingSent(early)
		// An attempt stopped during the dry run: the page's own handoff refuses, and its error comes back
		// at once, with no history read to hold the send lock for an outcome nobody is shown.
		const stopped = rig()
		const refusal = new BridgeFailure("CONTEXT_CHANGED")
		stopped.handoff.mockImplementationOnce(() => {
			throw refusal
		})
		await expect(pay(stopped)).rejects.toBe(refusal)
		expect([stopped.wallet.sendTx.mock.calls, stopped.node.getPublicLogsByTags.mock.calls]).toEqual([[], []])
		const late = rig()
		const declined = { code: 4001, message: "User rejected" }
		late.wallet.sendTx.mockRejectedValueOnce(declined)
		await expect(pay(late)).rejects.toBe(declined)
		expect([late.handoff.mock.calls.length, late.node.getPublicLogsByTags.mock.calls]).toEqual([1, []])
	})

	test("a history read that stalls past its deadline is abandoned, and the refusal it held surfaces", async () => {
		const r = rig()
		r.wallet.simulateTx.mockRejectedValue(new Error("Assertion failed: reading an unknown nullifier 'validity'"))
		r.node.getChainTips.mockImplementationOnce(() => new Promise<never>(() => {}))
		const refused = handled(pay(r))
		await vi.waitFor(() => expect(r.node.getChainTips).toHaveBeenCalledOnce())
		r.expire()
		await expect(refused).rejects.toMatchObject({ code: "REQUEST_UNKNOWN" })
		nothingSent(r)
	})

	test("a history check whose reads each answer just inside the deadline stops at its time budget, and the refusal surfaces", async () => {
		chain.log = othersPaid(MAX_PAID_PAGES * 20)
		const r = rig()
		r.wallet.simulateTx.mockRejectedValue(new Error("Assertion failed: reading an unknown nullifier 'validity'"))
		const slow = 25_000
		r.node.getPublicLogsByTags.mockImplementation(async (q) => {
			r.clock.now += slow
			return servedPage(q)
		})
		await expect(pay(r)).rejects.toMatchObject({ code: "REQUEST_UNKNOWN" })
		expect(r.node.getPublicLogsByTags).toHaveBeenCalledTimes(Math.ceil(HISTORY_BUDGET_MS / slow))
		nothingSent(r)
	})

	test("a history read started with less than a read deadline of the budget left is cut at the budget's end", async () => {
		chain.log = othersPaid(MAX_PAID_PAGES * 20)
		const r = rig()
		r.wallet.simulateTx.mockRejectedValue(new Error("Assertion failed: reading an unknown nullifier 'validity'"))
		const slow = 25_000
		let reads = 0
		r.node.getPublicLogsByTags.mockImplementation(async (q) => {
			if (++reads > 2) return new Promise<never>(() => {})
			r.clock.now += slow
			return servedPage(q)
		})
		const refused = handled(pay(r))
		await vi.waitFor(() => expect(reads).toBe(3))
		// The third read started with 10 s of the budget left: it is cut then, not a full read deadline later.
		r.advance(HISTORY_BUDGET_MS - 2 * slow)
		await expect(refused).rejects.toMatchObject({ code: "REQUEST_UNKNOWN" })
		nothingSent(r)
	})
})

describe("request status", () => {
	const windowOf = (block: number) => Math.max(1, Math.floor(block / STATUS_WINDOW) * STATUS_WINDOW)

	test("reads the status of a request opened after the 10,000th payment from its opening's window, anchored at the tip", async () => {
		chain.log = othersPaid(10_020)
		const r = rig()
		await r.list([{ commitment: CODE.commitment, block: 10_030 }])
		await expect(r.requests.requestStatus(CODE.commitment)).resolves.toEqual({ status: "waiting" })
		chain.log = [...othersPaid(10_020), { commitment: CODE.commitment, block: 10_031, amount: 5_000_000n }]
		await expect(r.requests.requestStatus(CODE.commitment)).resolves.toEqual({ status: "paid", amount: 5_000_000n, final: true })
		const [first] = r.pageReads()
		expect(first).toMatchObject({ fromBlock: windowOf(10_030), toBlock: 40_001, referenceBlock: { number: 40_000, hash: at("cc") } })
	})

	test("a listed request's payment reads its logged amount only when it is a u128 above zero, and unknown otherwise", async () => {
		const read = async (amount: unknown) => {
			chain.log = [{ commitment: CODE.commitment, block: 9_001, amount }]
			const r = rig()
			await r.list([{ commitment: CODE.commitment, block: 9_000 }])
			return r.requests.requestStatus(CODE.commitment)
		}
		for (const amount of [1n, (1n << 128n) - 1n]) await expect(read(amount)).resolves.toEqual({ status: "paid", amount, final: true })
		for (const amount of [0n, -1n, 1n << 128n, 5]) await expect(read(amount)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	test("reads as many pages per poll whatever the payments made before the opening's window", async () => {
		const opening = 20 * STATUS_WINDOW
		const pagesFor = async (before: number) => {
			chain.log = [...othersPaid(before), ...othersPaid(30, opening)]
			const r = rig()
			await r.list([{ commitment: CODE.commitment, block: opening + 40 }])
			await r.requests.requestStatus(CODE.commitment)
			return r.pageReads().length
		}
		expect([await pagesFor(10_000), await pagesFor(0)]).toEqual([3, 3])
	})

	test("pages shorter than the node's cap that are followed by more do not end the read; only an empty page does", async () => {
		chain.cap = 7
		chain.log = [...othersPaid(30, 2), { commitment: CODE.commitment, block: 40 }]
		const r = rig()
		await r.list([
			{ commitment: CODE.commitment, block: 1 },
			{ commitment: 0xc3n, block: 1 },
		])
		await expect(r.requests.requestStatus(CODE.commitment)).resolves.toMatchObject({ status: "paid" })
		expect(r.pageReads()).toHaveLength(Math.ceil(31 / 7) + 1)
		// The next poll goes on from the last finalized log the first one read: one empty page.
		await expect(r.requests.requestStatus(0xc3n)).resolves.toEqual({ status: "waiting" })
		expect(r.pageReads()).toHaveLength(Math.ceil(31 / 7) + 2)
	})

	test("a page that ends inside a transaction resumes at that transaction's next log", async () => {
		chain.cap = 2
		chain.log = [0x1001n, 0x1002n, CODE.commitment].map((commitment, log) => ({ commitment, block: 5, tx: 0, log }))
		const r = rig()
		await r.list([{ commitment: CODE.commitment, block: 5 }])
		await expect(r.requests.requestStatus(CODE.commitment)).resolves.toMatchObject({ status: "paid" })
	})

	test("an opening that is missing, not a safe integer or past the tip reads unknown and does not move the window", async () => {
		const r = rig()
		const bad = [undefined, 2 ** 53, 40_001].map((block, i) => ({ commitment: 0xd0n + BigInt(i), block }))
		await r.list([...bad, { commitment: CODE.commitment, block: 9_000 }])
		await expect(r.requests.requestStatus(CODE.commitment)).resolves.toEqual({ status: "waiting" })
		for (const { commitment } of bad)
			await expect(r.requests.requestStatus(commitment)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		expect(r.pageReads().every((q) => q.fromBlock === windowOf(9_000))).toBe(true)

		const none = rig()
		await none.list(bad)
		await expect(none.requests.requestStatus(0xd0n)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		// A listing without the finalized tip read before it has no usable opening either.
		const untimed = rig()
		untimed.node.getChainTips.mockRejectedValueOnce(new Error("node down"))
		await untimed.list([{ commitment: CODE.commitment, block: 9_000 }])
		await expect(untimed.requests.requestStatus(CODE.commitment)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		for (const quiet of [none, untimed]) expect(quiet.node.getPublicLogsByTags).not.toHaveBeenCalled()
	})

	test("an older row moves the next poll's window down; an opening above the tip finalized at its listing reads from that tip's window", async () => {
		const r = rig({ tips: { proposed: 40_000, finalized: 30_000 } })
		await r.list([{ commitment: CODE.commitment, block: 35_000 }])
		// Finality passing the opening since its listing does not lift the start: the opening may have moved down.
		r.tips.finalized = 39_990
		await r.requests.requestStatus(CODE.commitment)
		// Nor does a wallet listing the same block again, under that newer tip, while it may still be on the old fork.
		await r.list([{ commitment: CODE.commitment, block: 35_000 }])
		await r.requests.requestStatus(CODE.commitment)
		await r.list([
			{ commitment: CODE.commitment, block: 35_000 },
			{ commitment: 0xc3n, block: 5 },
		])
		await r.requests.requestStatus(CODE.commitment)
		expect(r.pageReads().map((q) => q.fromBlock)).toEqual([windowOf(30_001), windowOf(30_001), 1])
	})

	test("the lowest tip kept for a row's block outlives listings where the row is unusable or absent, and resets when its block changes", async () => {
		const r = rig({ tips: { proposed: 40_000, finalized: 30_000 } })
		await r.list([{ commitment: CODE.commitment, block: 35_000 }])
		r.tips.finalized = 39_990
		r.node.getChainTips.mockRejectedValueOnce(new Error("node down"))
		await r.list([{ commitment: CODE.commitment, block: 35_000 }])
		await r.list([{ commitment: 0xc3n, block: 39_000 }])
		await r.list([{ commitment: CODE.commitment, block: 35_000 }])
		await r.requests.requestStatus(CODE.commitment)
		await r.list([{ commitment: CODE.commitment, block: 36_000 }])
		await r.requests.requestStatus(CODE.commitment)
		expect(r.pageReads().map((q) => q.fromBlock)).toEqual([windowOf(30_001), windowOf(36_000)])
	})

	test("each account polls apart: one account's running poll never answers another's row, nor does another adapter", async () => {
		const grant = grantAt("2e", (c) => c, [ME, OTHER])
		const r = rig({ grant })
		await r.list([{ commitment: CODE.commitment, block: 9_000 }], ME)
		await r.list([{ commitment: 0xc3n, block: 30_000 }], OTHER)
		await Promise.all([r.requests.requestStatus(CODE.commitment), r.requests.requestStatus(0xc3n)])
		expect(
			r
				.pageReads()
				.map((q) => q.fromBlock)
				.sort(),
		).toEqual([windowOf(30_000), windowOf(9_000)].sort())
		await expect(rig({ grant }).requests.requestStatus(CODE.commitment)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	test("a row's block comes only from an entry that opens for the account, never from a refused twin or another account's opening", async () => {
		const r = rig()
		const [own, elsewhere] = [await openedFor(ME, 0x11n, 0x22n), await openedFor(OTHER, 0x33n, 0x44n)]
		r.wallet.getPrivateEvents.mockResolvedValueOnce([
			{ event: { ...own, randomness: 0x23n, key: 0x66n }, metadata: { txHash: HASH, l2BlockNumber: 5 } },
			{ event: { ...own, key: 0x66n }, metadata: { txHash: HASH, l2BlockNumber: 9_000 } },
			{ event: { ...elsewhere, key: 0x55n }, metadata: { txHash: at("cd"), l2BlockNumber: 1 } },
		])
		await expect(r.requests.requestCodes(ME)).resolves.toStrictEqual([
			{ commitment: own.commitment, key: 0x66n, ephX: CODE.ephX, txHash: HASH },
		])
		await expect(r.requests.requestStatus(own.commitment)).resolves.toEqual({ status: "waiting" })
		expect(r.pageReads().every((q) => q.fromBlock === windowOf(9_000))).toBe(true)
	})

	test("a listing answered after one that started later does not take back the later one's rows", async () => {
		const r = rig()
		const older = r.listLater()
		await r.list([
			{ commitment: CODE.commitment, block: 9_000 },
			{ commitment: 0xc3n, block: 9_100 },
		])
		await older([
			{ commitment: CODE.commitment, block: 9_000 },
			{ commitment: 0xc5n, block: 5 },
		])
		await expect(r.requests.requestStatus(0xc3n)).resolves.toEqual({ status: "waiting" })
		// Nor does it add a row of its own, or move the read down to it.
		await expect(r.requests.requestStatus(0xc5n)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		expect(r.pageReads().every((q) => q.fromBlock === windowOf(9_000))).toBe(true)

		// One that started later but failed takes nothing back: the earlier one's rows are the latest read.
		const earlier = r.listLater()
		r.wallet.getPrivateEvents.mockRejectedValueOnce(new Error("socket closed"))
		await expect(r.requests.requestCodes(ME)).rejects.toThrow("socket closed")
		await earlier([{ commitment: 0xc4n, block: 9_200 }])
		await expect(r.requests.requestStatus(0xc4n)).resolves.toEqual({ status: "waiting" })
		await expect(r.requests.requestStatus(0xc3n)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })

		// In the ordinary order, the earlier one finishing first, the later one's rows are recorded after it.
		const first = r.listLater()
		const second = r.listLater()
		await first([{ commitment: 0xc8n, block: 9_500 }])
		await second([{ commitment: 0xc9n, block: 9_600 }])
		await expect(r.requests.requestStatus(0xc9n)).resolves.toEqual({ status: "waiting" })
		await expect(r.requests.requestStatus(0xc8n)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	test("a listing's place is taken per account when it starts, before its first read", async () => {
		const r = rig({ grant: grantAt("2e", (c) => c, [ME, OTHER]) })
		// The first listing waits on its wallet's registration; after a reconnect a second one runs to the end.
		let release = () => {}
		r.wallet.registerContract.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve
				}),
		)
		const stalled = r.requests.requestCodes(ME)
		await vi.waitFor(() => expect(r.wallet.registerContract).toHaveBeenCalledOnce())
		r.reconnect()
		await r.list([
			{ commitment: CODE.commitment, block: 9_000 },
			{ commitment: 0xc3n, block: 9_100 },
		])
		r.wallet.getPrivateEvents.mockResolvedValueOnce(r.events([{ commitment: CODE.commitment, block: 9_000 }]))
		release()
		await stalled
		await expect(r.requests.requestStatus(0xc3n)).resolves.toEqual({ status: "waiting" })
		// Another account's later listing does not stand in the way of this one's.
		const mine = r.listLater(ME)
		await r.list([{ commitment: 0xc6n, block: 9_300 }], OTHER)
		await mine([{ commitment: 0xc7n, block: 9_400 }])
		await expect(r.requests.requestStatus(0xc7n)).resolves.toEqual({ status: "waiting" })
	})

	test("a listing answered after one that started later still lowers the start of an opening both list at one block", async () => {
		const r = rig({ tips: { proposed: 40_000, finalized: 30_000 } })
		const older = r.listLater()
		await vi.waitFor(() => expect(r.wallet.getPrivateEvents).toHaveBeenCalledTimes(1))
		r.tips.finalized = 39_990
		await r.list([{ commitment: CODE.commitment, block: 35_000 }])
		await older([{ commitment: CODE.commitment, block: 35_000 }])
		await r.requests.requestStatus(CODE.commitment)
		// One at another block neither moves the shown row to its block nor lowers it, now or at the next listing.
		r.tips.finalized = 20_000
		const stale = r.listLater()
		await vi.waitFor(() => expect(r.wallet.getPrivateEvents).toHaveBeenCalledTimes(3))
		r.tips.finalized = 39_990
		await r.list([{ commitment: CODE.commitment, block: 35_000 }])
		await stale([{ commitment: CODE.commitment, block: 34_000 }])
		await expect(r.requests.requestStatus(CODE.commitment)).resolves.toEqual({ status: "waiting" })
		await r.list([{ commitment: CODE.commitment, block: 35_000 }])
		await r.requests.requestStatus(CODE.commitment)
		expect(r.pageReads().map((q) => q.fromBlock)).toEqual([windowOf(30_001), windowOf(30_001), windowOf(30_001)])
	})

	test.each(["between the two after it", "after both"])(
		"a late listing's tip stays with its block when the row moves away and back, answered %s",
		async (when) => {
			chain.log = [{ commitment: CODE.commitment, block: 31_001 }]
			const r = rig({ tips: { proposed: 40_000, finalized: 30_000 } })
			const late = r.listLater()
			await vi.waitFor(() => expect(r.wallet.getPrivateEvents).toHaveBeenCalledOnce())
			r.tips.finalized = 30_500
			await r.list([{ commitment: CODE.commitment, block: 31_000 }])
			if (when === "between the two after it") await late([{ commitment: CODE.commitment, block: 35_000 }])
			r.tips.finalized = 39_990
			await r.list([{ commitment: CODE.commitment, block: 35_000 }])
			if (when === "after both") await late([{ commitment: CODE.commitment, block: 35_000 }])
			await expect(r.requests.requestStatus(CODE.commitment)).resolves.toMatchObject({ status: "paid" })
		},
	)

	test("a late listing keeps its tip for an opening the recorded one shows unusable, for the next listing at that block", async () => {
		const r = rig({ tips: { proposed: 40_000, finalized: 30_000 } })
		const late = r.listLater()
		await vi.waitFor(() => expect(r.wallet.getPrivateEvents).toHaveBeenCalledOnce())
		r.tips.finalized = 39_990
		await r.list([{ commitment: CODE.commitment, block: undefined }])
		await late([{ commitment: CODE.commitment, block: 35_000 }])
		// The row stays unusable until a recorded listing shows it at a block.
		await expect(r.requests.requestStatus(CODE.commitment)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		await r.list([{ commitment: CODE.commitment, block: 35_000 }])
		await r.requests.requestStatus(CODE.commitment)
		expect(r.pageReads().map((q) => q.fromBlock)).toEqual([windowOf(30_001)])
	})

	test("unusable, failed or stalled tips or pages read unknown; a payment gone from the chain reads waiting at the next poll", async () => {
		const failing = rig()
		await failing.list([{ commitment: CODE.commitment, block: 9_000 }])
		failing.node.getChainTips.mockRejectedValueOnce(new Error("node down"))
		await expect(failing.requests.requestStatus(CODE.commitment)).rejects.toThrow("node down")
		failing.node.getChainTips.mockResolvedValueOnce({ proposed: { number: 10, hash: at("cc") }, finalized: { block: { number: 11 } } })
		await expect(failing.requests.requestStatus(CODE.commitment)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		// A stalled page read ends the poll at its deadline and holds no later one.
		failing.node.getPublicLogsByTags.mockImplementationOnce(() => new Promise<never>(() => {}))
		const stalled = handled(failing.requests.requestStatus(CODE.commitment))
		await vi.waitFor(() => expect(failing.node.getPublicLogsByTags).toHaveBeenCalledOnce())
		failing.expire()
		await expect(stalled).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		await expect(failing.requests.requestStatus(CODE.commitment)).resolves.toEqual({ status: "waiting" })

		const pages = [
			[{ blockNumber: 40_001, txIndexWithinBlock: 0, logIndexWithinTx: 0, commitment: 1n }],
			[
				{ blockNumber: 9_100, txIndexWithinBlock: 0, logIndexWithinTx: 0, commitment: 1n },
				{ blockNumber: 9_100, txIndexWithinBlock: 0, logIndexWithinTx: 0, commitment: 2n },
			],
			Array.from({ length: 21 }, (_, i) => ({ blockNumber: 9_100 + i, txIndexWithinBlock: 0, logIndexWithinTx: 0, commitment: 1n })),
		]
		const paidLater = { blockNumber: 9_100, txIndexWithinBlock: 0, logIndexWithinTx: 0, commitment: CODE.commitment }
		// The last answer holds two lists for the one tag asked, the payment in the second.
		for (const answer of [...pages.map((page) => [page]), [[], [paidLater]]]) {
			const r = rig()
			await r.list([{ commitment: CODE.commitment, block: 9_000 }])
			r.node.getPublicLogsByTags.mockResolvedValueOnce(answer as never)
			await expect(r.requests.requestStatus(CODE.commitment)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		}

		const r = rig()
		await r.list([{ commitment: CODE.commitment, block: 9_000 }])
		chain.log = [{ commitment: CODE.commitment, block: 39_995 }]
		await expect(r.requests.requestStatus(CODE.commitment)).resolves.toMatchObject({ status: "paid" })
		chain.log = []
		await expect(r.requests.requestStatus(CODE.commitment)).resolves.toEqual({ status: "waiting" })
	})

	test("an account's next poll starts only after the running one ends, and the poll interval after that", async () => {
		const r = rig()
		await r.list([{ commitment: CODE.commitment, block: 9_000 }])
		let release = () => {}
		r.node.getChainTips.mockImplementationOnce(async () => {
			await new Promise<void>((resolve) => (release = resolve))
			return { proposed: { number: 40_000, hash: at("cc") }, finalized: { block: { number: 39_990 } } }
		})
		// Tip reads below count the two listings' as well as the polls'.
		const running = r.requests.requestStatus(CODE.commitment)
		const joined = r.requests.requestStatus(CODE.commitment)
		await vi.waitFor(() => expect(r.node.getChainTips).toHaveBeenCalledTimes(2))
		await r.list([
			{ commitment: CODE.commitment, block: 9_000 },
			{ commitment: 0xc3n, block: 9_500 },
		])
		const listedLater = r.requests.requestStatus(0xc3n)
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(r.node.getChainTips).toHaveBeenCalledTimes(3)
		release()
		await expect(Promise.all([running, joined, listedLater])).resolves.toEqual([
			{ status: "waiting" },
			{ status: "waiting" },
			{ status: "waiting" },
		])
		expect([r.node.getChainTips.mock.calls.length, r.clock.sleeps]).toEqual([4, [GAP_MS]])
		// A wait that fails ends only its own poll.
		r.clock.failNext = true
		await expect(r.requests.requestStatus(CODE.commitment)).rejects.toThrow("clock gone")
		await expect(r.requests.requestStatus(CODE.commitment)).resolves.toEqual({ status: "waiting" })
	})

	test("a poll stopped at the page limit after reading further reads its paid row paid and the rest checking; the next poll goes on", async () => {
		chain.log = [{ commitment: CODE.commitment, block: 1 }, ...othersPaid(MAX_PAID_PAGES * 20, 2)]
		const r = rig()
		await r.list([
			{ commitment: CODE.commitment, block: 1 },
			{ commitment: 0xc3n, block: 1 },
		])
		const poll = () => Promise.all([r.requests.requestStatus(CODE.commitment), r.requests.requestStatus(0xc3n)])
		await expect(poll()).resolves.toEqual([{ status: "paid", amount: 1n, final: true }, { status: "checking" }])
		expect(r.pageReads()).toHaveLength(MAX_PAID_PAGES)
		await expect(poll()).resolves.toEqual([{ status: "paid", amount: 1n, final: true }, { status: "waiting" }])
		expect(r.pageReads()).toHaveLength(MAX_PAID_PAGES + 2)
	})
})
