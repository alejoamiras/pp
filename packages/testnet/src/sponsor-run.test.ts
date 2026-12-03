import type { Address, Hash, Hex } from "viem"
import { describe, expect, it } from "vitest"
import { GuardError } from "./guards"
import type { TopUpJournal } from "./sponsor"
import { type ClaimSend, type ClaimState, type DepositSeen, mintsFor, type TopUpIo, topUp } from "./sponsor-run"

const TO: Hex = `0x${"2d".repeat(32)}`
const MINT = 1_000n
const word = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`
/** The fake's secret hash: `newSecret`'s secret n hashes to its hash n; a word at or past 2^32 stands for one past the field. */
const hashOf = (secret: Hex): Hex | undefined =>
	/^0x[0-9a-f]{64}$/.test(secret) && BigInt(secret) < 2n ** 32n ? word(Number(BigInt(secret)) + 1000) : undefined
const BIND = {
	chainId: 11155111,
	portal: "0x00000000000000000000000000000000000000aa" as Address,
	deployer: "0x00000000000000000000000000000000000000bb" as Address,
}

/**
 * A chain and a journal in memory; every send is logged in `sends`, and `crash` throws at the named step once.
 * Each poll of the L2 side moves the chain one step: a deposited message enters the tree, a consumed one
 * reaches a checkpoint, and a pending claim is mined.
 */
function fake(o: { balance?: bigint; allowance?: bigint; claiming?: boolean } = {}) {
	const s = {
		balance: o.balance ?? 0n,
		allowance: o.allowance ?? 0n,
		mined: 7,
		pending: 7,
		block: 100n,
		/** The finalized block and count, when the test holds them behind the head. */
		final: undefined as { block: bigint; mined: number } | undefined,
		events: [] as (DepositSeen & { block: bigint; secretHash: Hex })[],
		messages: new Map<Hex, ClaimState>(),
		/** Claims the node holds unmined, with the message each consumes. */
		pendingClaims: new Map<Hex, Hex>(),
		journal: undefined as TopUpJournal | undefined,
		archived: [] as string[],
		sends: [] as string[],
		/** The journal as it stood when each deposit was sent. */
		atDeposit: [] as (TopUpJournal | undefined)[],
		reports: [] as string[],
		crash: undefined as string | undefined,
		revertDeposit: false,
		/** A deposit that lands on chain while the run dies before it reads the receipt. */
		lostReceipt: false,
		claimOutcome: "checkpointed" as ClaimSend,
		/** A claim the node takes and has not mined when the send returns. */
		claimStaysPending: false,
		sponsorBroke: false,
		/** What each preflight was asked to cover. */
		preflights: [] as [Hex, bigint][],
		secrets: 0,
		polls: 0,
		pollLimit: 50,
	}
	const step = (name: string) => {
		if (s.crash !== name) return
		s.crash = undefined
		throw new Error(`crash at ${name}`)
	}
	const mine = () => {
		s.mined++
		s.pending = s.mined
		s.block++
	}
	const tick = () => {
		for (const e of s.events) if ((s.messages.get(e.key) ?? "missing") === "missing") s.messages.set(e.key, "found")
		for (const [k, v] of s.messages) if (v === "consuming") s.messages.set(k, "checkpointed")
		for (const [tx, key] of s.pendingClaims) {
			s.pendingClaims.delete(tx)
			s.messages.set(key, "checkpointed")
		}
	}
	const io: TopUpIo = {
		journal: {
			read: () => s.journal && structuredClone(s.journal),
			write: (j) => {
				s.journal = structuredClone(j)
			},
			archive: (tag) => {
				s.archived.push(tag)
				s.journal = undefined
				return `journal-${tag}.json`
			},
		},
		feeBalance: async () => s.balance,
		allowance: async () => s.allowance,
		async mint() {
			step("mint")
			s.sends.push("mint")
			s.balance += MINT
			mine()
			return word(s.sends.length) as Hash
		},
		async approve(amount) {
			s.sends.push("approve")
			s.allowance = amount
			mine()
			return word(s.sends.length) as Hash
		},
		nonces: async () => ({ block: s.block, mined: s.mined, pending: s.pending, final: s.final ?? { block: s.block, mined: s.mined } }),
		async newSecret() {
			s.secrets++
			return { secret: word(1000 + s.secrets), secretHash: word(2000 + s.secrets) }
		},
		secretHash: async (secret) => hashOf(secret),
		async deposit(j) {
			step("deposit")
			s.sends.push("deposit")
			s.atDeposit.push(s.journal && structuredClone(s.journal))
			expect(s.mined).toBe(j.depositNonce)
			const txHash = word(3000 + s.sends.length) as Hash
			mine()
			if (s.revertDeposit) return { txHash }
			const seen = { txHash, key: word(4000 + s.events.length), index: BigInt(s.events.length), block: s.block }
			s.events.push({ ...seen, secretHash: j.secretHash })
			if (s.lostReceipt) throw new Error("the run died before the receipt")
			return { txHash, seen }
		},
		async findDeposit(j, upTo) {
			const toBlock = upTo === "latest" ? s.block : upTo
			const e = s.events.find((x) => x.secretHash === j.secretHash && x.block >= BigInt(j.fromBlock) && x.block <= toBlock)
			return e && { txHash: e.txHash, key: e.key, index: e.index, block: e.block }
		},
		hasReceipt: async (txHash) => s.events.some((e) => e.txHash === txHash),
		report: (event) => {
			s.reports.push(event)
		},
		...(o.claiming !== false && {
			l2: {
				async preflight(to, amount) {
					s.preflights.push([to, amount])
					if (s.sponsorBroke) throw new GuardError("funds", "the SponsoredFPC holds no Fee Juice")
				},
				claimState: async (j) => s.messages.get(j.deposit?.key as Hex) ?? "missing",
				async claimPending(txHash) {
					if (!/^0x[0-9a-f]{64}$/.test(txHash)) throw new Error(`not a transaction hash: "${txHash}"`)
					return s.pendingClaims.has(txHash)
				},
				async pause() {
					if (++s.polls > s.pollLimit) return false
					tick()
					return true
				},
				async proveClaim(j) {
					step("prove")
					const key = j.deposit?.key as Hex
					if (s.messages.get(key) !== "found") throw new Error("no membership witness: the message is not in the tree")
					if (hashOf(j.secret) !== s.events.find((e) => e.key === key)?.secretHash)
						throw new Error("the secret does not open the message, so no claim of it can land")
					const txHash = word(5000 + s.sends.length)
					return {
						txHash,
						send: async () => {
							s.sends.push("claim")
							step("claim")
							if (s.claimStaysPending) {
								s.pendingClaims.set(txHash, key)
								return "unresolved" as const
							}
							if (s.claimOutcome === "checkpointed") s.messages.set(key, "checkpointed")
							return s.claimOutcome
						},
					}
				},
			},
		}),
	}
	return { s, io }
}

const REQ = { to: TO, mints: 3, mintAmount: MINT, fresh: false, bind: BIND }
const refusal = (p: Promise<unknown>) =>
	p.then(
		() => "resolved",
		(e: unknown) => (e instanceof GuardError ? e.guard : `error: ${(e as Error).message}`),
	)
const count = (sends: string[], what: string) => sends.filter((x) => x === what).length

type EditedRun = { at: string; stage: "prepared" | "deposited" | "landed"; crash?: string; fresh?: boolean; claiming?: boolean }

/**
 * Stops a top-up at `run`'s stage, changes its journal by `edit`, and reruns it: what the rerun threw, what it
 * sent and archived, and the journal's secret and hash as they would show in a message.
 */
async function rerunEdited(run: EditedRun, edit: Partial<TopUpJournal>) {
	const { s, io } = fake({ claiming: run.claiming })
	s.crash = run.crash
	const setup = await refusal(topUp(io, REQ))
	const stage = !s.journal?.deposit ? "prepared" : s.journal.claim?.landed ? "landed" : "deposited"
	expect([setup, stage], run.at).toEqual([run.crash ? `error: crash at ${run.crash}` : "resolved", run.stage])
	if (run.fresh) for (const k of s.messages.keys()) s.messages.set(k, "finalized")
	const j = { ...(s.journal as TopUpJournal), ...edit }
	s.journal = j
	const before = s.sends.length
	const e = await topUp(io, { ...REQ, fresh: run.fresh === true }).then(
		() => undefined,
		(x: unknown) => x,
	)
	return { e, sent: s.sends.slice(before), archived: s.archived, named: [j.secret.slice(2), j.secretHash.slice(2)] }
}

describe("a top-up", () => {
	it("mints only the shortfall, approves once, journals the secret and nonce before the deposit, then claims", async () => {
		const { s, io } = fake({ balance: 1_500n })
		expect(await topUp(io, REQ)).toBe(0)
		expect(s.sends).toEqual(["mint", "mint", "approve", "deposit", "claim"])
		expect(s.atDeposit[0]).toEqual({
			...BIND,
			to: TO,
			mints: 3,
			amount: "3000",
			secret: word(1001),
			secretHash: word(2001),
			depositNonce: 10,
			fromBlock: "39",
		})
		expect(s.journal?.claim?.landed).toBe(true)
		expect(s.reports).toEqual(["minted", "minted", "approved", "deposited", "claimed"])
		expect(s.preflights).toEqual([[TO, 3000n]])
	})

	it("after a landed claim, a rerun sends nothing and says so, and reopens a claim the node no longer shows consumed", async () => {
		const { s, io } = fake()
		await topUp(io, REQ)
		const sent = s.sends.length
		expect(await topUp(io, REQ)).toBe(0)
		// Another top-up typed without --new must not end as if done.
		expect([await refusal(topUp(io, { ...REQ, mints: 5 })), await refusal(topUp(io, { ...REQ, to: word(9) }))]).toEqual([
			"journal",
			"journal",
		])
		expect([s.sends.length - sent, s.reports.at(-1)]).toEqual([0, "already-claimed"])
		s.messages.set(s.journal?.deposit?.key as Hex, "found")
		s.crash = "prove"
		expect([await refusal(topUp(io, REQ)), s.journal?.claim?.landed]).toEqual(["error: crash at prove", false])
		expect(await topUp(io, REQ)).toBe(0)
		expect([count(s.sends, "claim"), count(s.sends, "deposit"), s.reports.slice(-2)]).toEqual([2, 1, ["claim-reopened", "claimed"]])
	})

	it("records a claim another sender landed without a hash, and claims it if a pruned block takes it away", async () => {
		const { s, io } = fake()
		s.crash = "prove"
		await refusal(topUp(io, REQ))
		const key = s.journal?.deposit?.key as Hex
		s.messages.set(key, "checkpointed")
		expect(await topUp(io, REQ)).toBe(0)
		expect([s.journal?.claim, s.reports.at(-1), count(s.sends, "claim")]).toEqual([{ landed: true }, "already-claimed", 0])
		s.messages.set(key, "found")
		expect(await topUp(io, REQ)).toBe(0)
		expect([count(s.sends, "claim"), s.journal?.claim?.landed]).toEqual([1, true])
	})

	it("after a landed deposit, a rerun never deposits again, whether the journal or only the chain holds it", async () => {
		for (const lost of [false, true]) {
			const { s, io } = fake()
			s.lostReceipt = lost
			if (!lost) s.crash = "prove"
			expect(await refusal(topUp(io, REQ))).toMatch(/^error: /)
			s.lostReceipt = false
			s.sponsorBroke = lost
			// A deposit that just landed is not final yet.
			s.final = { block: s.block - 1n, mined: s.mined - 1 }
			expect(await topUp(io, REQ)).toBe(0)
			expect(count(s.sends, "deposit"), `lost receipt: ${lost}`).toBe(1)
			expect(s.journal?.claim?.landed).toBe(true)
		}
	})

	it("a journaled deposit that never went out is sent again at its nonce with its secret", async () => {
		const { s, io } = fake()
		s.crash = "deposit"
		expect(await refusal(topUp(io, REQ))).toBe("error: crash at deposit")
		const prepared = structuredClone(s.journal)
		expect(await topUp(io, REQ)).toBe(0)
		expect([s.secrets, s.atDeposit[0]?.secret, s.atDeposit[0]?.depositNonce]).toEqual([1, word(1001), prepared?.depositNonce])
		expect(count(s.sends, "deposit")).toBe(1)
	})

	it("refuses a journal whose secret does not hash to its secret hash, prepared, deposited or landed, naming neither", async () => {
		const edits: Partial<TopUpJournal>[] = [{ secret: word(1999) }, { secretHash: word(2999) }, { secret: `0x${"f".repeat(64)}` }]
		const runs: EditedRun[] = [
			{ at: "prepared", stage: "prepared", crash: "deposit" },
			{ at: "deposited", stage: "deposited", crash: "prove" },
			{ at: "landed", stage: "landed" },
			{ at: "landed, --new once finalized", stage: "landed", fresh: true },
			{ at: "prepared, deposit-only", stage: "prepared", crash: "deposit", claiming: false },
		]
		for (const run of runs)
			for (const edit of edits) {
				const why = `${JSON.stringify(edit)}, ${run.at}`
				const { e, sent, archived, named } = await rerunEdited(run, edit)
				expect([e instanceof GuardError && e.guard, sent, archived], why).toEqual(["journal", [], []])
				for (const v of named) expect((e as Error).message, why).not.toContain(v)
			}
	})

	it("voids a journal whose nonce another send spent only once that is final, and deposits nothing", async () => {
		const { s, io } = fake()
		s.crash = "deposit"
		await refusal(topUp(io, REQ))
		s.mined++
		s.pending++
		s.final = { block: s.block - 1n, mined: s.mined - 1 }
		expect([await refusal(topUp(io, REQ)), s.archived, s.journal?.secret]).toEqual(["journal", [], word(1001)])
		s.final = undefined
		expect(await refusal(topUp(io, REQ))).toBe("journal")
		expect([s.archived, s.journal, s.sends.includes("deposit")]).toEqual([["void"], undefined, false])
		// A count below the journal's nonce (a reorganized chain) neither voids the journal nor sends past a gap.
		const low = fake()
		low.s.crash = "deposit"
		await refusal(topUp(low.io, REQ))
		low.s.mined--
		low.s.pending--
		expect([await refusal(topUp(low.io, REQ)), low.s.archived, low.s.sends.includes("deposit")]).toEqual(["journal", [], false])
	})

	it("records a deposit the finalized block shows when the head's read missed it, instead of voiding the journal", async () => {
		const { s, io } = fake()
		s.crash = "deposit"
		await refusal(topUp(io, REQ))
		const j = s.journal as TopUpJournal
		s.mined++
		s.pending++
		s.block++
		s.events.push({ txHash: word(3999) as Hash, key: word(4999), index: 0n, block: s.block, secretHash: j.secretHash })
		const find = io.findDeposit
		let reads = 0
		io.findDeposit = async (jj, upTo) => (++reads === 1 ? undefined : find(jj, upTo))
		expect(await topUp(io, REQ)).toBe(0)
		expect([s.archived, s.sends.includes("deposit"), s.journal?.deposit?.key, s.journal?.claim?.landed]).toEqual([
			[],
			false,
			word(4999),
			true,
		])
	})

	it("refuses to send while the deployer has transactions waiting, before minting and before the deposit", async () => {
		const { s, io } = fake()
		s.pending = s.mined + 1
		expect(await refusal(topUp(io, REQ))).toBe("funds")
		expect(s.sends).toEqual([])
		const late = fake()
		const nonces = late.io.nonces
		let reads = 0
		late.io.nonces = async () => ({ ...(await nonces()), ...(++reads === 2 && { pending: late.s.mined + 1 }) })
		expect(await refusal(topUp(late.io, REQ))).toBe("funds")
		expect([late.s.sends.includes("deposit"), late.s.journal]).toEqual([false, undefined])
	})

	it("sends nothing when the claim could not be paid for, and nothing it cannot hold", async () => {
		const { s, io } = fake()
		s.sponsorBroke = true
		expect([await refusal(topUp(io, REQ)), s.sends, s.journal]).toEqual(["funds", [], undefined])
		const big = fake()
		expect(await refusal(topUp(big.io, { ...REQ, mints: 1, mintAmount: 2n ** 128n }))).toBe("argv")
		expect(big.s.sends).toEqual([])
	})

	it("refuses a deposit the deployer cannot cover once the mints and the approval are done", async () => {
		const { s, io } = fake()
		const approve = io.approve
		io.approve = async (amount) => approve(amount - 1n)
		expect(await refusal(topUp(io, REQ))).toBe("funds")
		expect(s.sends.includes("deposit")).toBe(false)
	})

	it("keeps a reverted deposit's journal, claims nothing, and voids it only once its nonce is spent at a finalized block", async () => {
		const { s, io } = fake()
		s.revertDeposit = true
		expect(await refusal(topUp(io, REQ))).toMatch(/^error: the deposit .* reverted/)
		expect([s.archived, s.journal?.secret, s.sends.includes("claim")]).toEqual([[], word(1001), false])
		s.final = { block: s.block - 1n, mined: s.mined - 1 }
		expect([await refusal(topUp(io, REQ)), s.archived]).toEqual(["journal", []])
		s.final = undefined
		expect([await refusal(topUp(io, REQ)), s.archived, count(s.sends, "deposit")]).toEqual(["journal", ["void"], 1])
	})

	it("follows a deposit a reorganization moved to another index and key", async () => {
		const { s, io } = fake()
		s.crash = "prove"
		await refusal(topUp(io, REQ))
		const was = s.journal?.deposit?.key as Hex
		s.messages.delete(was)
		s.events[0] = { ...(s.events[0] as (typeof s.events)[0]), key: word(4999), index: 5n }
		expect(await topUp(io, REQ)).toBe(0)
		expect([s.journal?.deposit, s.reports.includes("deposit-moved"), s.messages.get(was)]).toEqual([
			{ txHash: s.events[0]?.txHash, key: word(4999), index: "5", block: s.events[0]?.block.toString() },
			true,
			undefined,
		])
		// Re-included at the same index and key in a later block, it is recorded at that block.
		const b = fake()
		b.s.crash = "prove"
		await refusal(topUp(b.io, REQ))
		b.s.messages.delete(b.s.journal?.deposit?.key as Hex)
		b.s.block++
		b.s.events[0] = { ...(b.s.events[0] as (typeof b.s.events)[0]), block: b.s.block }
		expect(await topUp(b.io, REQ)).toBe(0)
		expect([b.s.journal?.deposit?.block, b.s.reports.includes("deposit-moved")]).toEqual([b.s.block.toString(), true])
	})

	it("drops a deposit that left the chain with its nonce free, and a rerun sends it again at that nonce with its secret", async () => {
		for (const claiming of [true, false]) {
			const { s, io } = fake({ claiming })
			if (claiming) s.crash = "prove"
			await refusal(topUp(io, REQ))
			const nonce = s.journal?.depositNonce
			const gone = s.events.pop() as (typeof s.events)[0]
			s.messages.delete(gone.key)
			s.mined--
			s.pending--
			expect([await refusal(topUp(io, REQ)), s.journal?.deposit, s.journal?.secret], `claiming: ${claiming}`).toEqual([
				"journal",
				undefined,
				word(1001),
			])
			expect(await topUp(io, REQ)).toBe(0)
			expect([count(s.sends, "deposit"), s.secrets, s.atDeposit[1]?.depositNonce, s.journal?.deposit?.txHash]).toEqual([
				2,
				1,
				nonce,
				s.events[0]?.txHash,
			])
		}
	})

	it("keeps its deposit when one read answers below the deposit's block, or misses it while the receipt is still served", async () => {
		for (const lag of ["head", "logs"] as const) {
			const { s, io } = fake()
			const [deposit, find, nonces] = [io.deposit, io.findDeposit, io.nonces]
			let armed = false
			io.deposit = async (j) => {
				const sent = await deposit(j)
				armed = true
				return sent
			}
			io.findDeposit = async (j, upTo) => (armed && upTo === "latest" ? undefined : find(j, upTo))
			// An endpoint below the deposit's block serves no receipt for it either.
			if (lag === "head") io.hasReceipt = async () => false
			io.nonces = async () => {
				const n = await nonces()
				if (!armed) return n
				armed = false
				return { ...n, mined: n.mined - 1, block: lag === "head" ? n.block - 1n : n.block }
			}
			expect(await topUp(io, REQ), lag).toBe(0)
			expect([count(s.sends, "deposit"), s.journal?.deposit?.txHash, s.journal?.claim?.landed], lag).toEqual([
				1,
				s.events[0]?.txHash,
				true,
			])
		}
	})

	it("lands a claim only at a checkpoint, and waits on one its node still holds instead of sending another", async () => {
		const { s, io } = fake()
		s.crash = "claim"
		await refusal(topUp(io, REQ))
		s.messages.set(s.journal?.deposit?.key as Hex, "consuming")
		const polls = s.polls
		expect(await topUp(io, REQ)).toBe(0)
		expect([count(s.sends, "claim"), s.journal?.claim?.landed, s.polls - polls]).toEqual([1, true, 1])
		const p = fake()
		p.s.claimStaysPending = true
		expect(await refusal(topUp(p.io, REQ))).toMatch(/ended unresolved/)
		p.s.claimStaysPending = false
		expect(await topUp(p.io, REQ)).toBe(0)
		expect([count(p.s.sends, "claim"), p.s.journal?.claim?.landed]).toEqual([1, true])
	})

	it("resends a claim that ended unresolved and left the node, and stops waiting at the poll limit", async () => {
		const { s, io } = fake()
		s.claimOutcome = "unresolved"
		expect(await refusal(topUp(io, REQ))).toMatch(/ended unresolved/)
		s.claimOutcome = "checkpointed"
		expect(await topUp(io, REQ)).toBe(0)
		expect(count(s.sends, "claim")).toBe(2)
		const w = fake()
		w.s.crash = "prove"
		await refusal(topUp(w.io, REQ))
		w.s.messages.set(w.s.journal?.deposit?.key as Hex, "consuming")
		w.s.pollLimit = 0
		expect(await refusal(topUp(w.io, REQ))).toMatch(/still consuming/)
	})

	it("holds a journal to its chain, portal, deployer, recipient and mints, and starts another only with --new after a finalized claim", async () => {
		const { s, io } = fake()
		s.crash = "prove"
		await refusal(topUp(io, REQ))
		for (const other of [
			{ fresh: true },
			{ mints: 4 },
			{ to: word(9) },
			{ bind: { ...BIND, chainId: 1 } },
			{ bind: { ...BIND, portal: "0x00000000000000000000000000000000000000cc" as Address } },
			{ bind: { ...BIND, deployer: "0x00000000000000000000000000000000000000cc" as Address } },
		])
			expect(await refusal(topUp(io, { ...REQ, ...other })), JSON.stringify(other)).toBe("journal")
		await topUp(io, REQ)
		expect(await refusal(topUp(io, { ...REQ, bind: { ...BIND, chainId: 1 } }))).toBe("journal")
		// A claim below finality can still be taken away, and a run with no claim side cannot tell.
		const { l2: _, ...depositOnly } = io
		const key = s.journal?.deposit?.key as Hex
		const early = []
		for (const state of ["checkpointed", "proven"] as const) {
			s.messages.set(key, state)
			early.push(await refusal(topUp(io, { ...REQ, fresh: true })))
		}
		expect([...early, await refusal(topUp(depositOnly, { ...REQ, fresh: true }))]).toEqual(["journal", "journal", "journal"])
		s.messages.set(key, "finalized")
		expect(await topUp(io, { ...REQ, fresh: true })).toBe(0)
		expect([s.archived, count(s.sends, "deposit")]).toEqual([["claimed"], 2])
	})

	it("without a claim side stops at the deposit, and a rerun deposits nothing more", async () => {
		const { s, io } = fake({ claiming: false })
		expect(await topUp(io, REQ)).toBe(0)
		expect(await topUp(io, REQ)).toBe(0)
		expect([count(s.sends, "deposit"), s.reports.at(-1)]).toEqual([1, "claim-pending"])
	})
})

describe("mintsFor", () => {
	it("rounds the shortfall up to whole mints, and needs none when the balance covers the amount", () => {
		expect([mintsFor(3000n, 0n, MINT), mintsFor(3000n, 1n, MINT), mintsFor(3000n, 2000n, MINT), mintsFor(3000n, 3000n, MINT)]).toEqual([
			3, 3, 1, 0,
		])
	})
})
