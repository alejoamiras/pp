import { afterAll, describe, expect, it, spyOn } from "bun:test"
import { createWalletClient, type Hex, http, keccak256, parseTransaction } from "viem"
import { type Handler, SENDER, STRANGER, type StubAnswer, signed, stub } from "./send-path.fixtures.ts"
import {
	checkEnvelope,
	classifySend,
	classifyThrown,
	SendPath,
	type SendPathClock,
	type SendPathError,
	type SendPathErrorKind,
	type JournalEntry,
	type SendPathOptions,
	sendThrough,
} from "./send-path.ts"

const read = stub()
const send = stub()
afterAll(() => {
	read.stop()
	send.stop()
})
const path = (o: Partial<SendPathOptions> = {}, clock?: SendPathClock) =>
	new SendPath(
		{
			readUrl: read.url,
			sendUrl: send.url,
			chainId: 11155111,
			senders: [SENDER.address],
			budgetMs: 600,
			attemptTimeoutMs: 200,
			delayMs: 10,
			visibilityMs: 60_000,
			...o,
		},
		clock,
	)
const knownOn =
	(hashes: string[]): Handler =>
	(m, p) =>
		m === "eth_getTransactionByHash" && hashes.includes(String(p[0])) ? { result: { hash: p[0] } } : { result: null }
const failure = (e: unknown) => e as SendPathError
/** Another transaction of the sender's at `nonce`: the same call as {@link signed}'s, at higher fees. */
const repriced = (nonce: number) =>
	SENDER.signTransaction({
		chainId: 11155111,
		type: "eip1559",
		nonce,
		gas: 21_000n,
		maxFeePerGas: 3n,
		maxPriorityFeePerGas: 2n,
		to: STRANGER.address,
	})

const HASH = `0x${"ab".repeat(32)}` as Hex
const rpcError = (code: number, message: string) => JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code, message } })

describe("an endpoint's answer to a send", () => {
	// Real wording: geth's txpool errors, anvil 1.7.1's (observed), both pinned endpoints' (recorded), and
	// alloy-json-rpc 2.0.1's `is_retry_err` rules, the version forge 1.7.1 carries.
	it.each([
		["the local hash", 200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: HASH }), "admitted"],
		["geth: already known", 200, rpcError(-32000, "already known"), "known"],
		["anvil: transaction already imported", 200, rpcError(-32003, "transaction already imported"), "known"],
		["already known, in another case and padded", 200, rpcError(-32000, " Already Known "), "known"],
		["transaction is not already known", 200, rpcError(-32000, "transaction is not already known"), "final"],
		[
			"a message that is not a string",
			200,
			JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: ["already known"] } }),
			"final",
		],
		["unknown transaction", 200, rpcError(-32000, "unknown transaction"), "final"],
		["another hash", 200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: `0x${"cd".repeat(32)}` }), "other-hash"],
		["a null result", 200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }), "ambiguous"],
		["both endpoints: insufficient funds", 200, rpcError(-32003, "insufficient funds for gas * price + value"), "final"],
		["geth: nonce too low", 200, rpcError(-32000, "nonce too low"), "conflict"],
		["geth: replacement transaction underpriced", 200, rpcError(-32000, "replacement transaction underpriced"), "conflict"],
		["replacement underpriced", 200, rpcError(-32000, "replacement underpriced"), "conflict"],
		["geth: transaction underpriced", 200, rpcError(-32000, "transaction underpriced"), "final"],
		["geth: intrinsic gas too low", 200, rpcError(-32000, "intrinsic gas too low"), "final"],
		["geth: exceeds block gas limit", 200, rpcError(-32000, "exceeds block gas limit"), "final"],
		["geth: max fee per gas less than block base fee", 200, rpcError(-32000, "max fee per gas less than block base fee"), "final"],
		["geth: transaction type not supported", 200, rpcError(-32000, "transaction type not supported"), "final"],
		["Tenderly: HTTP 429", 429, "Too Many Requests", "refused"],
		["a gateway's HTTP 503, which may come after it forwarded the bytes", 503, "Service Unavailable", "ambiguous"],
		["alloy: -32005 rate limited", 200, rpcError(-32005, "rate limited, try again in 4ms"), "refused"],
		["alloy: 429 Too Many Requests", 200, rpcError(429, "Too Many Requests"), "refused"],
		["alloy: -32000 too many requests", 200, rpcError(-32000, "too many requests"), "refused"],
		[
			"alloy: -32007 request limit",
			200,
			rpcError(-32007, "100/second request limit reached - reduce calls per second or upgrade your account at quicknode.com"),
			"refused",
		],
		// alloy retries these too, but a gateway may answer them after it forwarded the bytes.
		["alloy: header not found", 200, rpcError(-32000, "header not found"), "ambiguous"],
		["alloy: 1008 alone", 200, rpcError(1008, "too busy"), "ambiguous"],
		["alloy: -32055 alone", 200, rpcError(-32055, "upstream error"), "ambiguous"],
		["alloy: -32016 with rate limit", 200, rpcError(-32016, "over rate limit"), "refused"],
		["alloy: -32016 without it", 200, rpcError(-32016, "over quota"), "final"],
		["alloy: -32012 with credits", 200, rpcError(-32012, "credits limited to 6000/sec"), "refused"],
		["alloy: credits on another code", 200, rpcError(-32003, "insufficient funds: no account credits"), "final"],
		["alloy: daily request count", 200, rpcError(-32000, "daily request count exceeded, request rate limited"), "refused"],
		["alloy: message parts are case-sensitive", 200, rpcError(-32000, "Rate Limit exceeded"), "final"],
		["HTTP 502", 502, "Bad Gateway", "ambiguous"],
		["an unreadable body", 200, "<html>", "ambiguous"],
		["already known, then more words", 200, rpcError(-32000, "already known: 0x12"), "final"],
		["a null error beside the local hash", 200, JSON.stringify({ jsonrpc: "2.0", id: 1, error: null, result: HASH }), "admitted"],
		["alloy: -32012 with credits alone", 200, rpcError(-32012, "out of credits"), "refused"],
		["undefined in a message on a code with no part", 200, rpcError(-32000, "undefined opcode"), "final"],
		["HTTP 500", 500, "Internal Server Error", "ambiguous"],
		["HTTP 499", 499, "Client Closed Request", "final"],
	])("%s", (_, status, text, kind) => {
		expect(String(classifySend(status as number, text as string, HASH).kind)).toBe(kind as string)
	})

	it("words a final answer with no message by its code alone, and takes only a refused connection as refused", () => {
		const final = classifySend(200, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000 } }), HASH)
		expect(final).toMatchObject({ kind: "final", detail: "-32000 " })
		const thrown = (code?: string, e: object = new TypeError("x")) =>
			classifyThrown(code === undefined ? e : Object.assign(e, { code }))
		expect([thrown("ConnectionRefused"), thrown("ECONNREFUSED", {})].map((o) => o.kind)).toEqual(["refused", "refused"])
		expect([thrown("ECONNRESET"), thrown(), classifyThrown("x")]).toEqual([
			{ kind: "ambiguous", detail: "TypeError ECONNRESET" },
			{ kind: "ambiguous", detail: "TypeError" },
			{ kind: "ambiguous", detail: "a broken connection" },
		])
	})
})

describe("a send", () => {
	it.each([
		["legacy", "legacy", true],
		["eip2930", "eip2930", true],
		["eip4844", "eip4844", false],
		["eip7702", "eip7702", false],
	])("of type %s is checked against the type allow-list", async (_, type, passes) => {
		const base = { chainId: 11155111, nonce: 1, gas: 21_000n, to: STRANGER.address }
		const fees = { maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }
		const raw = await SENDER.signTransaction(
			type === "legacy"
				? { ...base, type: "legacy", gasPrice: 2n }
				: type === "eip2930"
					? { ...base, type: "eip2930", gasPrice: 2n, accessList: [] }
					: type === "eip4844"
						? { ...base, ...fees, type: "eip4844", maxFeePerBlobGas: 2n, blobVersionedHashes: [`0x01${"00".repeat(31)}`] }
						: {
								...base,
								...fees,
								type: "eip7702",
								authorizationList: [
									await SENDER.signAuthorization({ chainId: 11155111, nonce: 2, address: STRANGER.address }),
								],
							},
		)
		const out = await checkEnvelope(raw, 11155111, [SENDER.address]).catch(failure)
		expect(passes ? (out as { hash: string }).hash : (out as SendPathError).kind).toBe(passes ? keccak256(raw) : "envelope")
	})

	it.each([
		["another chain", () => signed(1, 1)],
		["another sender", () => signed(1, 11155111, STRANGER)],
	])("from %s is refused before anything is forwarded", async (_, make) => {
		send.set(() => ({ result: "0x" }))
		const e = failure(
			await path()
				.send(await make())
				.catch((x) => x),
		)
		expect([e.kind, send.sends()]).toEqual(["envelope", []])
	})

	it("offers the same bytes again on refusals of every kind, and is admitted with the local hash", async () => {
		const raw = await signed(2)
		const answers: StubAnswer[] = [{ status: 429 }, { error: { code: -32005, message: "rate limit exceeded" } }]
		send.set((m) => (m === "eth_sendRawTransaction" ? (answers.shift() ?? { result: keccak256(raw) }) : { result: null }))
		expect(await path().send(raw)).toBe(keccak256(raw))
		expect(send.sends()).toEqual([raw, raw, raw])
	})

	it("takes 'already known' after an answer lost to a timeout or an unreadable body as admitted", async () => {
		const raw = await signed(3)
		const answers: StubAnswer[] = [
			{ hangMs: 400, result: keccak256(raw) },
			{ body: "<html>" },
			{ error: { code: -32000, message: "already known" } },
		]
		send.set((m) => (m === "eth_sendRawTransaction" ? (answers.shift() as StubAnswer) : { result: null }))
		expect(await path().send(raw)).toBe(keccak256(raw))
		expect(send.sends()).toHaveLength(3)
	})

	it.each([
		["found on the read endpoint", true],
		["found nowhere", false],
	])("that the budget ends on is admitted only if %s", async (_, found) => {
		const raw = await signed(4)
		read.set(knownOn(found ? [keccak256(raw)] : []))
		send.set((m) => (m === "eth_sendRawTransaction" ? { status: 429 } : { result: null }))
		const out = await path().send(raw).catch(failure)
		if (found) expect(out).toBe(keccak256(raw))
		else
			expect([(out as SendPathError).kind, (out as SendPathError).tx?.nonce, (out as SendPathError).data]).toEqual([
				"budget",
				4,
				"HTTP 429",
			])
	})

	it.each([
		["nonce too low", true],
		["replacement transaction underpriced", false],
	])("answered '%s' is decided by the hash on both endpoints (known: %p)", async (message, found) => {
		const raw = await signed(5)
		read.set(() => ({ result: null }))
		send.set((m, p) =>
			m === "eth_sendRawTransaction" ? { error: { code: -32000, message } } : knownOn(found ? [keccak256(raw)] : [])(m, p),
		)
		const out = await path().send(raw).catch(failure)
		expect(found ? out : (out as SendPathError).kind).toBe(found ? keccak256(raw) : "conflict")
		expect(send.sends()).toHaveLength(1)
	})

	it.each([
		[
			"a final error, as the endpoint gave it",
			{ error: { code: -32003, message: "insufficient funds for gas * price + value" } },
			"final",
		],
		["another hash", { result: `0x${"cd".repeat(32)}` }, "other-hash"],
	])("answered with %s fails at once", async (_, a, kind) => {
		read.set(() => ({ result: null }))
		send.set((m) => (m === "eth_sendRawTransaction" ? a : { result: null }))
		const e = failure(
			await path()
				.send(await signed(6))
				.catch((x) => x),
		)
		expect([String(e.kind), send.sends().length]).toEqual([kind, 1])
		if (kind === "final") expect(e.upstream?.body).toContain("insufficient funds")
	})

	it.each([
		["found", true],
		["not found", false],
	])("answered in wording no rule names is decided by a lookup of its hash (%s)", async (_, found) => {
		const raw = await signed(14)
		read.set(knownOn(found ? [keccak256(raw)] : []))
		send.set((m) => (m === "eth_sendRawTransaction" ? { error: { code: -32010, message: "AlreadyKnown" } } : { result: null }))
		const out = await path().send(raw).catch(failure)
		expect(found ? out : String((out as SendPathError).kind)).toBe(found ? keccak256(raw) : "final")
		expect(send.sends()).toHaveLength(1)
	})

	it("sends the same bytes sent twice at once as one send, which a final answer ends for both", async () => {
		const raw = await signed(18)
		read.set(() => ({ result: null }))
		// The first answer is held until a second request arrives, which only a send that did not join
		// the first one makes, or 300 ms pass; either way both callers are in before anything is answered.
		let release = () => {}
		const held = new Promise<void>((r) => {
			release = r
			setTimeout(r, 300)
		})
		const final = { error: { code: -32003, message: "insufficient funds" } }
		send.set((m) => {
			if (m !== "eth_sendRawTransaction") return { result: null }
			if (send.sends().length > 1) release()
			return { ...final, until: held }
		})
		const p = path({ attemptTimeoutMs: 1_000, budgetMs: 2_000 })
		const first = p.send(raw).catch(failure)
		while (send.sends().length === 0) await Bun.sleep(1)
		const [a, b] = await Promise.all([first, p.send(raw).catch(failure)])
		expect([String((a as SendPathError).kind), b, send.sends()]).toEqual(["final", a, [raw]])
	})

	it("answers the same bytes sent again after a final answer with that answer, without forwarding them", async () => {
		const raw = await signed(15)
		read.set(() => ({ result: null }))
		send.set((m) => (m === "eth_sendRawTransaction" ? { error: { code: -32003, message: "insufficient funds" } } : { result: null }))
		const p = path()
		const first = failure(await p.send(raw).catch((x) => x))
		expect(failure(await p.send(raw).catch((x) => x))).toBe(first)
		expect([String(first.kind), send.sends()]).toEqual(["final", [raw]])
	})

	it("gets a last attempt just before its budget ends", async () => {
		const raw = await signed(10)
		// Time moves only when the path waits; a path that keeps waiting fails here instead of hanging.
		let now = 0
		let waits = 0
		const clock: SendPathClock = {
			now: () => now,
			sleep: async (ms) => {
				if (++waits > 20) throw new Error("still waiting after 20 waits")
				now += ms
			},
		}
		const at: number[] = []
		// Refused before 750 ms and from the budget's end on: only a wait clipped to the budget admits it.
		send.set((m) => {
			if (m !== "eth_sendRawTransaction") return { result: null }
			at.push(now)
			return now >= 750 && now < 1_000 ? { result: keccak256(raw) } : { status: 429 }
		})
		expect(await path({ budgetMs: 1_000, delayMs: 20 }, clock).send(raw).catch(String)).toBe(keccak256(raw))
		// Waits of 20, 40, 80, 160 and 320 ms, then 640 clipped to 280: the last attempt leaves at deadline - reserve.
		expect(at).toEqual([0, 20, 60, 140, 300, 620, 900])
	})

	it.each([
		["an empty object", 200, {}],
		["another hash", 200, { hash: `0x${"cd".repeat(32)}` }],
		["its hash on HTTP 500", 500, "own"],
	])("is not found by a lookup answering %s", async (_, status, result) => {
		const raw = await signed(11)
		read.set(() => ({ result: null }))
		send.set((m) =>
			m === "eth_sendRawTransaction"
				? { error: { code: -32000, message: "nonce too low" } }
				: { status: status as number, result: result === "own" ? { hash: keccak256(raw) } : result },
		)
		expect(
			String(
				failure(
					await path()
						.send(raw)
						.catch((x) => x),
				).kind,
			),
		).toBe("conflict")
	})

	it("refuses a second transaction at a nonce it already sent, naming the one it waits on, and anything once closed", async () => {
		const raw = await signed(9)
		send.set((m, p) => (m === "eth_sendRawTransaction" ? { result: keccak256(p[0] as Hex) } : { result: null }))
		const p = path()
		await p.send(raw)
		const other = await SENDER.signTransaction({
			chainId: 11155111,
			type: "eip1559",
			nonce: 9,
			gas: 21_000n,
			maxFeePerGas: 3n,
			maxPriorityFeePerGas: 1n,
			to: STRANGER.address,
		})
		const e = failure(await p.send(other).catch((x) => x))
		expect([String(e.kind), e.message.includes(keccak256(raw)), send.sends()]).toEqual(["nonce", true, [raw]])
		p.close()
		expect(String(failure(await p.send(await signed(12)).catch((x) => x)).kind)).toBe("closed")
	})

	it("frees the nonce of a send no attempt of which may have left, keeps one with an unanswered attempt, and sends a holder again", async () => {
		read.set(() => ({ result: null }))
		const takes: Handler = (m, q) => (m === "eth_sendRawTransaction" ? { result: keccak256(q[0] as Hex) } : { result: null })
		const other = (nonce: number) =>
			SENDER.signTransaction({
				chainId: 11155111,
				type: "eip1559",
				nonce,
				gas: 21_000n,
				maxFeePerGas: 3n,
				maxPriorityFeePerGas: 1n,
				to: SENDER.address,
			})
		const p = path({ budgetMs: 300, attemptTimeoutMs: 50 })
		// Every attempt refused: nothing left, so another transaction may take nonce 70.
		send.set((m) => (m === "eth_sendRawTransaction" ? { status: 429 } : { result: null }))
		const refused = failure(await p.send(await signed(70)).catch((x) => x))
		// Every attempt unanswered: the bytes may be out, so nonce 71 stays theirs.
		send.set((m) => (m === "eth_sendRawTransaction" ? { hangMs: 100, status: 429 } : { result: null }))
		const unanswered = await signed(71)
		const timedOut = failure(await p.send(unanswered).catch((x) => x))
		expect([refused.kind, refused.mayBeOut, timedOut.kind, timedOut.mayBeOut]).toEqual(["budget", false, "budget", true])
		send.set(takes)
		const [free, held] = [await other(70), await other(71)]
		expect(await p.send(free)).toBe(keccak256(free))
		expect(failure(await p.send(held).catch((x) => x)).message).toMatch(/already sent .* is waiting on it$/)
		expect(await p.resend(keccak256(unanswered))).toBe(keccak256(unanswered))
		expect(failure(await p.resend(keccak256(held)).catch((x) => x)).message).toMatch(/holds no nonce on this send path$/)
		p.close()
	})

	it("holds the nonce of a send every attempt of which a gateway answered 503, since it may have forwarded the bytes", async () => {
		read.set(() => ({ result: null }))
		// A gateway that hands the bytes on to its node, then answers 503; neither endpoint shows them yet.
		const forwarded: unknown[] = []
		send.set((m, q) => {
			if (m !== "eth_sendRawTransaction") return { result: null }
			forwarded.push(q[0])
			return { status: 503, body: "Service Unavailable" }
		})
		const p = path({ budgetMs: 1_500, attemptTimeoutMs: 1_000 })
		const raw = await signed(80)
		const e = failure(await p.send(raw).catch((x) => x))
		expect([e.kind, e.mayBeOut, forwarded[0]]).toEqual(["budget", true, raw])
		send.set((m, q) => (m === "eth_sendRawTransaction" ? { result: keccak256(q[0] as Hex) } : { result: null }))
		expect(failure(await p.send(await repriced(80)).catch((x) => x)).message).toMatch(/already sent .* is waiting on it$/)
		p.close()
	})

	it.each([
		["admitted", /^attempt 1: admitted$/, (raw: Hex): StubAnswer => ({ result: keccak256(raw) }), false, 2_000, true],
		["known", /^attempt 1: known$/, (): StubAnswer => ({ error: { code: -32000, message: "already known" } }), false, 2_000, true],
		["left unanswered", /^attempt 1: ambiguous/, (): StubAnswer => ({ until: new Promise(() => {}) }), false, 50, false],
		// Every attempt refused, then the lookup at the budget's end finds the hash: only the lookup marks it.
		["found by the last lookup", /^lookup: found$/, (): StubAnswer => ({ status: 429 }), true, 500, true],
	])(
		"keeps a send %s as may be out when the journal does not take that",
		async (_, refused, answer, readKnows, attemptTimeoutMs, taken) => {
			const raw = await signed(81)
			read.set(readKnows ? knownOn([keccak256(raw)]) : () => ({ result: null }))
			send.set((m, q) => (m === "eth_sendRawTransaction" ? answer(q[0] as Hex) : { result: null }))
			const journal = (e: JournalEntry) => {
				if (refused.test(e.event)) throw new Error("disk full")
			}
			const p = path({ budgetMs: attemptTimeoutMs * 6, attemptTimeoutMs, journal })
			const e = failure(await p.send(raw).catch((x) => x))
			expect([e.kind, e.mayBeOut, e.tx?.hash, (e.cause as Error).message]).toEqual(["journal", true, keccak256(raw), "disk full"])
			expect(failure(await p.send(await repriced(81)).catch((x) => x)).message).toMatch(/already sent .* is waiting on it$/)
			// A send an endpoint took counts as sent, so a wallet reading its head count signs past it, never over it.
			expect(p.floorCount([SENDER.address, "pending"], "0x51")).toBe(taken ? "0x52" : "0x51")
			// Its sender stops: the same bytes sent again end there, and must not free the nonce they may hold.
			const stopped = failure(await p.send(raw, AbortSignal.abort()).catch((x) => x))
			expect([stopped.kind, stopped.mayBeOut]).toEqual(["closed", true])
			p.close()
		},
	)

	it("keeps the holder's nonce and ends the repricing whose first attempt the journal did not take", async () => {
		read.set(() => ({ result: null }))
		send.set((m, q) => (m === "eth_sendRawTransaction" ? { result: keccak256(q[0] as Hex) } : { result: null }))
		let full = false
		const p = path({
			journal: (e) => {
				if (full && e.event === "attempt 1: sending") throw new Error("disk full")
			},
		})
		const [holder, next] = [await signed(84), await repriced(84)]
		await p.send(holder)
		p.reprice(keccak256(holder))
		full = true
		const e = failure(await p.send(next).catch((x) => x))
		expect([e.kind, e.mayBeOut, send.sends()]).toEqual(["journal", false, [holder]])
		full = false
		// The holder keeps nonce 84 and its release is spent; with no repricing under way it can be released again.
		expect(failure(await p.send(next).catch((x) => x)).message).toMatch(/already sent .* is waiting on it$/)
		p.reprice(keccak256(holder))
		expect(await p.send(next)).toBe(keccak256(next))
		p.close()
	})

	it("frees the nonce of a send whose first attempt the journal did not take, since its bytes never left", async () => {
		read.set(() => ({ result: null }))
		send.set((m, q) => (m === "eth_sendRawTransaction" ? { result: keccak256(q[0] as Hex) } : { result: null }))
		let full = true
		const p = path({
			journal: (e) => {
				if (full && e.event === "attempt 1: sending") throw new Error("disk full")
			},
		})
		const e = failure(await p.send(await signed(83)).catch((x) => x))
		expect([e.kind, e.mayBeOut, e.tx?.nonce, (e.cause as Error).message, send.sends()]).toEqual(["journal", false, 83, "disk full", []])
		full = false
		const other = await repriced(83)
		expect(await p.send(other)).toBe(keccak256(other))
		p.close()
	})

	it.each<[SendPathErrorKind, StubAnswer]>([
		["final", { error: { code: -32000, message: "insufficient funds for gas * price + value" } }],
		["conflict", { error: { code: -32000, message: "nonce too low" } }],
		["other-hash", { result: `0x${"cd".repeat(32)}` }],
	])("reports a send ended %s as may be out, since only a refusal says its bytes never left", async (kind, answer) => {
		read.set(() => ({ result: null }))
		send.set((m) => (m === "eth_sendRawTransaction" ? answer : { result: null }))
		const p = path({ attemptTimeoutMs: 2_000, budgetMs: 4_000 })
		const e = failure(await p.send(await signed(82)).catch((x) => x))
		expect([e.kind, e.mayBeOut]).toEqual([kind, true])
		p.close()
	})

	it("sends bytes a final answer ended again on resend, while a plain send of them still gets that answer without leaving", async () => {
		read.set(() => ({ result: null }))
		let funded = false
		const unpaid: StubAnswer = { error: { code: -32000, message: "insufficient funds for gas * price + value" } }
		send.set((m, q) => (m !== "eth_sendRawTransaction" ? { result: null } : funded ? { result: keccak256(q[0] as Hex) } : unpaid))
		const p = path({ attemptTimeoutMs: 2_000, budgetMs: 4_000 })
		const raw = await signed(83)
		expect(failure(await p.send(raw).catch((x) => x)).kind).toBe("final")
		funded = true
		expect(failure(await p.send(raw).catch((x) => x)).kind).toBe("final")
		expect(send.sends()).toEqual([raw])
		expect(await p.resend(keccak256(raw))).toBe(keccak256(raw))
		expect(send.sends()).toEqual([raw, raw])
		p.close()
	})

	it("sends a repricing a final answer ended again once its holder is released for it again", async () => {
		read.set(() => ({ result: null }))
		let funded = false
		const holder = await signed(84)
		const next = await repriced(84)
		const unpaid: StubAnswer = { error: { code: -32000, message: "insufficient funds for gas * price + value" } }
		send.set((m, q) =>
			m !== "eth_sendRawTransaction" ? { result: null } : funded || q[0] === holder ? { result: keccak256(q[0] as Hex) } : unpaid,
		)
		const p = path({ attemptTimeoutMs: 2_000, budgetMs: 4_000 })
		expect(await p.send(holder)).toBe(keccak256(holder))
		p.reprice(keccak256(holder))
		expect(failure(await p.send(next).catch((x) => x)).kind).toBe("final")
		funded = true
		p.reprice(keccak256(holder))
		expect(await p.send(next)).toBe(keccak256(next))
		expect(send.sends()).toEqual([holder, next, next])
		p.close()
	})

	it("takes a released nonce only for the same call at strictly higher fees, once, and refuses every other transaction there", async () => {
		// The endpoint takes every send but one it answers as final, as a node does a repricing it finds underpriced.
		let final: Hex | undefined
		// And holds one answer until `answer` runs, so a repricing stays under way meanwhile.
		let answer = () => {}
		const held = new Promise<void>((r) => {
			answer = r
		})
		let hold: Hex | undefined
		send.set((m, p) =>
			m !== "eth_sendRawTransaction"
				? { result: null }
				: p[0] === final
					? { error: { code: -32000, message: "replacement transaction underpriced" } }
					: { result: keccak256(p[0] as Hex), ...(p[0] === hold && { until: held }) },
		)
		const log: JournalEntry[] = []
		const p = path({ visibilityPollMs: 5, journal: (e) => log.push(e) })
		const at = (o: { fee: bigint; tip: bigint; value?: bigint; data?: Hex; to?: Hex }) =>
			SENDER.signTransaction({
				chainId: 11155111,
				type: "eip1559",
				nonce: 30,
				gas: 21_000n,
				maxFeePerGas: o.fee,
				maxPriorityFeePerGas: o.tip,
				to: o.to ?? STRANGER.address,
				value: o.value ?? 0n,
				data: o.data ?? "0x",
			})
		const stranded = await at({ fee: 10n, tip: 2n })
		await p.send(stranded)
		const refusal = async (raw: Hex) => failure(await p.send(raw).catch((x) => x)).message.replace(/^refused: 0x[0-9a-f]+ /, "")
		const repriced = await at({ fee: 13n, tip: 3n })
		expect(await refusal(repriced)).toMatch(/already sent .* is waiting on it$/)
		p.reprice(keccak256(stranded))
		const call = `would reuse nonce 30; it does not make the call ${keccak256(stranded)} makes`
		const fees = `would reuse nonce 30; it does not pay strictly more than ${keccak256(stranded)} in both fee fields`
		expect([
			await refusal(await at({ fee: 13n, tip: 3n, value: 1n })),
			await refusal(await at({ fee: 13n, tip: 3n, data: "0x01" })),
			await refusal(await at({ fee: 13n, tip: 3n, to: SENDER.address })),
			await refusal(await at({ fee: 13n, tip: 2n })),
			await refusal(await at({ fee: 10n, tip: 3n })),
		]).toEqual([call, call, call, fees, fees])
		// A repricing the endpoint refuses leaves the stranded transaction holding the nonce, to be released again.
		final = await at({ fee: 12n, tip: 3n })
		expect(String(failure(await p.send(final).catch((x) => x)).kind)).toBe("conflict")
		expect(await refusal(repriced)).toMatch(/already sent .* is waiting on it$/)
		p.reprice(keccak256(stranded))
		hold = repriced
		const sending = p.send(repriced)
		// The stranded transaction still holds the nonce, but no second release opens while its repricing is out.
		await Bun.sleep(20)
		expect(() => p.reprice(keccak256(stranded))).toThrow(`a repricing of ${keccak256(stranded)}, is still under way`)
		answer()
		expect(await sending).toBe(keccak256(repriced))
		// The release is spent, the stranded hash holds nothing to release, and its bytes never go out again.
		expect(await refusal(await at({ fee: 20n, tip: 5n }))).toMatch(/already sent .* is waiting on it$/)
		expect(await refusal(stranded)).toMatch(/already sent .* is waiting on it$/)
		expect(() => p.reprice(keccak256(stranded))).toThrow("holds no nonce on this send path")
		expect(send.sends()).toEqual([stranded, final, repriced])
		expect(() => p.reprice(HASH)).toThrow(`refused: ${HASH} holds no nonce on this send path`)
		// The stranded transaction's watch ends rather than push its bytes again in the repricing's place.
		const ended = () => log.some((e) => e.hash === keccak256(stranded) && e.event === "watch ended: a repricing holds its nonce")
		for (let i = 0; i < 100 && !ended(); i++) await Bun.sleep(5)
		expect(ended()).toBe(true)
		p.close()
	})

	it("stops re-pushing once a re-push is answered with anything but an admission or a refusal", async () => {
		const raw = await signed(13)
		let n = 0
		send.set((m) =>
			m !== "eth_sendRawTransaction"
				? { result: null }
				: ++n === 1
					? { result: keccak256(raw) }
					: { error: { code: -32003, message: "insufficient funds for gas * price + value" } },
		)
		read.set(() => ({ result: null }))
		const p = path({ visibilityMs: 50, visibilityPollMs: 10 })
		expect(await p.visible(await p.send(raw))).toBeUndefined()
		expect(send.sends()).toHaveLength(2)
		p.close()
	})

	it("does not push again once closed while it was waiting on the read endpoint", async () => {
		const raw = await signed(16)
		send.set((m) => (m === "eth_sendRawTransaction" ? { result: keccak256(raw) } : { result: null }))
		read.set(() => ({ hangMs: 150, result: null }))
		const p = path({ visibilityMs: 1, visibilityPollMs: 10 })
		const hash = await p.send(raw)
		await Bun.sleep(50)
		p.close()
		expect(await p.visible(hash)).toBeUndefined()
		expect(send.sends()).toEqual([raw])
	})

	it("logs each attempt's hash and nonce before its bytes leave, re-pushes included, and sends nothing it cannot log", async () => {
		const raw = await signed(19)
		const entries: { hash: Hex; nonce: number; event: string }[] = []
		const seen: string[][] = []
		const answers: StubAnswer[] = [{ status: 429 }]
		send.set((m) => {
			if (m !== "eth_sendRawTransaction") return { result: null }
			seen.push(entries.filter((e) => e.event.endsWith(": sending")).map((e) => e.event))
			return answers.shift() ?? { result: keccak256(raw) }
		})
		read.set((m, p) => (m === "eth_getTransactionByHash" && send.sends().length >= 3 ? { result: { hash: p[0] } } : { result: null }))
		const p = path({ visibilityMs: 50, visibilityPollMs: 10, journal: (e) => entries.push(e) })
		expect(await p.visible(await p.send(raw))).toBeGreaterThanOrEqual(50)
		p.close()
		const sending = ["attempt 1: sending", "attempt 2: sending", "attempt 101: sending"]
		expect(seen).toEqual([sending.slice(0, 1), sending.slice(0, 2), sending])
		expect(entries.every((e) => e.hash === keccak256(raw) && e.nonce === 19)).toBe(true)

		const unlogged = path({
			journal: () => {
				throw new Error("disk full")
			},
		})
		await expect(unlogged.send(await signed(20))).rejects.toThrow("disk full")
		expect(send.sends()).toEqual([raw, raw, raw])
	})

	it("goes again as the same bytes when the read endpoint does not show it in time", async () => {
		const raw = await signed(7)
		send.set((m) => (m === "eth_sendRawTransaction" ? { result: keccak256(raw) } : { result: null }))
		read.set((m, p) => (m === "eth_getTransactionByHash" && send.sends().length >= 2 ? { result: { hash: p[0] } } : { result: null }))
		const p = path({ visibilityMs: 100, visibilityPollMs: 20 })
		const hash = await p.send(raw)
		expect(await p.visible(hash)).toBeGreaterThanOrEqual(100)
		expect(send.sends()).toEqual([raw, raw])
		p.close()
	})

	it("refuses bytes that do not decode or carry no chain id in words naming why, and takes a sender anywhere in its list", async () => {
		await expect(checkEnvelope("0x1234", 11155111, [SENDER.address])).rejects.toThrow("refused: the raw transaction does not decode (")
		const unprotected = await SENDER.signTransaction({ type: "legacy", nonce: 1, gas: 21_000n, gasPrice: 2n, to: STRANGER.address })
		await expect(checkEnvelope(unprotected, 11155111, [SENDER.address])).rejects.toThrow("is for chain none, not 11155111")
		const tx = await checkEnvelope(await signed(3), 11155111, [STRANGER.address, SENDER.address])
		expect(tx.sender.toLowerCase()).toBe(SENDER.address.toLowerCase())
	})

	it("raises only a head count of one of its senders below one past its last admitted send", async () => {
		send.set((m, p) => (m === "eth_sendRawTransaction" ? { result: keccak256(p[0] as Hex) } : { result: null }))
		const p = path()
		await p.send(await signed(60))
		await p.send(await signed(59))
		const head = (who: unknown, count: unknown, ...tag: string[]) => p.floorCount([who, ...tag], count)
		expect([
			head(SENDER.address, "0x5"),
			head(SENDER.address, "0x3D", "pending"),
			head(SENDER.address, "0x40", "latest"),
			head(SENDER.address, null, "latest"),
			head(5, "0x5", "latest"),
			head(STRANGER.address, "0x1", "latest"),
			p.floorCount(undefined, "0x5"),
		]).toEqual(["0x3d", "0x3D", "0x40", null, "0x5", "0x1", "0x5"])
		expect(p.visible(HASH)).toBeInstanceOf(Promise)
		const defaults = new SendPath({ readUrl: read.url, sendUrl: send.url, chainId: 11155111, senders: [] }).o
		expect(defaults).toMatchObject({
			budgetMs: 35_000,
			attemptTimeoutMs: 10_000,
			delayMs: 500,
			visibilityMs: 30_000,
			visibilityPollMs: 2_000,
			rePushes: 4,
		})
		const { request } = sendThrough((_: unknown) => ({ request: async (_r: { method: string; params?: unknown }) => "0x1" }), p)(0)
		for (const params of [undefined, [5]])
			await expect(request({ method: "eth_sendRawTransaction", params })).rejects.toThrow("refused: no raw transaction")
		p.close()
	})

	it("sends nothing for a sender already stopped, and a stop cuts an attempt under way", async () => {
		send.set((m, p) => (m === "eth_sendRawTransaction" ? { hangMs: 1_000, result: keccak256(p[0] as Hex) } : { result: null }))
		const p = path({ attemptTimeoutMs: 2_000, budgetMs: 3_000 })
		await expect(p.send(await signed(61), AbortSignal.abort())).rejects.toThrow("was not admitted: its sender stopped")
		expect(send.sends()).toEqual([])
		const stop = new AbortController()
		setTimeout(() => stop.abort(), 50)
		await expect(p.send(await signed(62), stop.signal)).rejects.toThrow("was not admitted: its sender stopped")
		p.close()
	})

	it("ends as closed, not out of budget, when it closes during the attempt its budget ends on", async () => {
		read.set(() => ({ result: null }))
		send.set((m) => (m === "eth_sendRawTransaction" ? { hangMs: 290, status: 429 } : { result: null }))
		const p = path({ budgetMs: 300, attemptTimeoutMs: 1_000 })
		setTimeout(() => p.close(), 100)
		await expect(p.send(await signed(63))).rejects.toThrow("was not admitted: the send path closed")
	})

	it("backs off doubling inside its budget, and cuts its last attempt at the budget's end", async () => {
		const raw = await signed(69)
		// Each attempt costs 1 ms of clock time, as a real one costs some; the waits are the clock's sleeps.
		let now = 0
		const waits: number[] = []
		const clock: SendPathClock = {
			now: () => now,
			sleep: async (ms) => {
				if (waits.push(ms) > 20) throw new Error("still waiting after 20 waits")
				now += ms
			},
		}
		send.set((m) => {
			if (m !== "eth_sendRawTransaction") return { result: null }
			now += 1
			return { status: 429 }
		})
		await expect(path({}, clock).send(raw)).rejects.toThrow("was not admitted within 600 ms")
		// Doubling from 10 ms, then 320 clipped to what the 600 ms budget leaves before its 60 ms reserve.
		expect([waits, send.sends().length]).toEqual([[10, 20, 40, 80, 160, 224], 7])
		send.set((m) => (m === "eth_sendRawTransaction" ? { hangMs: 1_000, result: keccak256(raw) } : { result: null }))
		await expect(path({ budgetMs: 300, attemptTimeoutMs: 2_000 }).send(raw)).rejects.toThrow("was not admitted within 300 ms")
	})

	it("leaves no backoff timer or abort listener behind, and a stop cuts the backoff short", async () => {
		send.set((m) => (m === "eth_sendRawTransaction" ? { status: 429 } : { result: null }))
		const stop = new AbortController()
		const spies = [spyOn(stop.signal, "addEventListener"), spyOn(stop.signal, "removeEventListener")]
		const [timers, cleared] = [spyOn(globalThis, "setTimeout"), spyOn(globalThis, "clearTimeout")]
		const p = path({ delayMs: 50, budgetMs: 5_000 })
		const sending = p.send(await signed(68), stop.signal).catch((e: Error) => e.message)
		while (send.sends().length < 3) await Bun.sleep(5)
		await Bun.sleep(20)
		const t0 = Date.now()
		stop.abort()
		expect(await sending).toMatch(/its sender stopped/)
		const elapsed = Date.now() - t0
		const named = (calls: unknown[][], at: number) => calls.filter((c) => (c[at] as () => void).name === "done")
		const pauses = timers.mock.calls.flatMap((c, i) => ((c[0] as () => void).name === "done" ? [timers.mock.results[i]?.value] : []))
		const [added, removed] = spies.map((s) => named(s.mock.calls, 1).length)
		const allCleared = pauses.every((t) => cleared.mock.calls.some((c) => c[0] === t))
		for (const s of [...spies, timers, cleared]) s.mockRestore()
		expect([elapsed < 100, added, removed, allCleared]).toEqual([true, pauses.length, pauses.length, true])
		p.close()
	})

	it("journals each lookup's finding, and a raw transaction an answer echoes cut to its length", async () => {
		const raw = await signed(64)
		const dead = stub()
		dead.stop()
		send.set((m) => (m === "eth_sendRawTransaction" ? { error: { code: -32000, message: `bad ${raw}` } } : { result: null }))
		const events: string[] = []
		await expect(path({ readUrl: dead.url, journal: (e) => events.push(`${e.endpoint} ${e.event}`) }).send(raw)).rejects.toThrow(
			"refused",
		)
		expect(events).toEqual([
			"send attempt 1: sending",
			`send attempt 1: final (-32000 bad ${raw.slice(0, 10)}…(${(raw.length - 2) / 2} bytes))`,
			"read lookup: refused",
			"send lookup: not found",
		])
		send.set((m, p) => (m === "eth_sendRawTransaction" ? { result: keccak256(p[0] as Hex) } : { result: null }))
		const blind = path({ readUrl: dead.url, visibilityMs: 20, visibilityPollMs: 5, rePushes: 0 })
		expect(await blind.visible(await blind.send(await signed(72)))).toBeUndefined()
		send.set((m, p) => (m === "eth_sendRawTransaction" ? { error: { code: -32000, message: "bad" } } : { result: { hash: p[0] } }))
		const found: string[] = []
		const known = path({ journal: (e) => found.push(e.event) })
		await known.send(await signed(73))
		expect(found).toContain("lookup: found")
		for (const p of [blind, known]) p.close()
	})

	it("journals why each watch ended: seen, out of re-pushes, a re-push answered otherwise, or its sender stopped", async () => {
		const events: string[] = []
		const journal = (e: { endpoint: string; event: string }) => e.endpoint === "read" && events.push(e.event)
		const watched = { visibilityPollMs: 5, journal }
		let shown = ""
		const admit = (m: string, p: unknown[]) => (m === "eth_sendRawTransaction" ? { result: keccak256(p[0] as Hex) } : { result: null })
		send.set(admit)
		read.set((m, p) => (m === "eth_getTransactionByHash" && p[0] === shown ? { result: { hash: p[0] } } : { result: null }))
		const seen = path({ ...watched, visibilityMs: 1_000 })
		shown = keccak256(await signed(65))
		expect(await seen.visible(await seen.send(await signed(65)))).toBeLessThan(1_000)
		expect(events.at(-1)).toMatch(/^visible after \d{1,3} ms$/)
		const t0 = Date.now()
		const once = path({ ...watched, visibilityMs: 100, rePushes: 1 })
		const raw66 = await signed(66)
		await once.send(raw66)
		expect(await once.visible(await once.send(raw66))).toBeUndefined()
		const pushed = send.sends().filter((r) => r === raw66).length
		expect([Date.now() - t0 >= 190, read.calls.length < 100, events.at(-1), pushed]).toEqual([
			true,
			true,
			"not visible after 1 re-pushes",
			3,
		])
		const four = path({ ...watched, visibilityMs: 20 })
		expect(await four.visible(await four.send(await signed(67)))).toBeUndefined()
		expect(events.at(-1)).toBe("not visible after 4 re-pushes")
		let n = 0
		send.set((m, p) =>
			m !== "eth_sendRawTransaction"
				? { result: null }
				: ++n === 1
					? { result: keccak256(p[0] as Hex) }
					: { status: 400, body: "no" },
		)
		const refused = path({ ...watched, visibilityMs: 30 })
		expect(await refused.visible(await refused.send(await signed(70)))).toBeUndefined()
		expect(events.at(-1)).toBe("watch ended: a re-push was answered final")
		send.set(admit)
		const stop = new AbortController()
		const [refs, original] = [[] as boolean[], globalThis.setTimeout]
		const timers = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
			const t = original(fn, ms)
			if (ms === 7) queueMicrotask(() => refs.push(t.hasRef()))
			return t
		}) as typeof setTimeout)
		const stopped = path({ visibilityMs: 60_000, visibilityPollMs: 7, journal })
		const hash = await stopped.send(await signed(71), stop.signal)
		await Bun.sleep(30)
		stop.abort()
		timers.mockRestore()
		expect([await stopped.visible(hash), events.at(-1), refs.length > 0 && !refs.includes(true)]).toEqual([
			undefined,
			"watch closed",
			true,
		])
		for (const p of [seen, once, four, refused, stopped]) p.close()
	})
})

describe("a viem wallet sending through the path", () => {
	it("hands its raw transaction to the path and its reads to its own transport, its head count never below its last send", async () => {
		const raw = await signed(8)
		send.set((m) => (m === "eth_sendRawTransaction" ? { result: keccak256(raw) } : { result: null }))
		read.set((m) => (m === "eth_chainId" ? { result: "0xaa36a7" } : { result: null }))
		const p = path()
		const wallet = createWalletClient({ transport: sendThrough(http(read.url), p) })
		expect(await wallet.sendRawTransaction({ serializedTransaction: raw as Hex })).toBe(keccak256(raw))
		expect(await wallet.getChainId()).toBe(11155111)
		expect([send.sends(), read.calls.map((c) => c.method).filter((m) => m === "eth_chainId")]).toEqual([[raw], ["eth_chainId"]])
		read.set((m) => (m === "eth_getTransactionCount" ? { result: "0x8" } : { result: null }))
		const count = (tag: string): Promise<unknown> =>
			wallet.request({ method: "eth_getTransactionCount", params: [SENDER.address, tag] } as never)
		expect([await count("pending"), await count("latest"), await count("0x10")]).toEqual(["0x9", "0x9", "0x8"])
		p.close()
	})

	it("signs its next transaction past its last send though the endpoint would fill in that send's nonce", async () => {
		send.set((m, p) => (m === "eth_sendRawTransaction" ? { result: keccak256(p[0] as Hex) } : { result: null }))
		const block = { number: "0x10", hash: `0x${"1".repeat(64)}`, timestamp: "0x1", baseFeePerGas: "0x1", transactions: [] }
		const filled = { nonce: "0x11", gas: "0x5208", maxFeePerGas: "0x2", maxPriorityFeePerGas: "0x1", type: "0x2", chainId: "0xaa36a7" }
		const reads: Record<string, unknown> = {
			eth_chainId: "0xaa36a7",
			eth_getTransactionCount: "0x11",
			eth_estimateGas: "0x5208",
			eth_maxPriorityFeePerGas: "0x1",
			eth_getBlockByNumber: block,
			eth_fillTransaction: { raw: "0x", tx: { ...filled, from: SENDER.address, to: STRANGER.address, value: "0x1", input: "0x" } },
		}
		read.set((m) => ({ result: reads[m] ?? null }))
		const p = path()
		await p.send(await signed(17))
		const chain = {
			id: 11155111,
			name: "sepolia",
			nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
			rpcUrls: { default: { http: [read.url] } },
		}
		const wallet = createWalletClient({ account: SENDER, chain, transport: sendThrough(http(read.url), p) })
		await wallet.sendTransaction({ to: STRANGER.address, value: 1n })
		expect([
			send.sends().map((raw) => parseTransaction(raw as Hex).nonce),
			read.calls.some((c) => c.method === "eth_fillTransaction"),
		]).toEqual([[17, 18], false])
		p.close()
	})
})
