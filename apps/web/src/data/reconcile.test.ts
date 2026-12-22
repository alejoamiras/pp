import type { Hash } from "viem"
import { describe, expect, test } from "vitest"
import type { AztecAddress, BridgeRecordView, PoolNoteView } from "./stack-types"
import { BridgeFailure } from "./errors"
import type { L1TxState, Session } from "./ports"
import { checkAttempt, priorAttempt, readPool, reconcile } from "./reconcile"

const RECIPIENT = `0x${"1c".repeat(32)}` as AztecAddress
const note = (commitment: bigint): PoolNoteView => ({
	commitment,
	label: 1n,
	value: 10n,
	asset: "0x0000000000000000000000000000000000000001",
	status: "approved",
})
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hash
const record = (id: string, nullifier: bigint, extra: Partial<BridgeRecordView> = {}): BridgeRecordView => ({
	id,
	nullifier,
	recipient: RECIPIENT,
	amount: 5n,
	step: "submitted",
	...extra,
})

describe("reconciling bridge records", () => {
	test("reads each open record against the chain, never against its stored hash alone", () => {
		const verified = { ...record("x", 0n), step: "mined", receipt: { l1TxHash: hash(10) } } as unknown as BridgeRecordView
		const records = [
			record("hashless", 1n),
			record("lost", 2n, { l1TxHash: hash(2) }),
			record("pending", 3n, { l1TxHash: hash(3) }),
			record("mined", 4n, { l1TxHash: hash(4) }),
			record("landed", 5n),
			record("gone", 6n),
			record("claimed", 7n, { step: "claimed" }),
			record("reverted", 8n, { step: { error: "REVERTED" } }),
			record("retry-reverted", 10n, { l1TxHash: hash(10) }),
			{ ...verified, id: "verified", nullifier: 11n },
			record("landed-unseen", 12n, { l1TxHash: hash(12) }),
			record("spent-reverted", 13n, { l1TxHash: hash(13) }),
			record("unindexed", 14n, { l1TxHash: hash(14) }),
			record("spent-pending", 15n, { l1TxHash: hash(15) }),
			record("unread", 16n, { l1TxHash: hash(16), step: { error: "MINED_UNREAD" } }),
			record("exiting-open", 17n),
			record("missing-open", 18n),
			record("exiting-pending", 19n, { l1TxHash: hash(19) }),
		]
		const recovered = [
			record("landed", 5n, { l1TxHash: hash(5), step: "mined" }),
			record("forgotten", 9n, { l1TxHash: hash(9), step: "mined" }),
		]
		const notes = new Map([
			...[1n, 2n, 3n, 4n, 5n, 10n].map((n) => [n, note(10n + n)] as const),
			...[6n, 12n, 13n, 15n, 16n].map((n) => [n, { ...note(10n + n), status: "spent" }] as const),
			...[17n, 19n].map((n) => [n, { ...note(10n + n), status: "exiting" }] as const),
		])
		const txs = new Map<Hash, L1TxState>([
			[hash(2), "unknown"],
			[hash(3), "pending"],
			[hash(4), "mined"],
			[hash(10), "reverted"],
			[hash(12), "mined"],
			[hash(13), "reverted"],
			[hash(14), "mined"],
			[hash(15), "pending"],
			[hash(19), "pending"],
		])
		const r = reconcile(records, recovered, notes, txs)
		// A mined hash with no verified event waits, even once its note reads spent or the snapshot lacks it
		// (the event read can lag), and so does a record core read as our own success, unread; the latest
		// hash reverting leaves the earlier attempt unconfirmed.
		expect([...r.uncertain.keys()]).toEqual([11n, 12n, 20n])
		// Our own hash pending at the RPC waits whatever the note reads: one backend can show our own spend while
		// another still says pending, and only its receipt tells.
		expect([...r.inFlight].map(([n, x]) => [n, x.l1TxHash])).toEqual([
			[13n, hash(3)],
			[14n, hash(4)],
			[22n, hash(12)],
			[25n, hash(15)],
			[26n, hash(16)],
			[29n, hash(19)],
		])
		expect(r.bridges.map((b) => [b.id, b.step])).toEqual([
			["landed", "mined"],
			["verified", "mined"],
			["forgotten", "mined"],
		])
		expect(r.consumed.map((b) => b.id)).toEqual(["gone", "spent-reverted"])
		// A note read exiting, or missing from the reading, is neither unspent nor spent: its record is not known yet.
		expect(r.unknown.map((b) => b.id)).toEqual(["exiting-open", "missing-open"])
		// A note this page is sending owns its hashless record; one pending at the RPC stays in flight.
		const live = reconcile(records, recovered, notes, txs, new Set([11n, 13n]))
		expect([[...live.sending.keys()], [...live.uncertain.keys()], [...live.inFlight.keys()]]).toEqual([
			[11n],
			[12n, 20n],
			[13n, 14n, 22n, 25n, 26n, 29n],
		])
	})
})

/** A session whose note `10 + n` has nullifier `n`, and whose RPC answers `tx` for every hash. */
const session = (records: BridgeRecordView[], notes: PoolNoteView[], recovered: BridgeRecordView[] = [], tx: L1TxState = "unknown") =>
	({
		nullifierOf: async (c: bigint) => c - 10n,
		records: async () => records,
		notes: async () => notes,
		recover: async () => recovered,
		l1TxState: async () => tx,
	}) as unknown as Session

describe("a record read as gone through, unread", () => {
	test("readPool holds it with no account connected and maps it to its note; priorAttempt answers it as closed", async () => {
		const unread = record("unread", 1n, { l1TxHash: hash(1), step: { error: "MINED_UNREAD" } })
		const pool = await readPool(session([unread], [{ ...note(11n), status: "spent" }]), [])
		expect([[...pool.inFlight.keys()], pool.noteOf.get("unread")?.commitment]).toEqual([[11n], 11n])
		expect(await priorAttempt(session([unread], [note(11n)]), 11n)).toMatchObject({ kind: "closed", record: { id: "unread" } })
	})

	test("Check again and a Submit's prior reading take its bridge once recover sees the event", async () => {
		const unread = record("unread", 1n, { l1TxHash: hash(1), step: { error: "MINED_UNREAD" } })
		const seen = record("unread", 1n, { l1TxHash: hash(1), step: "mined" })
		const s = session([unread], [note(11n)], [seen])
		expect([await checkAttempt(s, 11n, RECIPIENT), await priorAttempt(s, 11n)]).toEqual(Array(2).fill({ kind: "bridge", record: seen }))
	})

	test("a note the page holds as gone through stays held through a reading that cannot see its transaction, and goes on a reverted receipt or a closing record of it", async () => {
		const lagging = record("lag", 1n, { l1TxHash: hash(1) })
		const mined = () => new Map([[11n, hash(1)]])
		const held = await readPool(session([lagging], [note(11n)], [], "unknown"), [], undefined, mined)
		expect(held.inFlight.get(11n)).toEqual({ ...lagging, step: { error: "MINED_UNREAD" } })
		expect([...held.released]).toEqual([])
		// A record whose hash was never written still goes on the receipt of the hash the page holds.
		const reverted = await readPool(session([record("lag", 1n)], [note(11n)], [], "reverted"), [], undefined, mined)
		expect([reverted.inFlight.has(11n), [...reverted.released]]).toEqual([false, [[11n, hash(1)]]])
		const closing = record("lag", 1n, { l1TxHash: hash(1), step: { error: "REVERTED" } })
		const closed = await readPool(session([closing], [note(11n)], [], "unknown"), [], undefined, mined)
		expect([closed.inFlight.has(11n), [...closed.released]]).toEqual([false, [[11n, hash(1)]]])
		// A claim ends the note whatever transaction its record names.
		const claimed = await readPool(
			session([record("lag", 1n, { l1TxHash: hash(9), step: "claimed" })], [note(11n)]),
			[],
			undefined,
			mined,
		)
		expect([...claimed.released]).toEqual([[11n, hash(1)]])
	})

	test("a note that goes through while a reading is out is held by that reading, not read as unconfirmed", async () => {
		const lagging = record("lag", 1n, { l1TxHash: hash(1) })
		const answers = [new Map<bigint, Hash | undefined>(), new Map([[11n, hash(1)]])]
		const pool = await readPool(session([lagging], [note(11n)]), [], undefined, () => answers.shift() ?? new Map([[11n, hash(1)]]))
		expect([pool.inFlight.get(11n)?.step, pool.uncertain.has(11n), [...pool.released]]).toEqual([{ error: "MINED_UNREAD" }, false, []])
	})

	test("a note held gone through with no hash shows none, not an earlier attempt's", async () => {
		const earlier = record("lag", 1n, { l1TxHash: hash(5), step: { error: "REVERTED" } })
		const pool = await readPool(session([earlier], [note(11n)]), [], undefined, () => new Map([[11n, undefined]]))
		expect(pool.inFlight.get(11n)).toEqual({
			id: "lag",
			nullifier: 1n,
			recipient: RECIPIENT,
			amount: 5n,
			step: { error: "MINED_UNREAD" },
		})
	})

	test("a reading lets a note go only on the hash it read the chain for, never on one held since", async () => {
		const answers = [new Map([[11n, hash(1)]]), new Map([[11n, hash(2)]])]
		const bridged = record("lag", 1n, { l1TxHash: hash(1), step: "mined" })
		const pool = await readPool(
			session([record("lag", 1n)], [note(11n)], [bridged]),
			[],
			undefined,
			() => answers.shift() ?? new Map([[11n, hash(2)]]),
		)
		expect([...pool.released]).toEqual([[11n, hash(1)]])
	})

	test("a reading judges a hold as it stood before its first read", async () => {
		let read = false
		const verified = record("lag", 1n, { l1TxHash: hash(1), step: "mined", receipt: { l1TxHash: hash(1) } as never })
		const records = async () => {
			read = true
			return [verified]
		}
		const s = { ...session([], [note(11n)]), records } as unknown as Session
		const pool = await readPool(s, [], undefined, () => new Map([[11n, read ? hash(2) : hash(1)]]))
		expect([...pool.released]).toEqual([[11n, hash(1)]])
	})

	test("a hold that begins during a reading goes only on a fate that names its own transaction", async () => {
		// The reading reads H's claimed record, which core then deletes, while the note is not yet held; its
		// Submit ends MINED_UNREAD(H) before the reading is done. No later reading shows the claim again.
		const claimed = record("lag", 1n, { l1TxHash: hash(1), step: "claimed" })
		const answers = (later: Hash) => {
			const seq = [new Map<bigint, Hash | undefined>(), new Map([[11n, later]])]
			return () => seq.shift() ?? new Map([[11n, later]])
		}
		const own = await readPool(session([claimed], [note(11n)]), [], undefined, answers(hash(1)))
		const other = await readPool(session([claimed], [note(11n)]), [], undefined, answers(hash(2)))
		const next = await readPool(session([], [note(11n)]), [], undefined, () => new Map([[11n, hash(1)]]))
		expect([[...own.released], [...other.released], [...next.released]]).toEqual([[[11n, hash(1)]], [], []])
	})

	test("a hold that begins during a reading is not let go on a revert of its transaction that the reading saw", async () => {
		// A transaction hash names the signed transaction, not one execution: a reorg can include it again.
		const reverted = record("lag", 1n, { l1TxHash: hash(1), step: { error: "REVERTED" } })
		const seq = [new Map<bigint, Hash | undefined>(), new Map([[11n, hash(1)]])]
		const pool = await readPool(session([reverted], [note(11n)]), [], undefined, () => seq.shift() ?? new Map([[11n, hash(1)]]))
		expect([...pool.released]).toEqual([])
	})

	test("a record read as gone through under a newer hold drops the receipt of its earlier transaction", async () => {
		const verified = record("lag", 1n, { l1TxHash: hash(1), step: "mined", receipt: { l1TxHash: hash(1) } as never })
		const seq = [new Map<bigint, Hash | undefined>(), new Map([[11n, hash(2)]])]
		const pool = await readPool(session([verified], [note(11n)]), [], undefined, () => seq.shift() ?? new Map([[11n, hash(2)]]))
		expect([pool.bridges, pool.inFlight.get(11n)]).toEqual([
			[],
			{ id: "lag", nullifier: 1n, recipient: RECIPIENT, amount: 5n, l1TxHash: hash(2), step: { error: "MINED_UNREAD" } },
		])
	})

	describe("a note held under one transaction shows no bridge of another", () => {
		// The reading began with the note held under H1 and ended with it held under H2: in between, `recover`
		// answered H1's bridge, which a reorganisation then dropped.
		const readings = (judged: Map<bigint, Hash | undefined>, latest: Map<bigint, Hash | undefined>) => {
			const seq = [judged, latest]
			return () => seq.shift() ?? latest
		}
		const H1 = hash(1)
		const H2 = hash(2)
		const heldUnder = (h: Hash | undefined) => new Map([[11n, h]])
		const asHeld = (r: BridgeRecordView, h: Hash) => {
			const { receipt: _, ...rest } = r
			return { ...rest, l1TxHash: h, step: { error: "MINED_UNREAD" } }
		}

		test("its open record, matched by an earlier transaction's recovered bridge, reads as held under the later one", async () => {
			const open = record("lag", 1n, { l1TxHash: H2 })
			const stale = record("lag", 1n, { l1TxHash: H1, step: "mined" })
			const pool = await readPool(session([open], [note(11n)], [stale]), [], undefined, readings(heldUnder(H1), heldUnder(H2)))
			expect([pool.bridges, pool.inFlight.get(11n)]).toEqual([[], asHeld(open, H2)])
		})

		test("its closed record, and a held note's recovered bridge the journal lacks, list no bridge either", async () => {
			const closed = record("lag", 1n, { l1TxHash: hash(5), step: { error: "REVERTED" } })
			const byId = record("lag", 1n, { l1TxHash: H1, step: "mined" })
			// Note 12n is held too, with no journal record: `recover` alone answers for it.
			const elsewhere = record("other", 2n, { l1TxHash: hash(4), step: "mined" })
			const pool = await readPool(
				session([closed], [note(11n), note(12n)], [byId, elsewhere]),
				[RECIPIENT],
				undefined,
				readings(
					new Map(),
					new Map([
						[11n, H2],
						[12n, hash(3)],
					]),
				),
			)
			expect([pool.bridges, pool.inFlight.get(11n)]).toEqual([[], asHeld(closed, H2)])
		})

		test("a note freed on its own transaction's receipt lists only that transaction's bridge", async () => {
			// One reading also answers H1's dropped bridge: a node behind, or two answers either side of a reorganisation.
			const verified = record("lag", 1n, { l1TxHash: H2, receipt: { l1TxHash: H2 } as never })
			const stale = record("lag", 1n, { l1TxHash: H1, step: "mined" })
			const own = record("lag", 1n, { l1TxHash: H2, step: "mined" })
			const lagging = await readPool(session([verified], [note(11n)], [stale]), [], undefined, () => heldUnder(H2))
			const both = await readPool(session([verified], [note(11n)], [stale, own]), [], undefined, () => heldUnder(H2))
			expect([lagging.bridges, both.bridges]).toEqual([[verified], [own]])
		})

		test("a note freed on evidence of another transaction keeps that transaction's bridge", async () => {
			const copy = record("lag", 1n, { l1TxHash: hash(7), step: "mined" })
			const pool = await readPool(session([], [note(11n)], [copy]), [RECIPIENT], undefined, () => heldUnder(H1))
			expect([[...pool.released], pool.bridges]).toEqual([[[11n, H1]], [copy]])
		})

		test("one snapshot passed for both reads frees that note the same way", async () => {
			const copy = record("lag", 1n, { l1TxHash: hash(7), step: "mined" })
			const held = heldUnder(H1)
			const shared = await readPool(session([], [note(11n)], [copy]), [RECIPIENT], undefined, () => held)
			const direct = reconcile([], [copy], new Map([[1n, note(11n)]]), new Map(), new Set(), held)
			expect([shared.bridges, direct.bridges, [...direct.released]]).toEqual([[copy], [copy], [[11n, H1]]])
		})

		test("its own transaction's bridge is listed, and so is any bridge of a hold with no hash", async () => {
			const open = record("lag", 1n, { l1TxHash: H2 })
			const own = record("lag", 1n, { l1TxHash: H2, step: "mined" })
			const stale = record("lag", 1n, { l1TxHash: H1, step: "mined" })
			const mine = await readPool(session([open], [note(11n)], [own]), [], undefined, readings(heldUnder(H1), heldUnder(H2)))
			const hashless = await readPool(session([open], [note(11n)], [stale]), [], undefined, readings(new Map(), heldUnder(undefined)))
			expect([mine.bridges, hashless.bridges]).toEqual([[own], [stale]])
		})
	})

	test("an unread record keeps its own hash under a hold that has none", async () => {
		const unread = record("lag", 1n, { l1TxHash: hash(3), step: { error: "MINED_UNREAD" } })
		const pool = await readPool(session([unread], [note(11n)]), [], undefined, () => new Map([[11n, undefined]]))
		expect(pool.inFlight.get(11n)).toEqual(unread)
	})

	test("a recover that fails leaves it as read: gone through, unread, never a failed read", async () => {
		const unread = record("unread", 1n, { l1TxHash: hash(1), step: { error: "MINED_UNREAD" } })
		const s = {
			...session([unread], [note(11n)]),
			recover: async () => {
				throw new BridgeFailure("RPC_FAILED")
			},
		} as unknown as Session
		const closed = { kind: "closed", record: unread, reading: "unspent" }
		expect([await checkAttempt(s, 11n, RECIPIENT), await priorAttempt(s, 11n)]).toEqual([closed, closed])
	})
})

describe("reading one note's attempt", () => {
	test("an open record the chain has not seen answers with the journal's own copy", async () => {
		const mine = record("mine", 1n, { l1TxHash: hash(1) })
		const elsewhere = [record("elsewhere", 2n, { step: "mined" })]
		expect(await priorAttempt(session([mine], [note(11n)], elsewhere, "pending"), 11n)).toEqual({ kind: "in-flight", record: mine })
	})

	test("readPool shows notes only without the bridge part or any account, and maps each open record to its note", async () => {
		const notes = [note(11n)]
		const failing = (code: "BRIDGE_UNAVAILABLE" | "RPC_FAILED") => ({
			...session([], notes),
			records: async () => {
				throw new BridgeFailure(code)
			},
		})
		expect(await readPool(failing("BRIDGE_UNAVAILABLE"), [RECIPIENT])).toMatchObject({ notes, bridges: [], bridgeUnavailable: true })
		await expect(readPool(failing("RPC_FAILED"), [RECIPIENT])).rejects.toBeInstanceOf(BridgeFailure)
		expect(await readPool(session([], notes), [])).toMatchObject({ notes, bridges: [], bridgeUnavailable: false })
		const mine = record("mine", 1n, { l1TxHash: hash(1) })
		const records = [mine, record("old", 1n, { step: "claimed" }), record("orphan", 99n, { l1TxHash: hash(99) })]
		const pool = await readPool(session(records, notes, [], "pending"), [])
		expect([[...pool.inFlight.keys()], [...pool.noteOf], pool.bridgeUnavailable]).toEqual([[11n], [["mine", notes[0]]], false])
	})
})
