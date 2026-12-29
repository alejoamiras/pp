import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { TxExecutionResult } from "@aztec-labs/aztec.js/tx"
import { ARCHIVE_HEIGHT, DomainSeparator } from "@aztec-labs/constants"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { computeRootFromSiblingPath, MembershipWitness } from "@aztec-labs/foundation/trees"
import { FunctionSelector } from "@aztec-labs/stdlib/abi"
import { RevertCode } from "@aztec-labs/stdlib/avm"
import { BlockHash } from "@aztec-labs/stdlib/block"
import { computeLogTag, computeMerkleHash } from "@aztec-labs/stdlib/hash"
import { PublicLog } from "@aztec-labs/stdlib/logs"
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees"
import { BlockHeader, computeTxEffectMembershipWitness, TxEffect, TxHash } from "@aztec-labs/stdlib/tx"
import { labelledTokenArtifact } from "@pp/labelled-token"
import { describe, expect, it } from "vitest"
import { errorText } from "../error-text"
import { eventMeta } from "./events"
import { liveBirthSource } from "./live"
import { PAYMENT_WINDOW } from "./pages"

const token = AztecAddress.fromBigIntUnsafe(0x7001n)
const owner = AztecAddress.fromBigIntUnsafe(0x0a11cen)
const txHash = `0x${"0a".repeat(32)}`
const PIN = { number: 10, hash: `0x${"10".repeat(32)}` }

const sourceOver = (o: { wallet?: unknown; node?: unknown; blockHash?: (n: number) => Promise<string> }) =>
	liveBirthSource({
		wallet: (o.wallet ?? {}) as never,
		node: (o.node ?? {}) as never,
		intake: owner,
		artifact: labelledTokenArtifact,
		syncedBlock: async () => 7,
		blockHash: o.blockHash ?? (async () => "0x07"),
	})

const tagOf = async (event: string) =>
	computeLogTag((await eventMeta(labelledTokenArtifact, event)).eventSelector.toField(), DomainSeparator.EVENT_LOG_TAG)

const EPH_X = 0xe9n

/** A token log of `RequestPaid { commitment, payer, amount, eph_x, intake }`, as the token writes it. */
async function paidLog(from: AztecAddress, commitment: bigint, amount: bigint) {
	return new PublicLog(from, [
		await tagOf("RequestPaid"),
		new Fr(commitment),
		owner.toField(),
		new Fr(amount),
		new Fr(EPH_X),
		owner.toField(),
	])
}

/** A `ShieldDebited { birth_id, owner, amount }` log. */
async function debitLog(from: AztecAddress, birthId: bigint, amount: bigint) {
	return new PublicLog(from, [await tagOf("ShieldDebited"), new Fr(birthId), owner.toField(), new Fr(amount)])
}

const effectOf = (hash: TxHash, nullifiers: bigint[], logs: PublicLog[] = [], code = RevertCode.OK) =>
	new TxEffect(
		code,
		hash,
		new Fr(1n),
		[],
		nullifiers.map((n) => new Fr(n)),
		[],
		[],
		[],
		logs,
		[],
	)

const metadata = (block: number) => ({
	txHash: { toString: () => txHash },
	l2BlockNumber: block,
	l2BlockHash: { toString: () => `0x0${block}` },
})

describe("liveBirthSource", () => {
	it("reads announcements through the given block with the block the PXE found each in", async () => {
		const asked: { toBlock?: unknown; scopes?: unknown }[] = []
		const wallet = {
			getPrivateEvents: async (_meta: unknown, filter: { toBlock: unknown; scopes: unknown }) => {
				asked.push(filter)
				return [{ event: { label: 1n }, metadata: metadata(7) }]
			},
		}
		const src = await sourceOver({ wallet })
		expect(await src.announcements(token, 9)).toEqual([{ event: { label: 1n }, txHash, at: { block: 7, hash: "0x07" } }])
		// The wallet's bound is exclusive.
		expect(asked.map((f) => [Number(f.toBlock), f.scopes])).toEqual([[10, [owner]]])
	})

	it("maps a receipt's outcome, block, nullifiers and its own token's logs, debits included, and marks a status that disagrees", async () => {
		const hash = TxHash.fromString(txHash)
		const stranger = AztecAddress.fromBigIntUnsafe(0x0e02n)
		const logs = [
			await paidLog(token, 0xc1n, 30n),
			await debitLog(token, 0xb1n, 40n),
			// The same tags from another contract.
			await paidLog(stranger, 0xc3n, 50n),
			await debitLog(stranger, 0xb3n, 60n),
		]
		const receipts: Record<string, unknown>[] = [
			// No block hash: anchoring refuses before it reads any witness.
			{ executionResult: TxExecutionResult.SUCCESS, blockNumber: 7, txEffect: effectOf(hash, [0x5n], logs) },
			{ executionResult: TxExecutionResult.REVERTED, blockNumber: 7, txEffect: effectOf(hash, [0x6n], [], RevertCode.REVERTED) },
			{ executionResult: TxExecutionResult.SUCCESS, blockNumber: 7, txEffect: effectOf(hash, [0x6n], [], RevertCode.REVERTED) },
			{},
		]
		const options: unknown[] = []
		const getTxReceipt = async (_hash: unknown, o: unknown) => {
			options.push(o)
			return receipts.shift()
		}
		const src = await sourceOver({ node: { getTxReceipt } })
		const first = await src.receipt(token, txHash, PIN)
		expect(first).toMatchObject({ success: true, consistent: true, block: 7, nullifiers: [0x5n], anchored: "not_ancestor" })
		expect(first.paid.map((p) => [p.commitment, p.amount, p.ephX, p.intake.toString()])).toEqual([
			[0xc1n, 30n, EPH_X, owner.toString()],
		])
		expect(first.debits.map((d) => [d.birthId, d.owner.toString(), d.amount])).toEqual([[0xb1n, owner.toString(), 40n]])
		expect(await src.receipt(token, txHash, PIN)).toMatchObject({ success: false, consistent: true })
		expect(await src.receipt(token, txHash, PIN)).toMatchObject({ success: false, consistent: false })
		// Not yet in a block, and no effect read.
		expect(await src.receipt(token, txHash, PIN)).toEqual({
			success: false,
			consistent: true,
			block: Number.POSITIVE_INFINITY,
			nullifiers: [],
			paid: [],
			debits: [],
			anchored: "not_ancestor",
		})
		expect(options).toEqual(Array(4).fill({ includeTxEffect: true }))
	})

	it("derives a request's label only through the token's request_label_of, run by the PXE as the intake, and refuses a zero", async () => {
		const asked: { to: string; selector: string; args: bigint[]; scopes: unknown }[] = []
		const answers = [0x1abe1n, 0n]
		const wallet = {
			executeUtility: async (
				call: { to: AztecAddress; selector: { toString(): string }; args: Fr[] },
				o: { scopes: AztecAddress[] },
			) => {
				asked.push({
					to: call.to.toString(),
					selector: call.selector.toString(),
					args: call.args.map((a) => a.toBigInt()),
					scopes: o.scopes,
				})
				return { result: [new Fr(answers.shift() ?? 0n)], offchainEffects: [] }
			},
		}
		// A node that would hand out a forged answer if anything asked it for one.
		const forging = new Proxy({}, { get: (_, method) => () => Promise.reject(new Error(`node.${String(method)} was read`)) })
		const src = await sourceOver({ wallet, node: forging })
		expect(await src.requestLabel(token, EPH_X)).toBe(0x1abe1n)
		await expect(src.requestLabel(token, EPH_X)).rejects.toThrow("request_label_of returned no label")
		const fn = labelledTokenArtifact.functions.find((f) => f.name === "request_label_of")
		if (!fn) throw new Error("the token artifact has no request_label_of")
		const selector = (await FunctionSelector.fromNameAndParameters(fn.name, fn.parameters)).toString()
		expect(asked).toEqual(Array(2).fill({ to: token.toString(), selector, args: [owner.toBigInt(), EPH_X], scopes: [owner] }))
	})

	it("pages the token's RequestPaid events over the range, every page anchored at the pin's hash", async () => {
		const tag = await tagOf("RequestPaid")
		const log = (i: number) => ({
			logData: [tag, new Fr(BigInt(i)), owner.toField(), new Fr(2n), new Fr(EPH_X), owner.toField()],
			blockNumber: BlockNumber(6),
			blockHash: BlockHash.random(),
			txHash: TxHash.fromString(txHash),
			txIndexWithinBlock: 0,
			logIndexWithinTx: i,
		})
		// Two full pages of one transaction: only the log index moves the cursor.
		const pages = [0, 20].map((from) => Array.from({ length: 20 }, (_, i) => log(from + i)))
		pages.push([log(40)], [])
		const queries: Record<string, unknown>[] = []
		const getPublicLogsByTags = async (q: Record<string, unknown>) => {
			queries.push(q)
			return [pages.shift()]
		}
		const src = await sourceOver({ node: { getPublicLogsByTags } })
		const { payments, through } = await src.payments(token, 4, PIN)
		expect(through).toBe(PIN.number)
		expect(payments).toHaveLength(41)
		expect(payments[40]).toEqual({ commitment: 40n, payer: owner, amount: 2n, ephX: EPH_X, intake: owner, txHash, block: 6 })
		for (const q of queries) {
			const ref = q.referenceBlock as { number: number; hash: BlockHash }
			expect([Number(ref.number), ref.hash.toString(), Number(q.fromBlock), Number(q.toBlock)]).toEqual([10, PIN.hash, 4, 11])
			expect((q.contractAddress as AztecAddress).equals(token)).toBe(true)
		}
		const cursors = queries.map((q) => (q.tags as { afterLog?: { toString(): string } }[])[0]?.afterLog?.toString())
		expect(cursors).toEqual([undefined, "6-0-19", "6-0-39", "6-0-40"])
	})

	describe("a scan's pages", () => {
		const fullPage = async (block: (i: number) => number) => {
			const tag = await tagOf("RequestPaid")
			return Array.from({ length: 20 }, (_, i) => ({
				logData: [tag, new Fr(BigInt(i)), owner.toField(), new Fr(2n), new Fr(EPH_X), owner.toField()],
				blockNumber: BlockNumber(block(i)),
				blockHash: BlockHash.random(),
				txHash: TxHash.fromString(txHash),
				txIndexWithinBlock: 0,
				logIndexWithinTx: i,
			}))
		}
		const scan = (next: (read: number) => Promise<unknown[]>) => {
			let read = 0
			return sourceOver({ node: { getPublicLogsByTags: async () => [await next(++read)] } }).then((src) =>
				src.payments(token, 4, PIN),
			)
		}

		it("refuses a full page that ends where the one before ended, or outside the scan", async () => {
			const same = await fullPage(() => 6)
			await expect(scan(async () => same)).rejects.toThrow(/^node: a page of payments is out of order$/)
			const past = await fullPage((i) => (i === 19 ? PIN.number + 1 : 6))
			await expect(scan(async () => past)).rejects.toThrow(/^node: a page of payments is outside the scan$/)
			const before = await fullPage(() => 3)
			await expect(scan(async () => before)).rejects.toThrow(/^node: a page of payments is outside the scan$/)
		})

		it("refuses an answer without its page, and a short page out of order or outside the scan", async () => {
			for (const answer of [[], null, [null]]) {
				const none = await sourceOver({ node: { getPublicLogsByTags: async () => answer } })
				await expect(none.payments(token, 4, PIN)).rejects.toThrow(/^node: no page of payments in the answer$/)
			}
			const page = await fullPage(() => 6)
			const repeated = [page[0], page[0]]
			await expect(scan(async () => repeated)).rejects.toThrow(/^node: a page of payments is out of order$/)
			const beyond = [page[0], { ...page[1], blockNumber: BlockNumber(PIN.number + 1) }]
			await expect(scan(async () => beyond)).rejects.toThrow(/^node: a page of payments is outside the scan$/)
			// A short page after a full one that repeats the full page's last log.
			const overlap = async (read: number) => (read === 1 ? page : [page[19]])
			await expect(scan(overlap)).rejects.toThrow(/^node: a page of payments is out of order$/)
		})

		it("reads on past a short page until an empty one at the node's own page size, so a node with other pages loses nothing", async () => {
			const page = await fullPage(() => 6)
			const more = page.map((l) => ({ ...l, logIndexWithinTx: l.logIndexWithinTx + 20 }))
			// A node that serves at most 7 a page, then one that serves 40.
			const smaller = [page.slice(0, 7), page.slice(7, 14), page.slice(14), []]
			const asked: unknown[] = []
			const getPublicLogsByTags = async (q: Record<string, unknown>) => {
				asked.push("limitPerTag" in q)
				return [smaller.shift()]
			}
			const src = await sourceOver({ node: { getPublicLogsByTags } })
			expect((await src.payments(token, 4, PIN)).payments.map((p) => p.commitment)).toEqual(page.map((_, i) => BigInt(i)))
			expect(asked).toEqual([false, false, false, false])
			const larger = [[...page, ...more], []]
			const big = await sourceOver({ node: { getPublicLogsByTags: async () => [larger.shift()] } })
			expect((await big.payments(token, 4, PIN)).payments).toHaveLength(40)
		})

		it("ends a scan of one block, the pin, at an empty page after a full one", async () => {
			const atPin = await fullPage(() => PIN.number)
			const src = await sourceOver({ node: { getPublicLogsByTags: async () => [atPin.splice(0)] } })
			expect((await src.payments(token, PIN.number, PIN)).payments).toHaveLength(20)
		})

		// The page that fills the window holds `split` logs of the open block and the rest of the next; `pages - 1`
		// pages come before it.
		it.each([
			["straddles two blocks", 6, 7, 10],
			["opens the pin's own block", 9, PIN.number, 0],
		])("ends a window at the last whole block when the page that fills it %s", async (_, open, next, split) => {
			const page = await fullPage(() => open)
			const pages = PAYMENT_WINDOW / page.length
			const at = (read: number) =>
				page.map((l, i) => ({ ...l, txIndexWithinBlock: read, blockNumber: BlockNumber(read < pages || i < split ? open : next) }))
			const window = await scan(async (read) => at(read))
			expect([window.through, window.payments.length]).toEqual([next - 1, PAYMENT_WINDOW - page.length + split])
			expect(window.payments.every((p) => p.block < next)).toBe(true)
		})

		// A one-log page, so no order check sees the log.
		it("refuses a page whose first log names no whole block", async () => {
			const [log] = await fullPage(() => 6)
			for (const blockNumber of [Number.NaN, 6.5]) {
				const odd = async (read: number) => (read === 1 ? [{ ...log, blockNumber }] : [])
				await expect(scan(odd)).rejects.toThrow(/^node: a page of payments is outside the scan$/)
			}
		})

		it(`ends a window at the last block it read whole once it holds ${PAYMENT_WINDOW} payments, and refuses a block holding that many`, async () => {
			const page = await fullPage(() => 6)
			const pages = PAYMENT_WINDOW / page.length
			// Each page advances by one transaction; the page that fills the window opens block 7.
			const advancing = (read: number) =>
				page.map((l) => ({ ...l, txIndexWithinBlock: read, blockNumber: BlockNumber(read < pages ? 6 : 7) }))
			let reads = 0
			const full = await scan(async (read) => {
				reads = read
				return advancing(read)
			})
			expect([full.through, full.payments.length, reads]).toEqual([6, PAYMENT_WINDOW - page.length, pages])
			const short = await scan(async (read) => (read < pages ? advancing(read) : []))
			expect([short.through, short.payments.length]).toEqual([PIN.number, PAYMENT_WINDOW - page.length])
			const oneBlock = async (read: number) => page.map((l) => ({ ...l, txIndexWithinBlock: read }))
			await expect(scan(oneBlock)).rejects.toThrow(/^node: block 6 holds 100000 payments or more$/)
		})
	})

	it("passes on the node's refusal of a pin it no longer holds", async () => {
		const gone = "Reference block 0x10 not found in the node. This might indicate a reorg has occurred."
		const src = await sourceOver({ node: { getPublicLogsByTags: async () => Promise.reject(new Error(gone)) } })
		await expect(src.payments(token, 4, PIN)).rejects.toThrow(gone)
	})

	it("anchors a receipt, and proves a block an ancestor, only through the pin's archive and headers that hash to their blocks", async () => {
		const [hash, otherHash] = [TxHash.random(), TxHash.random()]
		const effect = effectOf(hash, [0x5n], [await paidLog(token, 0xc1n, 30n)])
		const other = effectOf(otherHash, [0x9n])
		const inFive = await computeTxEffectMembershipWitness([effect, other], 0)
		const five = BlockHeader.random({ blockNumber: BlockNumber(5), txEffectsTreeRoot: inFive.root })
		const fiveHash = await five.hash()
		const siblings = Array.from({ length: ARCHIVE_HEIGHT }, () => Fr.random())
		const merkle = async (l: Buffer, r: Buffer) => (await computeMerkleHash(Fr.fromBuffer(l), Fr.fromBuffer(r))).toBuffer()
		const archive = Fr.fromBuffer(
			await computeRootFromSiblingPath(
				fiveHash.toBuffer(),
				siblings.map((s) => s.toBuffer()),
				5,
				merkle,
			),
		)
		const atTen = effectOf(otherHash, [0x7n])
		const inTen = await computeTxEffectMembershipWitness([atTen], 0)
		const ten = BlockHeader.random({
			blockNumber: BlockNumber(10),
			lastArchive: new AppendOnlyTreeSnapshot(archive, 10 as never),
			txEffectsTreeRoot: inTen.root,
		})
		const pin = { number: 10, hash: (await ten.hash()).toString() }

		const headers = new Map<string, BlockHeader>([
			[fiveHash.toString(), five],
			[pin.hash, ten],
		])
		let witness: MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined = new MembershipWitness(ARCHIVE_HEIGHT, 5n, siblings as never)
		const reads: string[] = []
		let down: Error | undefined
		const chain = (r: Record<string, unknown>) => ({
			getTxReceipt: async () => ({
				executionResult: TxExecutionResult.SUCCESS,
				txHash: hash,
				blockNumber: 5,
				blockHash: fiveHash,
				...r,
			}),
			getBlockData: async ({ hash: h }: { hash: BlockHash }) => {
				reads.push("header")
				if (down) throw down
				const header = headers.get(h.toString())
				return header && { header }
			},
			getBlockHashMembershipWitness: async (_: unknown, h: BlockHash) => {
				reads.push("archive")
				return h.equals(fiveHash) ? witness : undefined
			},
			getTxEffectMembershipWitness: async (h: TxHash) => {
				reads.push("effect")
				return h.equals(hash) ? { blockNumber: 5, ...inFive } : { blockNumber: 10, ...inTen }
			},
		})
		const anchored = async (r: Record<string, unknown>, asked = hash) =>
			(await (await sourceOver({ node: chain(r) })).receipt(token, asked.toString(), pin)).anchored
		const five_ = { number: 5, hash: fiveHash.toString() }
		const ancestor = async (block = five_, reports = "0x05") =>
			(await sourceOver({ node: chain({}), blockHash: async () => reports })).isAncestor(pin, block)

		expect(await anchored({ txEffect: effect })).toBe("ok")
		expect(await ancestor()).toBe(true)
		// A block of that hash at another height is not that block.
		expect(await ancestor({ ...five_, number: 4 })).toBe(false)
		// At the pin itself, which is not in its own `lastArchive`.
		const atPin = { txHash: otherHash, txEffect: atTen, blockNumber: 10, blockHash: BlockHash.fromString(pin.hash) }
		expect(await anchored(atPin, otherHash)).toBe("ok")
		// An effect the block does not hold, or another tx's effect from the same block.
		expect(await anchored({ txEffect: effectOf(hash, [0x5n, 0x6n], effect.publicLogs) })).toBe("not_in_block")
		expect(await anchored({ txEffect: other })).toBe("not_in_block")
		// A header that does not hash to the block's hash: anchoring refuses, and an archive proof without a header throws.
		headers.set(fiveHash.toString(), BlockHeader.random({ blockNumber: BlockNumber(5), txEffectsTreeRoot: inFive.root }))
		expect(await anchored({ txEffect: effect })).toBe("not_ancestor")
		await expect(ancestor()).rejects.toThrow("without a header")
		headers.set(fiveHash.toString(), five)
		// A witness that does not fold to the pin's archive proves nothing: the block the node reports now decides.
		witness = new MembershipWitness(ARCHIVE_HEIGHT, 5n, [Fr.random(), ...siblings.slice(1)] as never)
		expect(await anchored({ txEffect: effect })).toBe("not_ancestor")
		expect(await ancestor(five_, "0x55")).toBe(false)
		await expect(ancestor(five_, fiveHash.toString())).rejects.toThrow("no archive witness")
		witness = undefined
		expect(await ancestor(five_, "0x55")).toBe(false)
		// Above the pin: nothing to prove, and no witness read.
		reads.length = 0
		expect(await anchored({ txEffect: effect, blockNumber: 11 })).toBe("not_ancestor")
		expect(reads).toEqual([])
		// A pin the node has no header for refuses both reads, in words safe to log whole; a failure of the node's own
		// keeps its words out of the log.
		headers.delete(pin.hash)
		const logged = () => Promise.all([anchored({ txEffect: effect }), ancestor()].map((p) => p.then(String, errorText)))
		expect(await logged()).toEqual(["node: no header for the pinned block 10", "node: no header for the pinned block 10"])
		down = new Error("https://user:key@node.example/rpc")
		expect(await logged()).toEqual(["client Error", "client Error"])
	})
})
