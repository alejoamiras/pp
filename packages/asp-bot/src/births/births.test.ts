import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { aspLeaf, BN254_P, buildLeanImt } from "@pp/bridge-spec"
import { birthId, birthLabel, siloedBirthNullifier } from "@pp/bridge-spec/birth"
import type { RootRecord } from "@pp/label-paths"
import { describe, expect, it } from "vitest"
import { botSecret, localBotAccounts } from "../accounts"
import { type Ports, Poster } from "../loop"
import { line } from "../protocol"
import { SnapshotBook } from "../server"
import { type BirthAnnouncement, checkBirth, type Receipt } from "./check"
import { type BirthSource, BirthReader } from "./reader"
import { EMPTY_RECORD, recordAfter } from "../../test/fake-registry"

const token = AztecAddress.fromBigIntUnsafe(0x7001n)
const otherToken = AztecAddress.fromBigIntUnsafe(0x7002n)
// Wide values: a short one would turn up by chance inside the hashes the leak check searches.
const owner = AztecAddress.fromBigIntUnsafe(0x1f2e3d4c5b6a79881726354453627180a9b8c7d6e5f40312233445566778899an)
const intake = AztecAddress.fromBigIntUnsafe(0x0b1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8fn)
const PIN = 10
const AT = { number: PIN, hash: "0x01" }

type Birth = { token: AztecAddress; txHash: string; event: BirthAnnouncement; tx: Receipt }

async function birth(t: AztecAddress, txHash: string, secret: bigint, amount = 1_000n): Promise<Birth> {
	const label = birthLabel({ token: t, owner, amount, birthSecret: secret })
	const tx: Receipt = {
		success: true,
		consistent: true,
		block: 5,
		blockHash: "0x05",
		txIndex: 0,
		nullifiers: [0x1n, await siloedBirthNullifier({ token: t, owner, birthSecret: secret })],
		paid: [],
		debits: [{ birthId: birthId({ label, birthSecret: secret }), owner, amount }],
		anchored: "ok",
	}
	return { token: t, txHash, event: { label, secret, owner, amount }, tx }
}

const at = (b: Birth) => ({ block: b.tx.block, hash: b.tx.blockHash ?? "" })

/** A source over `births`, each found by the PXE in its receipt's block, that counts every call by kind. */
function source(births: Birth[], synced = PIN, hashes: string[] = []) {
	const calls: string[] = []
	const src: BirthSource = {
		syncedBlock: async () => synced,
		blockHash: async () => hashes.shift() ?? AT.hash,
		announcements: async (t, toBlock) => {
			calls.push(`announcements ${t}`)
			return births
				.filter((b) => b.token.equals(t) && b.tx.block <= toBlock)
				.map((b) => ({ event: b.event, txHash: b.txHash, at: at(b) }))
		},
		requestLabel: async () => {
			throw new Error("no request in this world")
		},
		payments: async (_, from, pin) => {
			calls.push(`payments ${from}`)
			return { payments: [], through: pin.number }
		},
		receipt: async (t, txHash) => {
			calls.push(`receipt ${txHash}`)
			const b = births.find((x) => x.txHash === txHash && x.token.equals(t))
			if (!b) throw new Error(`no receipt for ${txHash}`)
			return b.tx
		},
		isAncestor: async () => {
			calls.push("isAncestor")
			return true
		},
	}
	return { src, calls }
}

const leavesOf = async (r: BirthReader, pin = AT) => (await r.leaves(pin)).leaves

describe("a birth", () => {
	it("is approved only when its own transaction proves the announcement, in the block the PXE found it", async () => {
		const b = await birth(token, "0xa1", 0x5ec0n)
		expect(await checkBirth(token, PIN, b.event, b.tx, at(b))).toEqual({ ok: true, leaf: aspLeaf(b.event.label) })

		const stranger = AztecAddress.fromBigIntUnsafe(0x0e02n)
		const [debit] = b.tx.debits
		const cases: [string, Partial<BirthAnnouncement>, Partial<Receipt>][] = [
			["reverted", {}, { success: false }],
			["above_pin", {}, { block: PIN + 1 }],
			["not_in_block", {}, { anchored: "not_in_block" }],
			["inconsistent", {}, { consistent: false, success: false }],
			["inconsistent", {}, { blockHash: "0x06" }],
			["invalid_fields", { secret: BN254_P }, {}],
			["label_mismatch", { label: b.event.label + 1n }, {}],
			["label_mismatch", { amount: 999n }, {}],
			["no_debit", {}, { debits: [] }],
			["no_debit", {}, { debits: [{ ...debit!, owner: stranger }] }],
			["no_debit", {}, { debits: [{ ...debit!, amount: 999n }] }],
			["no_debit", {}, { debits: [{ ...debit!, birthId: debit!.birthId + 1n }] }],
			["no_nullifier", {}, { nullifiers: [0x1n] }],
		]
		for (const [reason, event, tx] of cases) {
			expect(await checkBirth(token, PIN, { ...b.event, ...event }, { ...b.tx, ...tx }, at(b)), reason).toEqual({ ok: false, reason })
		}
		expect(await checkBirth(otherToken, PIN, b.event, b.tx)).toEqual({ ok: false, reason: "label_mismatch" })
		// The pinned block itself is not above the pin.
		expect(await checkBirth(token, PIN, b.event, { ...b.tx, block: PIN })).toEqual({ ok: true, leaf: aspLeaf(b.event.label) })
	})

	it("reads only the given tokens, dedupes, logs a refusal once, and refuses to answer while the PXE is behind", async () => {
		const a = await birth(token, "0xa1", 0x5ec0n)
		const twice = { ...a, txHash: "0xa2" }
		const forged = { ...(await birth(token, "0xa3", 0x5ec1n)), tx: { ...a.tx, debits: [] } }
		const elsewhere = await birth(otherToken, "0xb1", 0x5ec2n)
		const logs: string[] = []
		const { src, calls } = source([a, twice, forged, elsewhere])
		const reader = new BirthReader(src, [token], intake, (event, f) => logs.push(`${event} ${f.txHash} ${f.reason}`))

		expect(await leavesOf(reader)).toEqual([aspLeaf(a.event.label)])
		expect(await leavesOf(reader)).toEqual([aspLeaf(a.event.label)])
		expect(calls.filter((c) => c.startsWith("announcements"))).toEqual([`announcements ${token}`, `announcements ${token}`])
		expect(logs).toEqual(["birth_refused 0xa3 no_debit"])

		const behind = new BirthReader(source([a], PIN - 1).src, [token], intake, () => {})
		await expect(behind.leaves(AT)).rejects.toThrow("behind the pinned block 10")
	})

	it("logs refusals up to its limit, then one line saying it logs no more, and refuses those births all the same", async () => {
		const a = await birth(token, "0xa1", 0x5ec0n)
		const forged = await Promise.all(
			[1, 2, 3, 4, 5].map(async (i) => ({ ...(await birth(token, `0xf${i}`, 0x5ec0n + BigInt(i))), tx: { ...a.tx, debits: [] } })),
		)
		const lines: Record<string, unknown>[] = []
		const reader = new BirthReader(source([a, ...forged]).src, [token], intake, (event, f) => lines.push({ event, ...f }), {
			refusalLogLimit: 3,
		})
		for (let tick = 0; tick < 3; tick++) expect(await leavesOf(reader)).toEqual([aspLeaf(a.event.label)])
		// Every tick's counts still say how many it refused, logged or not.
		expect((await reader.leaves(AT)).counts.refused).toBe(5)
		expect(lines.map((l) => [l.event, l.txHash ?? l.limit])).toEqual([
			["birth_refused", "0xf1"],
			["birth_refused", "0xf2"],
			["birth_refused", "0xf3"],
			["refusals_unlogged", 3],
		])
	})

	it("reads a transaction once however many announcements it carries, and once per token", async () => {
		const a = await birth(token, "0xa1", 0x5ec0n)
		const sameTx = await birth(token, "0xa1", 0x5ec3n)
		a.tx = { ...a.tx, nullifiers: [...a.tx.nullifiers, ...sameTx.tx.nullifiers], debits: [...a.tx.debits, ...sameTx.tx.debits] }
		sameTx.tx = a.tx
		// One transaction with a birth of each token: each token decodes only its own logs.
		const other = { ...(await birth(otherToken, "0xa1", 0x5ec4n)) }
		const { src, calls } = source([a, sameTx, other])
		const reader = new BirthReader(src, [token, otherToken], intake, () => {})
		expect((await leavesOf(reader))?.length).toBe(3)
		expect(calls.filter((c) => c.startsWith("receipt"))).toEqual(["receipt 0xa1", "receipt 0xa1"])
	})

	it("refuses a set read across a change of its pinned block, and keeps nothing from it", async () => {
		const a = await birth(token, "0xa1", 0x5ec0n)
		const moved = new BirthReader(source([a], PIN, ["0x02"]).src, [token], intake, () => {})
		await expect(moved.leaves(AT)).rejects.toThrow("block 10 changed during the birth scan")
		expect(moved.position).toBeNull()
	})

	it("never lets a birth secret, an owner or the intake's keys reach a log, a snapshot or the ready event", async () => {
		const stackRunId = "stack-leak"
		const intakeSecret = botSecret("intake", stackRunId)
		const keys = await deriveNuloAccountKeys(Fr.fromHexString(intakeSecret))
		const good = await birth(token, "0xa1", 0x2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7081n)
		const bad = await birth(token, "0xa2", 0x0d1c2b3a49586776859483a2b1c0d9e8f7061524334251607f8e9dacbbcadbe9n)
		bad.event = { ...bad.event, secret: BN254_P + 7n }
		const out: string[] = []
		const reader = new BirthReader(source([good, bad]).src, [token], intake, (event, f) => out.push(line({ event, ...f })))
		let record: RootRecord = { ...EMPTY_RECORD }
		const poolLeaves = [aspLeaf(1n)]
		const ports: Ports = {
			tip: async () => ({ number: PIN, hash: "0x01", time: 1_000n, checkpoint: { number: 1, hash: "0x01" } }),
			record: async () => record,
			poster: async () => 0xb07n,
			selectL1: async () => ({ number: 10n, hash: "0x0a", timestamp: 900n }),
			l1PublishBlock: async () => 10n,
			aspRootAt: async () => buildLeanImt(poolLeaves).root,
			aspRoot: async () => buildLeanImt(poolLeaves).root,
			aspLeaves: async () => poolLeaves,
			birthLeaves: (tip) => reader.leaves(tip),
			post: async (a, sent) => {
				sent()
				record = recordAfter(record, a)
				return { inclusionTime: 1_072n }
			},
			log: (event, fields) => out.push(line({ event, ...fields })),
		}
		const book = new SnapshotBook()
		expect((await new Poster(ports, book, { self: 0xb07n, inclusionMarginSec: 144n }).tick()).post).toBe(true)
		expect(record.birthRoot).toBe(buildLeanImt([aspLeaf(good.event.label)]).root)

		const { poster, birthIntake } = await localBotAccounts(stackRunId)
		out.push(book.body("latest") as string, line({ event: "ready", url: "http://127.0.0.1:1", port: 1, poster, birthIntake }))
		const text = out.join("\n").toLowerCase()
		const secrets = [good.event.secret, bad.event.secret, owner.toBigInt(), BigInt(intakeSecret)]
		for (const k of [keys.secretKey, keys.signingKey]) secrets.push(BigInt(k.toString()))
		for (const s of secrets) {
			for (const form of [s.toString(), s.toString(16), s.toString(16).padStart(64, "0")]) expect(text).not.toContain(form)
		}
		expect(text).toContain("birth_refused")
	})
})

describe("a tick on a pin that extends the last one", () => {
	/** `n` births kept at block 5, then a tick at block 11 that links to block 10. */
	async function steady(n: number) {
		const births = await Promise.all(Array.from({ length: n }, (_, i) => birth(token, `0xa${i}`, 0x5ec0n + BigInt(i))))
		const { src, calls } = source(births, PIN + 1)
		const reader = new BirthReader(src, [token], intake, () => {})
		expect((await leavesOf(reader))?.length).toBe(n)
		calls.length = 0
		const next = { number: PIN + 1, hash: "0x01" }
		const scan = await reader.leaves(next)
		return { calls, scan }
	}

	it("reads no receipt and queries payments only after the last pin, whatever the history", async () => {
		const [small, large] = [await steady(3), await steady(40)]
		expect(small.calls).toEqual(["isAncestor", `payments ${PIN + 1}`, `announcements ${token}`])
		expect(large.calls).toEqual(small.calls)
		expect(large.scan.counts).toMatchObject({ births: 40, fresh: 0, pending: 0, unresolved: 0, rescan: "none" })
	})

	it("keeps a kept verdict, counted unresolved, when the PXE omits its event or reports it in another block", async () => {
		const [a, b] = [await birth(token, "0xa1", 0x5ec0n), await birth(token, "0xa2", 0x5ec1n)]
		const live = [a, b]
		const { src } = source(live)
		const announcements = src.announcements
		const reader = new BirthReader(src, [token], intake, () => {})
		expect((await leavesOf(reader))?.length).toBe(2)
		src.announcements = async (t, to) => (await announcements(t, to)).slice(1).map((f) => ({ ...f, at: { ...f.at, hash: "0x99" } }))
		const scan = await reader.leaves(AT)
		expect(sortLeaves(scan.leaves ?? [])).toEqual(sortLeaves([aspLeaf(a.event.label), aspLeaf(b.event.label)]))
		expect(scan.counts).toMatchObject({ births: 2, unresolved: 2, fresh: 0 })
	})
})

const sortLeaves = (xs: bigint[]) => [...xs].sort((x, y) => (x < y ? -1 : 1))

describe("a tick whose receipt reads fail", () => {
	it("starts at most the set number of reads, starts none after a failure, waits for those in flight, and returns no set", async () => {
		const births = await Promise.all(Array.from({ length: 12 }, (_, i) => birth(token, `0xa${i}`, 0x5ec0n + BigInt(i))))
		const { src } = source(births)
		const read = src.receipt
		let inFlight = 0
		let most = 0
		let started = 0
		let settled = 0
		src.receipt = async (t, h, pin) => {
			started++
			inFlight++
			most = Math.max(most, inFlight)
			await new Promise((r) => setTimeout(r, h === "0xa2" ? 1 : 20))
			inFlight--
			settled++
			if (h === "0xa2") throw new Error("node: 429")
			return read(t, h, pin)
		}
		const reader = new BirthReader(src, [token], intake, () => {}, { readConcurrency: 3 })
		const scan = await reader.leaves(AT)
		expect(most).toBe(3)
		expect(settled).toBe(started)
		expect(started).toBeLessThan(12)
		expect(scan.leaves).toBeNull()
		expect(scan.counts.pending).toBe(12 - started + 1)
		expect(String(scan.error)).toContain("429")
		// What it judged is kept: the next tick reads only what is still pending.
		src.receipt = read
		let reads = 0
		src.receipt = async (t, h, pin) => {
			reads++
			return read(t, h, pin)
		}
		expect((await reader.leaves(AT)).leaves).toHaveLength(12)
		expect(reads).toBe(12 - started + 1)
	})

	it("keeps nothing and moves no frontier when the node no longer holds the pin for the payment query", async () => {
		const a = await birth(token, "0xa1", 0x5ec0n)
		const { src } = source([a], PIN + 1)
		const reader = new BirthReader(src, [token], intake, () => {})
		await reader.leaves(AT)
		src.payments = async () => {
			throw new Error("Reference block 0x0b not found in the node. This might indicate a reorg has occurred.")
		}
		await expect(reader.leaves({ number: PIN + 1, hash: "0x0b" })).rejects.toThrow("Reference block")
		expect(reader.position?.frontier).toEqual(AT)
	})
})
