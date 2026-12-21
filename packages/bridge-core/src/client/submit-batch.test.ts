import { POOL_VAULT_ERRORS_ABI, PoolClientError } from "@pp/pool-client"
import {
	decodeFunctionData,
	encodeErrorResult,
	type Hash,
	type Hex,
	keccak256,
	RawContractError,
	toHex,
	UserRejectedRequestError,
} from "viem"
import { describe, expect, it, vi } from "vitest"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import {
	aztecWallet,
	bridgeSpend,
	context,
	DEPLOYMENT,
	FakeChain,
	fakePool,
	headRequest,
	NETWORK,
	openSession,
	PORTAL,
	randomRecipient,
} from "../test/client-fakes"
import { BridgeClientError } from "./errors"
import { Journal, type KeyValueStore, STORAGE_PREFIX } from "./journal"
import { MULTICALL3 } from "./multicall"
import { Preflights } from "./preflight"
import { MAX_BATCH } from "./select"
import { useSession } from "./session"
import { MAX_REPROOFS, submit } from "./submit"
import { type BatchContext, type BatchOptions, submitBatch } from "./submit-batch"
import type { PreparedBridgeSpend } from "./types"

const CALL_FAILED = encodeErrorResult({
	abi: [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }],
	errorName: "Error",
	args: ["Multicall3: call failed"],
})
const vault = (errorName: (typeof POOL_VAULT_ERRORS_ABI)[number]["name"]) => encodeErrorResult({ abi: POOL_VAULT_ERRORS_ABI, errorName })
/** The hash the fake wallet returns for its n-th send. */
const sendHash = (n: number) => keccak256(toHex(n))
const COPY_A = toHex(0xa, { size: 32 }) as Hash
const COPY_B = toHex(0xb, { size: 32 }) as Hash
/** Another intent's secret hash: a log with a spend's nullifier and this hash is that note consumed elsewhere. */
const OTHER_INTENT = toHex(0x5ec, { size: 32 })

type Request = { functionName: string; args: readonly unknown[] }
type PortalArgs = readonly [{ pubSignals: readonly (readonly bigint[])[] }, unknown, Hex]

/** The portal calls a request carries: one direct `bridgeFromPool`, or each call of an `aggregate3`. */
function portalCalls(r: Request) {
	const one = ([proof, , secretHash]: PortalArgs) => ({
		nullifier: proof.pubSignals[0]?.[0] as bigint,
		secretHash,
		signals: proof.pubSignals,
	})
	if (r.functionName !== "aggregate3") return [one(r.args as unknown as PortalArgs)]
	return (r.args[0] as { callData: Hex }[]).map((c) =>
		one(decodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, data: c.callData }).args as unknown as PortalArgs),
	)
}

/** A store that fails on cue: `set` sees each key's write count, `remove` the key. */
function cueStore() {
	const values = new Map<string, string>()
	const writes = new Map<string, number>()
	const cue = { set: (_key: string, _nth: number) => false, remove: (_key: string) => false }
	const store: KeyValueStore = {
		getItem: (k) => values.get(k) ?? null,
		setItem: (k, v) => {
			const nth = (writes.get(k) ?? 0) + 1
			writes.set(k, nth)
			if (cue.set(k, nth)) throw new Error("quota")
			values.set(k, v)
		},
		removeItem: (k) => {
			if (cue.remove(k)) throw new Error("storage gone")
			values.delete(k)
		},
	}
	return { store, values, cue }
}

/**
 * One owner's `n` spends of distinct notes to one recipient, over a chain whose vault refuses, call by
 * call, a spent note or a root the test marks stale, and whose batch lands whole or reverts whole.
 */
async function setup(o: { n?: number; maxBatch?: number } = {}) {
	const pool = fakePool()
	const session = await openSession(pool)
	const chain = new FakeChain()
	const store = cueStore()
	const preflights = new Preflights()
	const ctx: BatchContext = {
		...context(chain, store.store, preflights),
		deployment: { ...DEPLOYMENT, maxBatch: o.maxBatch ?? MAX_BATCH },
	}
	const recipient = await randomRecipient()
	const wallet = aztecWallet([recipient])
	const journal = new Journal(store.store, useSession(session, DEPLOYMENT.id).secrets.journal, DEPLOYMENT.id)
	const spends = await Promise.all(
		Array.from({ length: o.n ?? 3 }, (_, i) => bridgeSpend(recipient, { note: i, amount: 70n + BigInt(i) })),
	)
	const t = {
		pool,
		session,
		chain,
		store,
		preflights,
		ctx,
		recipient,
		wallet,
		journal,
		spends,
		stale: new Map<bigint, Hex>(),
	}
	const spent = (n: bigint) => chain.logs.some((l) => l.nullifier === n)
	const failure = (n: bigint) => (spent(n) ? vault("PoolVault_NullifierAlreadySpent") : t.stale.get(n))
	chain.simulate.mockImplementation(async (call) => {
		const results = portalCalls(call as Request).map((c) => {
			const data = failure(c.nullifier)
			return data ? { success: false, returnData: data } : { success: true, returnData: "0x" }
		})
		if ((call as Request).functionName === "aggregate3") return { result: results }
		if (results[0]?.success === false) throw new RawContractError({ data: results[0].returnData as Hex })
		return {}
	})
	const landing = async (call: unknown, hash: Hash) => {
		const calls = portalCalls(call as Request)
		if (calls.some((c) => failure(c.nullifier))) return chain.revert(hash)
		for (const c of calls) await chain.land(c.secretHash, hash, c.signals)
	}
	chain.onSend = landing
	const readContract = async () => chain.spentAt
	Object.assign(chain.reader, { readContract })
	vi.mocked(ctx.reprove).mockImplementation(async (_s, spend) => {
		t.stale.delete(spend.nullifier)
		return spend
	})
	const preflight = () => preflights.record(DEPLOYMENT.id, recipient, wallet, NETWORK)
	const send = (list: readonly PreparedBridgeSpend[] = spends, opts?: BatchOptions) => {
		preflight()
		return submitBatch(ctx, list, chain.wallet(), session, opts)
	}
	const copy = (i: number, hash: Hash) => chain.land(spends[i]!.secretHash, hash, spends[i]!.proof.pubSignals)
	const key = async (i: number) => STORAGE_PREFIX + (await journal.id(spends[i]!.nullifier))
	return Object.assign(t, { landing, preflight, send, copy, key })
}

const code = async (p: Promise<unknown>) =>
	p.then(
		() => "resolved",
		(e: unknown) => (e instanceof BridgeClientError ? [e.code, e.check ?? e.source].filter(Boolean).join(":") : String(e)),
	)

type Batch = Awaited<ReturnType<typeof setup>>

const hold = (t: Batch, s: PreparedBridgeSpend, attempts: { l1TxHash?: Hash }[]) =>
	t.journal.write({ nullifier: s.nullifier, recipient: t.recipient.toString(), amount: s.amount, attempts })

/** A stop before any send: its code and hash, the note it names, and a message that never shows that note. */
async function stopBefore(t: Batch, code: string, l1TxHash?: Hash) {
	const e = await t.send().catch((x: unknown) => x)
	expect(e).toBeInstanceOf(BridgeClientError)
	const { nullifier, message } = e as BridgeClientError
	expect(message).toBe(l1TxHash ? `${code} (l1TxHash=${l1TxHash})` : code)
	expect(t.chain.writeContract).not.toHaveBeenCalled()
	return { code: (e as BridgeClientError).code, l1TxHash: (e as BridgeClientError).l1TxHash, nullifier }
}

const bridged = (s: PreparedBridgeSpend, l1TxHash: Hash) => ({
	nullifier: s.nullifier,
	outcome: "bridged",
	receipt: expect.objectContaining({ l1TxHash, nullifier: s.nullifier, amount: s.amount }),
})

describe("submitBatch: the send", () => {
	it("sends every spend in one aggregate3 with no value, as checked whatever the caller edits, and returns each receipt in order", async () => {
		const t = await setup()
		const want = t.spends.map((s) => ({ ...s }))
		const sent = t.send()
		t.spends.splice(0, 1)
		;(t.spends[0] as { secretHash: Hex }).secretHash = toHex(1n, { size: 32 })
		const items = await sent
		expect(t.chain.writeContract).toHaveBeenCalledTimes(1)
		const call = t.chain.writeContract.mock.calls[0]?.[0] as unknown as Request & {
			args: [{ target: string; allowFailure: boolean }[]]
		}
		expect(call).toMatchObject({ address: MULTICALL3, functionName: "aggregate3", value: 0n, gas: 125_000n })
		expect(call.args[0].map((c) => [c.target, c.allowFailure])).toEqual(want.map(() => [PORTAL, false]))
		expect(portalCalls(call).map((c) => c.secretHash)).toEqual(want.map((s) => s.secretHash))
		expect(t.chain.simulate.mock.calls[0]?.[0]).toMatchObject({
			args: [want.map(() => expect.objectContaining({ allowFailure: true }))],
		})
		expect(items).toEqual(want.map((s) => bridged(s, sendHash(1))))
		for (const s of want) expect((await t.journal.read(s.nullifier)).record?.attempts).toEqual([{ l1TxHash: sendHash(1) }])
	})

	it("refuses a count outside 2..MAX_BATCH, a repeated note, two recipients or more than the deployment's maxBatch, before any simulation or journal write", async () => {
		const t = await setup({ n: MAX_BATCH + 1 })
		const [a, b] = t.spends as [PreparedBridgeSpend, PreparedBridgeSpend]
		const elsewhere = await bridgeSpend(await randomRecipient(), { note: 9 })
		for (const list of [[a], t.spends, [a, a], [a, elsewhere]]) expect(await code(t.send(list))).toBe("SPEND_MISMATCH:request")
		const u = await setup({ n: 2, maxBatch: 1 })
		expect(await code(u.send())).toBe("STAGE_UNSUPPORTED:NoMulticall3")
		for (const w of [t, u]) {
			expect(w.chain.simulate).not.toHaveBeenCalled()
			expect(w.store.values.size).toBe(0)
		}
		expect(await code(t.send([a, b]))).toBe("resolved")
	})

	it("is IN_FLIGHT while any of its notes is held, and holds none of them", async () => {
		const t = await setup({ n: 2 })
		const [a, b] = t.spends as [PreparedBridgeSpend, PreparedBridgeSpend]
		const reached = Promise.withResolvers<void>()
		const gate = Promise.withResolvers<void>()
		t.chain.simulate.mockImplementationOnce(async () => {
			reached.resolve()
			await gate.promise
			return {}
		})
		t.preflight()
		const first = submit(t.ctx, b, t.chain.wallet(), t.session)
		await reached.promise
		expect(await code(t.send())).toBe("IN_FLIGHT")
		t.preflight()
		await expect(submit(t.ctx, a, t.chain.wallet(), t.session)).resolves.toMatchObject({ nullifier: a.nullifier })
		t.preflight()
		gate.resolve()
		await expect(first).resolves.toMatchObject({ nullifier: b.nullifier })
	})
})

describe("submitBatch: the journal", () => {
	it("refuses the whole batch, writing nothing, when one record refuses; landed spends leave, and with none left nothing is sent", async () => {
		const t = await setup({ n: 2 })
		const [a, b] = t.spends as [PreparedBridgeSpend, PreparedBridgeSpend]
		const pending = toHex(0x99, { size: 32 }) as Hash
		t.chain.pending.add(pending)
		await t.journal.write({
			nullifier: b.nullifier,
			recipient: t.recipient.toString(),
			amount: b.amount,
			attempts: [{ l1TxHash: pending }],
		})
		const before = new Map(t.store.values)
		expect(await t.send().catch((e: unknown) => e)).toMatchObject({ code: "IN_FLIGHT", l1TxHash: pending, nullifier: b.nullifier })
		expect(t.store.values).toEqual(before)

		await t.chain.land(b.secretHash, pending, b.proof.pubSignals)
		await t.copy(0, COPY_A)
		expect(await t.send()).toEqual([bridged(a, COPY_A), bridged(b, pending)])
		expect(t.chain.writeContract).not.toHaveBeenCalled()
	})

	// B's own record and the chain stop a batch of A, B and C in B's journal guard; the stop names B.
	it.each<[string, (t: Batch, b: PreparedBridgeSpend) => Promise<Hash | undefined>]>([
		[
			"MINED_UNREAD when B's earlier send went through and no event names B",
			async (t, b) => {
				t.chain.receipts.set(COPY_A, { status: "success", blockNumber: t.chain.head, transactionHash: COPY_A })
				await hold(t, b, [{ l1TxHash: COPY_A }])
				return COPY_A
			},
		],
		[
			"CONSUMED_ELSEWHERE when another intent spent B",
			async (t, b) => {
				await t.chain.land(OTHER_INTENT, COPY_B, b.proof.pubSignals)
				await hold(t, b, [{}])
				return undefined
			},
		],
		[
			"UNCERTAIN when B's earlier send went through and the logs cannot be read",
			async (t, b) => {
				await t.chain.land(b.secretHash, COPY_A, b.proof.pubSignals)
				await hold(t, b, [{ l1TxHash: COPY_A }])
				Object.assign(t.chain.reader, { getLogs: async () => Promise.reject(new Error("rpc down")) })
				return COPY_A
			},
		],
		[
			"UNCERTAIN when B's earlier attempt has no hash",
			async (t, b) => {
				await hold(t, b, [{}])
				return undefined
			},
		],
	])("stops with %s, naming B and sending nothing", async (name, stage) => {
		const t = await setup()
		const b = t.spends[1] as PreparedBridgeSpend
		const l1TxHash = await stage(t, b)
		const code = name.split(" ")[0] as string
		expect(await stopBefore(t, code, l1TxHash)).toEqual({ code, l1TxHash, nullifier: b.nullifier })
	})

	it("restores the records written before a failed write, each on its own; one whose restore fails stays unconfirmed", async () => {
		const t = await setup()
		const [first, second, third] = [await t.key(0), await t.key(1), await t.key(2)]
		t.store.cue.set = (k) => k === third
		expect(await code(t.send())).toBe("RPC_FAILED")
		expect(t.store.values.size).toBe(0)

		t.store.cue.remove = (k) => k === first
		expect(await code(t.send())).toBe("RPC_FAILED")
		expect(t.store.values.has(second)).toBe(false)
		expect((await t.journal.read(t.spends[0]!.nullifier)).record?.attempts).toEqual([{}])
		t.preflight()
		expect(await code(submit(t.ctx, t.spends[0]!, t.chain.wallet(), t.session))).toBe("UNCERTAIN")
		expect(t.chain.writeContract).not.toHaveBeenCalled()
	})

	it("restores every record on the user's refusal, and leaves each unconfirmed when the wallet fails in a way that may follow a broadcast", async () => {
		const t = await setup()
		t.chain.writeContract.mockRejectedValueOnce(new UserRejectedRequestError(new Error("no")))
		expect(await code(t.send())).toBe("RPC_FAILED:UserRejectedRequestError")
		expect(t.store.values.size).toBe(0)

		t.chain.writeContract.mockRejectedValueOnce(new Error("connection reset"))
		expect(await t.send()).toEqual(t.spends.map((s) => ({ nullifier: s.nullifier, outcome: "uncertain", code: "UNCERTAIN" })))
		for (const s of t.spends) expect((await t.journal.read(s.nullifier)).record?.attempts).toEqual([{}])
		expect(await code(t.send())).toBe("UNCERTAIN")
	})

	it("places every record from the receipt when a hash write fails, behind a lagging head too; the record left without the hash only by a found event", async () => {
		const t = await setup()
		const last = await t.key(2)
		t.store.cue.set = (k, nth) => k === last && nth === 2
		Object.assign(t.chain.reader, { request: headRequest(() => t.chain.head - 1n) })
		expect(await t.send()).toEqual(t.spends.map((s) => bridged(s, sendHash(1))))

		const u = await setup()
		const unsaved = await u.key(1)
		u.store.cue.set = (k, nth) => k === unsaved && nth === 2
		u.chain.onSend = (_call, hash) => u.chain.revert(hash)
		const open = (s: PreparedBridgeSpend) => ({
			nullifier: s.nullifier,
			outcome: "open",
			code: "REVERTED",
			l1TxHash: sendHash(1),
			stale: null,
		})
		const [a, b, c] = u.spends as [PreparedBridgeSpend, PreparedBridgeSpend, PreparedBridgeSpend]
		expect(await u.send()).toEqual([
			open(a),
			{ nullifier: b.nullifier, outcome: "uncertain", code: "UNCERTAIN", l1TxHash: sendHash(1) },
			open(c),
		])
	})

	it("reads every spend of a batch that went through as gone through with its hash, when its record lacks the hash or its read fails", async () => {
		const t = await setup()
		const unsaved = await t.key(1)
		t.store.cue.set = (k, nth) => k === unsaved && nth === 2
		t.chain.onSend = async (call, hash) => {
			await t.landing(call, hash)
			Object.assign(t.chain.reader, {
				getLogs: async () => {
					throw new Error("rpc down")
				},
			})
		}
		const unread = (s: PreparedBridgeSpend) => ({
			nullifier: s.nullifier,
			outcome: "uncertain",
			code: "MINED_UNREAD",
			l1TxHash: sendHash(1),
		})
		expect(await t.send()).toEqual(t.spends.map(unread))
	})

	it("still finds an earlier copy's event when the log backend has not reached the batch's block", async () => {
		const t = await setup()
		const [a, b, c] = t.spends as [PreparedBridgeSpend, PreparedBridgeSpend, PreparedBridgeSpend]
		t.chain.onSend = async (_call, hash) => {
			await t.copy(1, COPY_A)
			t.chain.revert(hash)
		}
		const getLogs = t.chain.reader.getLogs as (q: { toBlock: bigint }) => Promise<unknown>
		Object.assign(t.chain.reader, {
			request: headRequest(() => t.chain.head - 1n),
			getLogs: async (q: { toBlock: bigint }) => {
				if (q.toBlock > t.chain.head - 1n) throw new Error("block range extends beyond current head")
				return getLogs(q)
			},
		})
		const uncertain = (s: PreparedBridgeSpend) => ({
			nullifier: s.nullifier,
			outcome: "uncertain",
			code: "UNCERTAIN",
			l1TxHash: sendHash(1),
		})
		expect(await t.send()).toEqual([uncertain(a), bridged(b, COPY_A), uncertain(c)])
	})

	it("keeps every record readable and hashless when the wallet broadcasts but answers with no hash", async () => {
		const t = await setup()
		t.chain.writeContract.mockImplementationOnce(async (call) => {
			await t.landing(call, sendHash(9))
			return "0x" as Hash
		})
		expect(await t.send()).toEqual(t.spends.map((s) => bridged(s, sendHash(9))))
		for (const s of t.spends) expect((await t.journal.read(s.nullifier)).record?.attempts).toEqual([{}])
	})
})

describe("submitBatch: freshness and the outcome", () => {
	it("lets a copy that lands before the simulation returns, and one between the simulation and the estimate, leave as bridged", async () => {
		const t = await setup()
		const [a, b, c] = t.spends as [PreparedBridgeSpend, PreparedBridgeSpend, PreparedBridgeSpend]
		const simulate = t.chain.simulate.getMockImplementation()!
		t.chain.simulate.mockImplementationOnce(async (call) => {
			await t.copy(1, COPY_A)
			return simulate(call)
		})
		const estimate = t.chain.reader.estimateContractGas
		let estimates = 0
		const estimateContractGas = async (call: never) => {
			if (estimates++ > 0) return estimate(call)
			await t.copy(2, COPY_B)
			throw new RawContractError({ data: CALL_FAILED })
		}
		Object.assign(t.chain.reader, { estimateContractGas })
		expect(await t.send()).toEqual([bridged(a, sendHash(1)), bridged(b, COPY_A), bridged(c, COPY_B)])
		// The one spend left goes as submit sends one.
		expect(t.chain.writeContract).toHaveBeenCalledTimes(1)
		expect(t.chain.writeContract.mock.calls[0]?.[0]).toMatchObject({ address: PORTAL, functionName: "bridgeFromPool" })
		expect(t.ctx.reprove).not.toHaveBeenCalled()
	})

	it("lets a copy between the simulation and the estimate leave once every re-proof round is spent", async () => {
		const t = await setup()
		const [a, b, c] = t.spends as [PreparedBridgeSpend, PreparedBridgeSpend, PreparedBridgeSpend]
		t.stale.set(a.nullifier, vault("PoolVault_UnknownStateRoot"))
		vi.mocked(t.ctx.reprove).mockImplementationOnce(async (_s, spend) => spend)
		const estimate = t.chain.reader.estimateContractGas
		let estimates = 0
		const estimateContractGas = async (call: never) => {
			if (estimates++ > 0) return estimate(call)
			await t.copy(2, COPY_B)
			throw new RawContractError({ data: CALL_FAILED })
		}
		Object.assign(t.chain.reader, { estimateContractGas })
		expect(await t.send()).toEqual([bridged(a, sendHash(1)), bridged(b, sendHash(1)), bridged(c, COPY_B)])
		expect(t.ctx.reprove).toHaveBeenCalledTimes(MAX_REPROOFS)
	})

	it("re-proves every stale spend in one round, found by the pool or by the simulation, and reports STALE once rounds run out", async () => {
		const t = await setup()
		const [a, , c] = t.spends as [PreparedBridgeSpend, PreparedBridgeSpend, PreparedBridgeSpend]
		t.pool.assertFresh.mockRejectedValueOnce(new PoolClientError("ASP_ROOT_STALE", "x"))
		t.stale.set(c.nullifier, vault("PoolVault_UnknownStateRoot"))
		const onReprove = vi.fn()
		expect(await t.send(t.spends, { onReprove })).toEqual(t.spends.map((s) => bridged(s, sendHash(1))))
		expect(onReprove.mock.calls).toEqual([["ASP_ROOT_STALE"], ["STATE_ROOT_STALE"]])
		expect(vi.mocked(t.ctx.reprove).mock.calls.map(([, s]) => s.nullifier)).toEqual([a.nullifier, c.nullifier])
		expect(t.chain.writeContract).toHaveBeenCalledTimes(1)

		const u = await setup()
		const held = u.spends[1]!.nullifier
		u.pool.assertFresh.mockImplementation(async (s: unknown) => {
			if ((s as PreparedBridgeSpend).nullifier === held) throw new PoolClientError("KEYSTORE_ROOT_STALE", "x")
		})
		expect(await u.send().catch((e: unknown) => e)).toMatchObject({ code: "STALE", stale: "KEYSTORE_ROOT_STALE" })
		expect(u.ctx.reprove).toHaveBeenCalledTimes(MAX_REPROOFS)
		expect(u.chain.writeContract).not.toHaveBeenCalled()
	})

	it("refuses a batch with SPONSOR_SHORT, nothing journaled and nothing sent, when the sponsor no longer covers a send", async () => {
		const t = await setup()
		vi.mocked(t.ctx.sponsorCovers).mockRejectedValueOnce(new BridgeClientError("SPONSOR_SHORT"))
		expect(await t.send().catch((e: unknown) => e)).toMatchObject({ code: "SPONSOR_SHORT" })
		expect(t.store.values.size).toBe(0)
		expect(t.chain.writeContract).not.toHaveBeenCalled()
	})

	it("replays a mined revert to name each call's own cause, and a plain send of the open spends then goes", async () => {
		const t = await setup()
		const [a, b, c] = t.spends as [PreparedBridgeSpend, PreparedBridgeSpend, PreparedBridgeSpend]
		t.chain.onSend = (_call, hash) => {
			t.stale.set(b.nullifier, vault("PoolVault_InvalidASPRoot"))
			t.chain.revert(hash)
		}
		const open = { outcome: "open", code: "REVERTED", l1TxHash: sendHash(1) }
		expect(await t.send()).toEqual([
			{ nullifier: a.nullifier, ...open, stale: null },
			{ nullifier: b.nullifier, ...open, stale: "ASP_ROOT_STALE", revert: "PoolVault_InvalidASPRoot" },
			{ nullifier: c.nullifier, ...open, stale: null },
		])
		const mined = t.chain.receipts.get(sendHash(1))!.blockNumber
		expect(t.chain.simulate.mock.calls.at(-1)?.[0]).toMatchObject({ functionName: "aggregate3", blockNumber: mined - 1n })

		t.chain.onSend = t.landing
		t.stale.clear()
		expect(await t.send()).toEqual(t.spends.map((s) => bridged(s, sendHash(2))))
	})

	it("names the note another intent spent, found by the simulation or once the estimate reverts, sending nothing", async () => {
		const t = await setup()
		const b = t.spends[1] as PreparedBridgeSpend
		await t.chain.land(OTHER_INTENT, COPY_B, b.proof.pubSignals)
		expect(await stopBefore(t, "CONSUMED_ELSEWHERE")).toEqual({
			code: "CONSUMED_ELSEWHERE",
			l1TxHash: undefined,
			nullifier: b.nullifier,
		})

		const u = await setup()
		const c = u.spends[2] as PreparedBridgeSpend
		const estimateContractGas = async () => {
			await u.chain.land(OTHER_INTENT, COPY_B, c.proof.pubSignals)
			throw new RawContractError({ data: CALL_FAILED })
		}
		Object.assign(u.chain.reader, { estimateContractGas })
		expect(await stopBefore(u, "CONSUMED_ELSEWHERE")).toEqual({
			code: "CONSUMED_ELSEWHERE",
			l1TxHash: undefined,
			nullifier: c.nullifier,
		})
	})

	it("reports a note another transaction spent while the batch reverted as consumed", async () => {
		const t = await setup({ n: 2 })
		t.chain.onSend = (_call, hash) => {
			t.chain.revert(hash)
			t.chain.spentAt = t.chain.head
		}
		expect(await t.send()).toEqual(
			t.spends.map((s) => ({ nullifier: s.nullifier, outcome: "consumed", code: "CONSUMED_ELSEWHERE", l1TxHash: sendHash(1) })),
		)
	})
})
