import { readdirSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import ts from "typescript"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import pkg from "../package.json"
import { circomPoseidon2, MAX_SUBTREE_DEPTH, registryRoot } from "@pp/bridge-spec"
import {
	checkRootRecord,
	type Hex,
	RECORD_LAYOUT,
	REGISTRY_CLASS_ID,
	RegistryAddressError,
	RegistryClassError,
	ROOT_RECORD_SLOT,
	readRootRecord,
	SIZES_SLOT,
} from "./record"
import { MAX_LEAVES, MAX_OBSERVATION_LAG, type RootRecord, SPEND_WINDOW } from "./snapshot"

const REGISTRY_DIR = join(__dirname, "../../../contracts/bridge/aztec/asp_registry")
const REGISTRY = `0x${"0a".repeat(32)}` as Hex
const HASH = `0x${"bc".repeat(32)}`
const ROOT = registryRoot(111n)
const PRIOR = registryRoot(110n)
const VALUES = [7n, 111n, 99n, 1_234n, ROOT, PRIOR, 5n]
// Spelled out, not taken from RECORD_LAYOUT: the reads and the decode below check the layout from outside.
const SLOTS = [0n, 1n, 2n, 3n, 4n, 5n].map((i) => ROOT_RECORD_SLOT + i).concat([SIZES_SLOT])

type Call = { method: string; params: unknown[] }

// The index just past the block comment opening at `i`; block comments nest.
function blockCommentEnd(s: string, i: number): number {
	let depth = 0
	let j = i
	do {
		const two = s.slice(j, j + 2)
		const step = two === "/*" ? 1 : two === "*/" ? -1 : 0
		depth += step
		j += step === 0 ? 1 : 2
	} while (depth > 0 && j < s.length)
	return j
}

// The index just past the string literal opening at `i`: a raw one ends only at its own `"` and hashes.
function stringEnd(s: string, i: number, hashes: string | undefined): number {
	if (hashes !== undefined) {
		const close = `"${hashes}`
		const end = s.indexOf(close, i + hashes.length + 2)
		return end < 0 ? s.length : end + close.length
	}
	let j = i + 1
	while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1
	return j + 1
}

// The index just past the comment or string literal that starts at `i` in Noir source `s`, or `i` if none
// starts there.
function skipNoir(s: string, i: number): number {
	if (s.startsWith("//", i)) {
		const end = s.indexOf("\n", i)
		return end < 0 ? s.length : end
	}
	if (s.startsWith("/*", i)) return blockCommentEnd(s, i)
	const raw = /\w/.test(s[i - 1] ?? "") ? null : /^r(#*)"/.exec(s.slice(i, i + 256))
	if (raw) return stringEnd(s, i, raw[1])
	return s[i] === '"' ? stringEnd(s, i, undefined) : i
}

// Noir source as the compiler reads it, so no pin below can be met by a comment or a string: each comment
// becomes a space, each string literal `""`.
function stripNoir(s: string): string {
	let out = ""
	for (let i = 0; i < s.length; ) {
		const end = skipNoir(s, i)
		out += end === i ? s[i] : s[i] === "/" ? " " : '""'
		i = Math.max(end, i + 1)
	}
	return out
}

const noirFile = (path: string) => stripNoir(readFileSync(path, "utf8"))

// The brace-matched body of the one `fn name(` in stripped source `code`.
function fnBody(code: string, name: string): string {
	const heads = [...code.matchAll(new RegExp(`\\bfn ${name}\\(`, "g"))]
	expect(heads, name).toHaveLength(1)
	const open = code.indexOf("{", heads[0]!.index)
	let depth = 0
	for (let i = open; i < code.length; i++) {
		depth += code[i] === "{" ? 1 : code[i] === "}" ? -1 : 0
		if (depth === 0) return code.slice(open, i + 1)
	}
	throw new Error(`${name}'s body does not close`)
}

// How often the pattern `re` matches in `code`.
const occurrences = (code: string, re: RegExp) => code.match(new RegExp(re.source, "g"))?.length ?? 0

function fakeNode(reply: (c: Call) => unknown): Call[] {
	const calls: Call[] = []
	vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
		const c = JSON.parse(init.body) as Call
		calls.push(c)
		return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...(reply(c) as object) }))
	})
	return calls
}

const nodeWith = (values: bigint[]) => (c: Call) => {
	if (c.method === "node_getBlockData") return { result: { blockHash: HASH, header: { globalVariables: { blockNumber: 12 } } } }
	if (c.method === "node_getContract") return { result: { address: REGISTRY, currentContractClassId: REGISTRY_CLASS_ID } }
	const slot = BigInt(c.params[2] as string)
	return { result: `0x${(values[SLOTS.indexOf(slot)] as bigint).toString(16)}` }
}
const node = nodeWith(VALUES)

afterEach(() => vi.unstubAllGlobals())

describe("readRootRecord", () => {
	it("reads the six fields and the pool length at one block hash, and refuses bad input before any request", async () => {
		const calls = fakeNode(node)
		expect(await readRootRecord({ aztecNode: "http://node", registry: REGISTRY, at: 12 })).toEqual({
			sequence: 7n,
			poolRoot: 111n,
			l1Block: 99n,
			rootTime: 1_234n,
			root: ROOT,
			priorRoot: PRIOR,
			poolSize: 5n,
		})
		expect(calls[0]).toMatchObject({ method: "node_getBlockData", params: [12] })
		expect(calls[1]).toMatchObject({ method: "node_getContract" })
		expect(calls[9]).toMatchObject({ method: "node_getBlockData", params: [12] })
		const reads = calls.slice(2, 9)
		// Height and hash: the node checks that pair against the block it reads, and a bare hash it does not.
		expect(reads.map((c) => c.params[0])).toEqual(Array(7).fill({ number: 12, hash: HASH }))
		expect(reads.map((c) => BigInt(c.params[2] as string))).toEqual(SLOTS)

		calls.length = 0
		for (const bad of [
			`0x${"0a".repeat(31)}0`,
			`0x${"0a".repeat(32)}0`,
			`0x${"0A".repeat(32)}`,
			`0x${"f".repeat(64)}`,
			"0a".repeat(32),
		]) {
			await expect(readRootRecord({ aztecNode: "http://node", registry: bad as Hex })).rejects.toBeInstanceOf(RegistryAddressError)
		}
		expect(calls).toEqual([])

		// Asked for one block, the node answers for another (a reorg between its reads): nothing is read.
		const other = fakeNode(node)
		const asked = `0x${"cd".repeat(32)}` as Hex
		await expect(readRootRecord({ aztecNode: "http://node", registry: REGISTRY, at: asked })).rejects.toThrow(
			`answered ${HASH} for ${asked}`,
		)
		expect(other.map((c) => c.method)).toEqual(["node_getBlockData"])
		await expect(readRootRecord({ aztecNode: "http://node", registry: REGISTRY, at: 13 })).rejects.toThrow("answered block 12 for 13")
		const upper = `0x${HASH.slice(2).toUpperCase()}` as Hex
		await expect(readRootRecord({ aztecNode: "http://node", registry: REGISTRY, at: upper })).resolves.toMatchObject({ root: ROOT })

		const storage = (answer: object) => (c: Call) => (c.method === "node_getPublicStorageAt" ? answer : node(c))
		fakeNode(storage({ error: { message: "pruned" } }))
		await expect(readRootRecord({ aztecNode: "http://node", registry: REGISTRY })).rejects.toThrow(
			"node_getPublicStorageAt: node error (1 attempt)",
		)
		fakeNode(storage({ result: `0x1${"0".repeat(16)}` }))
		await expect(readRootRecord({ aztecNode: "http://node", registry: REGISTRY })).rejects.toThrow("sequence out of range")
		fakeNode(nodeWith([7n, 111n, 99n, 1_234n, ROOT, PRIOR, 2n ** 32n]))
		await expect(readRootRecord({ aztecNode: "http://node", registry: REGISTRY })).rejects.toThrow("poolSize out of range")
		fakeNode(nodeWith([7n, 111n, 99n, 1_234n, ROOT, PRIOR, 0n]))
		await expect(readRootRecord({ aztecNode: "http://node", registry: REGISTRY })).rejects.toThrow("RootMismatch: poolSize")
		// Two blocks' slots: the new pool root beside the old root.
		fakeNode(nodeWith([7n, 112n, 99n, 1_234n, ROOT, PRIOR, 5n]))
		await expect(readRootRecord({ aztecNode: "http://node", registry: REGISTRY })).rejects.toThrow("RootMismatch: root")
		// A reset that kept a prior root is no record the registry holds.
		fakeNode(nodeWith([8n, 0n, 0n, 0n, 0n, PRIOR, 0n]))
		await expect(readRootRecord({ aztecNode: "http://node", registry: REGISTRY })).rejects.toThrow("RootMismatch: priorRoot")
	})

	it("refuses a registry of any class but REGISTRY_CLASS_ID, at the anchor, before reading a slot", async () => {
		const EARLIER = "0x0199a182f6f4e5d6ecd0392232d73d762397114eb0f1771cdb434ece06f10c8b"
		for (const [instance, found] of [
			[null, null],
			[{ address: REGISTRY, currentContractClassId: EARLIER }, EARLIER],
		] as const) {
			const calls = fakeNode((c) => (c.method === "node_getContract" ? { result: instance } : node(c)))
			const err = await readRootRecord({ aztecNode: "http://node", registry: REGISTRY, at: 12 }).catch((e: unknown) => e)
			expect(err, String(found)).toBeInstanceOf(RegistryClassError)
			expect((err as RegistryClassError).found).toBe(found)
			expect(calls.filter((c) => c.method === "node_getPublicStorageAt")).toEqual([])
			expect(calls[1]).toEqual({ jsonrpc: "2.0", id: 1, method: "node_getContract", params: [REGISTRY, { number: 12, hash: HASH }] })
		}
	})

	it("refuses a record read after another block replaced the anchor's at its height", async () => {
		// The node passes its hash check on A, B replaces A at height 12, and every slot then reads B's own consistent record.
		const B = `0x${"de".repeat(32)}`
		const ofB = nodeWith([8n, 113n, 100n, 1_300n, registryRoot(113n), 0n, 6n])
		let looked = 0
		const calls = fakeNode((c) => {
			if (c.method !== "node_getBlockData") return ofB(c)
			looked++
			return { result: { blockHash: looked === 1 ? HASH : B, header: { globalVariables: { blockNumber: 12 } } } }
		})
		await expect(readRootRecord({ aztecNode: "http://node", registry: REGISTRY })).rejects.toThrow(
			`block 12 became ${B} while ${HASH} was read`,
		)
		expect(calls.map((c) => c.method)).toEqual([
			"node_getBlockData",
			"node_getContract",
			...Array(7).fill("node_getPublicStorageAt"),
			"node_getBlockData",
		])
	})

	it("reads through a node that closes each kept-alive connection on its next request", async () => {
		let closed = 0
		const server = createServer((req, res) => {
			const socket = req.socket as typeof req.socket & { served?: boolean }
			if (socket.served) {
				closed++
				return void socket.destroy()
			}
			socket.served = true
			let body = ""
			req.on("data", (c) => {
				body += c
			})
			req.on("end", () => {
				res.setHeader("content-type", "application/json")
				res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...(node(JSON.parse(body) as Call) as object) }))
			})
		})
		await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
		onTestFinished(
			() =>
				new Promise<void>((done) => {
					server.close(() => done())
					server.closeAllConnections()
				}),
		)
		const { port } = server.address() as AddressInfo
		const read = () => readRootRecord({ aztecNode: `http://127.0.0.1:${port}`, registry: REGISTRY })
		expect((await read()).sequence).toBe(7n)
		expect((await read()).sequence).toBe(7n)
		expect(closed).toBeGreaterThan(0)
	})

	describe("retry", () => {
		const URL_ = "https://node.example/v2/secretkey123"
		type Sent = { method: string; params: unknown[]; body: string; keepalive?: boolean }
		/** Stubs `fetch` with `answer`, which may throw or return a Response; records every request. */
		const stub = (answer: (c: Sent, n: number, signal: AbortSignal) => Response | Promise<Response>) => {
			const sent: Sent[] = []
			vi.stubGlobal("fetch", async (_url: string, init: { body: string; keepalive?: boolean; signal: AbortSignal }) => {
				const c = { ...(JSON.parse(init.body) as Call), body: init.body, keepalive: init.keepalive }
				sent.push(c)
				return answer(c, sent.length, init.signal)
			})
			return sent
		}
		const json = (o: object) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...o }))
		const broken = (status: number) =>
			new Response(
				new ReadableStream({
					pull: (c) => c.error(new TypeError(`reset at ${URL_}`)),
				}),
				{ status },
			)
		/** Settles only when its signal aborts, with the signal's reason, as `fetch` does. */
		const never = (_: Sent, __: number, signal: AbortSignal) =>
			new Promise<Response>((_ok, fail) => signal.addEventListener("abort", () => fail(signal.reason)))
		const read = (signal?: AbortSignal) => readRootRecord({ aztecNode: URL_, registry: REGISTRY, signal })
		const outcome = (p: Promise<unknown>) =>
			p.then(
				() => "resolved",
				(e: unknown) => (e instanceof Error ? e.message : String(e)),
			)

		it("retries a transport failure twice with the same body on fresh connections, and quotes neither the runtime nor the URL", async () => {
			vi.useFakeTimers()
			onTestFinished(() => void vi.useRealTimers())
			const reset = Object.assign(new TypeError(`socket closed at ${URL_.replace("node.example", "NODE.example:443")}`), {
				code: "ECONNRESET",
			})
			let sent = stub(() => {
				throw reset
			})
			const exhausted = outcome(read())
			const counts: number[] = []
			for (const step of [249, 1, 998, 1, 1]) {
				await vi.advanceTimersByTimeAsync(step)
				counts.push(sent.length)
			}
			// 250 ms, then 1 s more.
			expect(counts).toEqual([1, 2, 2, 2, 3])
			expect(await exhausted).toBe("node_getBlockData: failed in transport, ECONNRESET (3 attempts)")
			expect(sent.map((c) => c.keepalive)).toEqual([undefined, false, false])
			expect(new Set(sent.map((c) => c.body)).size).toBe(1)

			// A 2xx body that fails mid-read is a transport failure too.
			sent = stub((c, n) => (n === 1 ? broken(200) : json(node(c) as object)))
			const recovered = read()
			await vi.advanceTimersByTimeAsync(250)
			expect((await recovered).sequence).toBe(7n)
			expect(sent).toHaveLength(11)

			// An error status ends the read on its headers: its body, which never ends, is cancelled unread.
			const cancelled = vi.fn()
			const stalled = (status: number) => new Response(new ReadableStream({ cancel: cancelled }), { status })
			const terminal: [string, Parameters<typeof stub>[0], string][] = [
				["its own timeout", never, "node_getBlockData: no answer within 10 s (1 attempt)"],
				[
					"the runtime's timeout",
					() => {
						throw Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } })
					},
					"node_getBlockData: the runtime timed out, UND_ERR_CONNECT_TIMEOUT (1 attempt)",
				],
				[
					"an abort no caller asked for",
					() => {
						throw new DOMException("aborted", "AbortError")
					},
					"node_getBlockData: aborted (1 attempt)",
				],
				["an HTTP status, its body stalled", () => stalled(502), "node_getBlockData: HTTP 502 (1 attempt)"],
				["an answer that is not JSON", () => new Response("<html>"), "node_getBlockData: the answer is not JSON (1 attempt)"],
				[
					"a node error echoing the URL",
					() => json({ error: { code: -32000, message: `bad key secretkey123 at ${URL_}` } }),
					"node_getBlockData: node error -32000 (1 attempt)",
				],
			]
			for (const [name, answer, message] of terminal) {
				sent = stub(answer)
				const failed = outcome(read())
				await vi.advanceTimersByTimeAsync(10_000)
				expect(await failed, name).toBe(message)
				expect(sent, name).toHaveLength(1)
			}
			expect(cancelled).toHaveBeenCalledOnce()

			// A terminal answer after a retry counts both attempts.
			sent = stub((_, n) => {
				if (n === 1) throw new TypeError("socket closed")
				return new Response("down", { status: 503 })
			})
			const late = outcome(read())
			await vi.advanceTimersByTimeAsync(250)
			expect(await late).toBe("node_getBlockData: HTTP 503 (2 attempts)")
		})

		it("throws the caller's own reason at an abort before a request, during one or during a wait, leaving no timer", async () => {
			vi.useFakeTimers()
			onTestFinished(() => void vi.useRealTimers())
			// A reason whose code getter throws: the reader never reads it.
			const reason = Object.defineProperty(new Error("stopped"), "code", {
				get() {
					throw new Error("read the reason")
				},
			})
			const stop = new AbortController()
			stop.abort(reason)
			let sent = stub(() => json({}))
			await expect(read(stop.signal)).rejects.toBe(reason)
			expect(sent).toEqual([])

			for (const answer of [
				never,
				() => {
					throw new TypeError("socket closed")
				},
			]) {
				const later = new AbortController()
				// A listener of the caller's, added first, that keeps later listeners from hearing the abort.
				later.signal.addEventListener("abort", (e) => e.stopImmediatePropagation())
				sent = stub(answer)
				const aborted = read(later.signal).catch((e: unknown) => e)
				await vi.advanceTimersByTimeAsync(100)
				later.abort(reason)
				expect(await aborted).toBe(reason)
				expect(vi.getTimerCount()).toBe(0)
				await vi.advanceTimersByTimeAsync(2_000)
				expect(sent).toHaveLength(1)
			}
		})

		it("ends the other slot reads, in flight or waiting, once one fails or the caller aborts", async () => {
			vi.useFakeTimers()
			onTestFinished(() => void vi.useRealTimers())
			let open = 0
			const slots = (first: Parameters<typeof stub>[0]) =>
				stub((c, n, signal) => {
					if (c.method !== "node_getPublicStorageAt") return json(node(c) as object)
					if (BigInt(c.params[2] as string) === SLOTS[0]) return first(c, n, signal)
					// The others alternate: a reset that waits to retry, or a request still in flight.
					if (n % 2 === 0) throw new TypeError("socket closed")
					open++
					signal.addEventListener("abort", () => open--)
					return never(c, n, signal)
				})
			const storage = (sent: Sent[]) => sent.filter((c) => c.method === "node_getPublicStorageAt")

			let sent = slots(() => json({ error: { code: -32001 } }))
			expect(await outcome(read())).toBe("node_getPublicStorageAt: node error -32001 (1 attempt)")
			await vi.advanceTimersByTimeAsync(15_000)
			expect([storage(sent).length, open, vi.getTimerCount()]).toEqual([7, 0, 0])

			const stop = new AbortController()
			const reason = new Error("stopped")
			sent = slots(never)
			const aborted = read(stop.signal).catch((e: unknown) => e)
			await vi.advanceTimersByTimeAsync(100)
			stop.abort(reason)
			expect(await aborted).toBe(reason)
			await vi.advanceTimersByTimeAsync(15_000)
			expect([storage(sent).length, open, vi.getTimerCount()]).toEqual([7, 0, 0])
		})

		it("without AbortSignal.any, removes every listener it puts on the caller's signal", async () => {
			const any = AbortSignal.any
			Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true })
			onTestFinished(() => void Object.defineProperty(AbortSignal, "any", { value: any, configurable: true, writable: true }))
			const caller = new AbortController()
			const add = vi.spyOn(caller.signal, "addEventListener")
			const remove = vi.spyOn(caller.signal, "removeEventListener")
			stub((c) => json(node(c) as object))
			expect((await read(caller.signal)).sequence).toBe(7n)
			expect(add.mock.calls.length).toBeGreaterThan(0)
			expect(remove.mock.calls.length).toBe(add.mock.calls.length)
		})

		it("retries a slot read at the same anchor, and still refuses a block that replaced the anchor meanwhile", async () => {
			vi.useFakeTimers()
			onTestFinished(() => void vi.useRealTimers())
			const B = `0x${"de".repeat(32)}`
			let looked = 0
			let slotFailed = false
			const sent = stub((c) => {
				if (c.method === "node_getBlockData") {
					looked++
					return json({ result: { blockHash: looked === 1 ? HASH : B, header: { globalVariables: { blockNumber: 12 } } } })
				}
				if (c.method === "node_getPublicStorageAt" && BigInt(c.params[2] as string) === SLOTS[3] && !slotFailed) {
					slotFailed = true
					throw new TypeError("socket closed")
				}
				return json(node(c) as object)
			})
			const failed = outcome(read())
			await vi.advanceTimersByTimeAsync(250)
			expect(await failed).toBe(`node_getBlockData: block 12 became ${B} while ${HASH} was read`)
			const slot3 = sent.filter((c) => c.method === "node_getPublicStorageAt" && BigInt(c.params[2] as string) === SLOTS[3])
			expect(slot3.map((c) => c.params[0])).toEqual([
				{ number: 12, hash: HASH },
				{ number: 12, hash: HASH },
			])
		})
	})

	it("accepts only records the registry can write: a post, or set_poster's reset", () => {
		const posted: RootRecord = {
			sequence: 7n,
			poolRoot: 111n,
			l1Block: 99n,
			rootTime: 1_234n,
			root: ROOT,
			priorRoot: PRIOR,
			poolSize: 5n,
		}
		const reset: RootRecord = { sequence: 8n, poolRoot: 0n, l1Block: 0n, rootTime: 0n, root: 0n, priorRoot: 0n, poolSize: 0n }
		for (const ok of [posted, reset, { ...reset, sequence: 0n }]) expect(() => checkRootRecord(ok)).not.toThrow()
		for (const [bad, field] of [
			[{ ...reset, root: ROOT }, "root"],
			[{ ...reset, priorRoot: PRIOR }, "priorRoot"],
			[{ ...reset, l1Block: 1n }, "l1Block"],
			[{ ...reset, rootTime: 1n }, "rootTime"],
			[{ ...reset, poolSize: 1n }, "poolSize"],
			[{ ...posted, root: 0n }, "root"],
			// The pool root on the right of 0: no label path ends there.
			[{ ...posted, root: circomPoseidon2(0n, 111n) }, "root"],
			[{ ...posted, poolSize: 0n }, "poolSize"],
		] as const) {
			expect(() => checkRootRecord(bad), field).toThrow(`RootMismatch: ${field}`)
		}
	})

	it("pins Noir source without its comments or string contents", () => {
		expect(stripNoir('a /* b /* c */ d */ e // f\ng "h // i" r#"j"/*"# k')).toBe('a   e  \ng "" "" k')
	})

	it("is pinned to the registry's artifact slots, its sizes slot and label_check constants", () => {
		const artifact = JSON.parse(readFileSync(join(REGISTRY_DIR, "target/asp_registry-AspRootRegistry.json"), "utf8"))
		const layout = artifact.outputs.globals.storage[0].value.fields[1].value.fields as {
			name: string
			value: { fields: { value: { value: string } }[] }
		}[]
		const slot = (name: string) => BigInt(`0x${layout.find((f) => f.name === name)!.value.fields[0]!.value.value}`)
		expect(slot("current")).toBe(ROOT_RECORD_SLOT)
		const main = noirFile(join(REGISTRY_DIR, "src/main.nr"))
		expect(BigInt(main.match(/pub global SIZES_SLOT: Field = (0x[0-9a-f]+);/)![1]!)).toBe(SIZES_SLOT)

		const nr = noirFile(join(REGISTRY_DIR, "src/label_check.nr"))
		const global = (name: string) => BigInt(nr.match(new RegExp(`pub global ${name}: u64 = (\\d+);`))![1]!)
		expect([MAX_OBSERVATION_LAG, SPEND_WINDOW]).toEqual(["MAX_OBSERVATION_LAG", "SPEND_WINDOW"].map(global))
		// The list limit is pp_hash's subtree depth, imported and named nowhere else, and that depth is ours.
		expect(main).toMatch(/\buse pp_hash::\{[^{}]*\bMAX_SUBTREE_DEPTH\b[^{}]*\};/)
		expect(occurrences(main, /\bglobal MAX_LIST_SIZE: u32 = 1 << MAX_SUBTREE_DEPTH;/)).toBe(1)
		expect(occurrences(main, /\bMAX_SUBTREE_DEPTH\b/)).toBe(2)
		const ppHash = noirFile(join(REGISTRY_DIR, "../pp_hash/src/lib.nr"))
		const depth = [...ppHash.matchAll(/\bpub global MAX_SUBTREE_DEPTH: u32 = (\d+);/g)]
		expect(depth).toHaveLength(1)
		expect(Number(depth[0]![1])).toBe(MAX_SUBTREE_DEPTH)
		expect(MAX_LEAVES).toBe(2 ** MAX_SUBTREE_DEPTH)
	})

	it("reads each field where the artifact's getters lay it out, so a reorder on either side fails here", () => {
		const artifact = JSON.parse(readFileSync(join(REGISTRY_DIR, "target/asp_registry-AspRootRegistry.json"), "utf8"))
		type AbiType = { kind: string; sign?: string; width?: number }
		const returned = (fn: string) =>
			artifact.functions.find((f: { name: string }) => f.name === fn).abi.return_type.abi_type as {
				path: string
				fields: { name: string; type: AbiType }[]
			}
		const typeOf = (t: AbiType) =>
			t.kind === "field" ? "Field" : t.kind === "integer" && t.sign === "unsigned" ? `u${t.width}` : t.kind
		// The ABI lists a struct's fields in declared order, the order a derived `Packable` stores them in; a
		// hand-written one could store them in another order behind the same ABI.
		const sources = readdirSync(join(REGISTRY_DIR, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".nr"))
		const code = (f: string) => noirFile(join(REGISTRY_DIR, "src", f))
		const crate = sources.map(code).join("\n")
		const production = sources
			.filter((f) => !f.startsWith("test"))
			.map(code)
			.join("\n")
		const main = code("main.nr")
		for (const name of ["RootRecord", "ListSizes"]) {
			expect(occurrences(main, new RegExp(`#\\[derive\\([^)]*\\bPackable\\b[^)]*\\)\\]\\s*pub struct ${name} \\{`)), name).toBe(1)
			expect(crate, name).not.toMatch(new RegExp(`\\bimpl\\b[^{]*\\bPackable\\b[^{]*\\bfor\\s+${name}\\b`))
		}
		const expected = (fn: string, path: string, base: bigint) => {
			const struct = returned(fn)
			expect(struct.path).toBe(path)
			return struct.fields.map((f, i) => ({ noir: f.name, type: typeOf(f.type), slot: base + BigInt(i) }))
		}
		const record = expected("get_current", "AspRootRegistry::RootRecord", ROOT_RECORD_SLOT)
		const sizes = expected("get_sizes", "AspRootRegistry::ListSizes", SIZES_SLOT)
		expect(RECORD_LAYOUT.map(({ noir, type, slot }) => ({ noir, type, slot }))).toEqual([...record, ...sizes])
		// The getters must read what the reader reads: `current` as `WithHash` over the whole record, the sizes at
		// SIZES_SLOT. The TXE suite pins the raw sizes words themselves (`raw_sizes`).
		expect(occurrences(main, new RegExp(`\\bpub global RECORD_FIELDS: u32 = ${record.length};`))).toBe(1)
		expect(occurrences(main, /\bcurrent: PublicMutable<WithHash<RootRecord, RECORD_FIELDS>, Context>,/)).toBe(1)
		expect(occurrences(main, /\bfn get_sizes\(\) -> ListSizes \{\s*read_sizes\(self\.context\)\s*\}/)).toBe(1)
		expect(
			occurrences(main, /\bfn read_sizes\(context: PublicContext\) -> ListSizes \{\s*context\.storage_read\(SIZES_SLOT\)\s*\}/),
		).toBe(1)
		expect(
			occurrences(
				main,
				/\bfn write_sizes\(context: PublicContext, sizes: ListSizes\) \{\s*context\.storage_write\(SIZES_SLOT, sizes\);\s*\}/,
			),
		).toBe(1)
		// The sizes slot is named only where it is declared, read and written, and its value only where declared,
		// so no other access (a raw one, an alias) reaches it; `write_sizes` is defined once and called once by
		// each function that stores a record.
		expect(occurrences(production, /\bSIZES_SLOT\b/)).toBe(3)
		expect(occurrences(production, new RegExp(`\\b0x0*${SIZES_SLOT.toString(16)}\\b`, "i"))).toBe(1)
		expect(occurrences(production, /\bwrite_sizes\(/)).toBe(3)
		for (const fn of ["post_root", "set_poster"]) {
			expect(occurrences(fnBody(main, fn), /\bwrite_sizes\(self\.context, ListSizes \{/), fn).toBe(1)
		}

		const sample: RootRecord = { sequence: 0n, poolRoot: 0n, l1Block: 0n, rootTime: 0n, root: 0n, priorRoot: 0n, poolSize: 0n }
		expect(RECORD_LAYOUT.map((e) => e.field).sort()).toEqual(Object.keys(sample).sort())
	})
})

/** Every module specifier in `file`, `import type` included: TypeScript resolves it, so a consumer's typecheck needs the package. */
function specifiers(file: string): string[] {
	const out: string[] = []
	const visit = (n: ts.Node) => {
		if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
			out.push(n.moduleSpecifier.text)
		} else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
			const arg = n.arguments[0]
			out.push(arg && ts.isStringLiteral(arg) ? arg.text : "<non-literal import()>")
		}
		ts.forEachChild(n, visit)
	}
	visit(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest))
	return out
}

it("the package imports nothing but @pp/bridge-spec's root entry", () => {
	const sources = readdirSync(__dirname).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
	const bare = new Set(sources.flatMap((f) => specifiers(join(__dirname, f))).filter((s) => !s.startsWith("./")))
	expect([...bare]).toEqual(["@pp/bridge-spec"])
	expect(Object.keys(pkg.dependencies)).toEqual(["@pp/bridge-spec"])
})
