import type { Hash, Hex } from "viem"
import { describe, expect, it } from "vitest"
import { GuardError } from "./guards"
import type { TopUpJournal } from "./sponsor"
import { type ClaimSend, type ClaimState, type DepositSeen, mintsFor, type TopUpIo, topUp } from "./sponsor-run"

const TO: Hex = `0x${"2d".repeat(32)}`
const MINT = 1_000n
const word = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`

/** A chain and a journal in memory; every send is logged in `sends`, and `crash` throws at the named step once. */
function fake(o: { balance?: bigint; allowance?: bigint; claiming?: boolean } = {}) {
	const s = {
		balance: o.balance ?? 0n,
		allowance: o.allowance ?? 0n,
		mined: 7,
		pending: 7,
		block: 100n,
		events: [] as (DepositSeen & { block: bigint; secretHash: Hex })[],
		messages: new Map<Hex, ClaimState>(),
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
		secrets: 0,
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
		nonces: async () => ({ block: s.block, mined: s.mined, pending: s.pending }),
		async newSecret() {
			s.secrets++
			return { secret: word(1000 + s.secrets), secretHash: word(2000 + s.secrets) }
		},
		async deposit(j) {
			step("deposit")
			s.sends.push("deposit")
			s.atDeposit.push(s.journal && structuredClone(s.journal))
			expect(s.mined).toBe(j.depositNonce)
			const txHash = word(3000 + s.sends.length) as Hash
			mine()
			if (s.revertDeposit) return { txHash }
			const seen = { txHash, key: word(4000 + s.events.length), index: BigInt(s.events.length) }
			s.events.push({ ...seen, block: s.block, secretHash: j.secretHash })
			s.messages.set(seen.key, "missing")
			if (s.lostReceipt) throw new Error("the run died before the receipt")
			return { txHash, seen }
		},
		async findDeposit(j, toBlock) {
			const e = s.events.find((x) => x.secretHash === j.secretHash && x.block >= BigInt(j.fromBlock) && x.block <= toBlock)
			return e && { txHash: e.txHash, key: e.key, index: e.index }
		},
		report: (event) => {
			s.reports.push(event)
		},
		...(o.claiming !== false && {
			l2: {
				claimState: async (j) => s.messages.get(j.deposit?.key as Hex) ?? "missing",
				async waitClaimable(j) {
					const key = j.deposit?.key as Hex
					if (s.messages.get(key) === "missing") s.messages.set(key, "found")
					return s.messages.get(key) as "found" | "nullified"
				},
				async proveClaim(j) {
					step("prove")
					if (s.messages.get(j.deposit?.key as Hex) !== "found")
						throw new Error("no membership witness: the message is not in the tree")
					return {
						txHash: word(5000 + s.sends.length),
						send: async () => {
							s.sends.push("claim")
							step("claim")
							if (s.claimOutcome === "checkpointed") s.messages.set(j.deposit?.key as Hex, "nullified")
							return s.claimOutcome
						},
					}
				},
			},
		}),
	}
	return { s, io }
}

const REQ = { to: TO, mints: 3, mintAmount: MINT, fresh: false }
const refusal = (p: Promise<unknown>) =>
	p.then(
		() => "resolved",
		(e: unknown) => (e instanceof GuardError ? e.guard : `error: ${(e as Error).message}`),
	)

describe("a top-up", () => {
	it("mints only the shortfall, approves once, journals the secret and nonce before the deposit, then claims", async () => {
		const { s, io } = fake({ balance: 1_500n })
		expect(await topUp(io, REQ)).toBe(0)
		expect(s.sends).toEqual(["mint", "mint", "approve", "deposit", "claim"])
		expect(s.atDeposit[0]).toMatchObject({ to: TO, amount: "3000", secretHash: word(2001), depositNonce: 10, fromBlock: "103" })
		expect(s.atDeposit[0]?.deposit).toBeUndefined()
		expect(s.journal?.claim?.landed).toBe(true)
		expect(s.reports).toEqual(["minted", "minted", "approved", "deposited", "claimed"])
	})

	it("after a landed claim, a rerun sends nothing and says so", async () => {
		const { s, io } = fake()
		await topUp(io, REQ)
		const sent = s.sends.length
		expect(await topUp(io, REQ)).toBe(0)
		expect(await topUp(io, { ...REQ, mints: 5 })).toBe(0)
		expect([s.sends.length - sent, s.reports.slice(-2)]).toEqual([0, ["already-claimed", "already-claimed"]])
	})

	it("after a landed deposit, a rerun never deposits again, whether the journal or only the chain holds it", async () => {
		for (const lost of [false, true]) {
			const { s, io } = fake()
			s.lostReceipt = lost
			if (!lost) s.crash = "prove"
			expect(await refusal(topUp(io, REQ))).toMatch(/^error: /)
			s.lostReceipt = false
			expect(await topUp(io, REQ)).toBe(0)
			expect(
				s.sends.filter((x) => x === "deposit"),
				`lost receipt: ${lost}`,
			).toHaveLength(1)
			expect(s.journal?.claim?.landed).toBe(true)
		}
	})

	it("a journaled deposit that never went out is sent again at its nonce with its secret", async () => {
		const { s, io } = fake()
		s.crash = "deposit"
		expect(await refusal(topUp(io, REQ))).toBe("error: crash at deposit")
		const prepared = structuredClone(s.journal)
		expect(await topUp(io, REQ)).toBe(0)
		expect([s.secrets, s.atDeposit[0]?.secret, s.atDeposit[0]?.depositNonce]).toEqual([1, prepared?.secret, prepared?.depositNonce])
		expect(s.sends.filter((x) => x === "deposit")).toHaveLength(1)
	})

	it("voids a journal whose nonce another send used, with no deposit for its secret, and deposits nothing", async () => {
		const { s, io } = fake()
		s.crash = "deposit"
		await refusal(topUp(io, REQ))
		s.mined++
		s.pending++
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

	it("refuses to send while the deployer has transactions waiting, and resends nothing then", async () => {
		const { s, io } = fake()
		s.pending = s.mined + 1
		expect(await refusal(topUp(io, REQ))).toBe("funds")
		expect(s.sends).toEqual([])
	})

	it("archives a reverted deposit's journal and claims nothing", async () => {
		const { s, io } = fake()
		s.revertDeposit = true
		expect(await refusal(topUp(io, REQ))).toMatch(/^error: the deposit .* reverted/)
		expect([s.archived, s.sends.includes("claim")]).toEqual([["reverted"], false])
	})

	it("records a claim the node shows consumed instead of sending another, and resends one that ended unresolved", async () => {
		const { s, io } = fake()
		s.crash = "claim"
		await refusal(topUp(io, REQ))
		s.messages.set(s.journal?.deposit?.key as Hex, "nullified")
		expect(await topUp(io, REQ)).toBe(0)
		expect([s.sends.filter((x) => x === "claim").length, s.journal?.claim?.landed]).toEqual([1, true])
		const u = fake()
		u.s.claimOutcome = "unresolved"
		expect(await refusal(topUp(u.io, REQ))).toMatch(/ended unresolved/)
		u.s.claimOutcome = "checkpointed"
		expect(await topUp(u.io, REQ)).toBe(0)
		expect(u.s.sends.filter((x) => x === "claim")).toHaveLength(2)
	})

	it("starts another only with --new after a landed claim, and holds an unfinished journal to its own recipient and amount", async () => {
		const { s, io } = fake()
		s.crash = "prove"
		await refusal(topUp(io, REQ))
		expect(await refusal(topUp(io, { ...REQ, fresh: true }))).toBe("journal")
		expect(await refusal(topUp(io, { ...REQ, mints: 4 }))).toBe("journal")
		expect(await refusal(topUp(io, { ...REQ, to: word(9) }))).toBe("journal")
		await topUp(io, REQ)
		expect(await topUp(io, { ...REQ, fresh: true })).toBe(0)
		expect([s.archived, s.sends.filter((x) => x === "deposit").length]).toEqual([["claimed"], 2])
	})

	it("without a claim side stops at the deposit, and a rerun deposits nothing more", async () => {
		const { s, io } = fake({ claiming: false })
		expect(await topUp(io, REQ)).toBe(0)
		expect(await topUp(io, REQ)).toBe(0)
		expect([s.sends.filter((x) => x === "deposit").length, s.reports.at(-1)]).toEqual([1, "claim-pending"])
	})
})

describe("mintsFor", () => {
	it("rounds the shortfall up to whole mints, and needs none when the balance covers the amount", () => {
		expect([mintsFor(3000n, 0n, MINT), mintsFor(3000n, 1n, MINT), mintsFor(3000n, 2000n, MINT), mintsFor(3000n, 3000n, MINT)]).toEqual([
			3, 3, 1, 0,
		])
	})
})
