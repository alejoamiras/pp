/** The stack's allow list against an in-process node, list server and workers, for the tests that drive it. */
import { aspLeaf, buildLeanImt, registryRoot } from "@pp/bridge-spec"
import { RECORD_LAYOUT, REGISTRY_CLASS_ID, type RootRecord, serializeAspSnapshot } from "@pp/label-paths"
import { vi } from "vitest"
import { type JobWorker, stackAllowList } from "../data/adapters/allow-list"
import { snapshotJobs } from "../data/adapters/snapshot-jobs"
import type { JobReply, JobRequest } from "../data/adapters/snapshot-protocol"
import type { Timer } from "../data/ports"
import { virtualTimer } from "./timer"

export const NODE = "http://127.0.0.1:8080"
export const BOT = "http://127.0.0.1:9090"
export const REGISTRY = `0x${"0a".repeat(32)}` as const
export const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`

export const poolLeaves = [11n, 22n].map(aspLeaf)
export const poolRoot = buildLeanImt(poolLeaves).root
export const recordOf = (sequence: bigint, rootTime = 1_000n): RootRecord => ({
	sequence,
	root: registryRoot(poolRoot),
	priorRoot: 0n,
	poolRoot,
	l1Block: 3n,
	rootTime,
	poolSize: 2n,
})
export const body = (sequence: bigint, declared = poolRoot) =>
	JSON.stringify({
		...JSON.parse(serializeAspSnapshot({ sequence, poolRoot, poolLeaves })),
		poolRoot: String(declared),
	})

/** A request held until its signal aborts, as a real one ends then. */
const heldUntilAbort = (signal?: AbortSignal | null) =>
	new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))

/**
 * A node that answers `latest` with `tip`, block data by hash or height, the registry's class as `classId` (no
 * contract for `null`), storage by hash, and a bot that serves `snapshots`; every request is logged.
 */
export function chain(now: () => number = () => 0) {
	const blocks = new Map<string, { number?: number; timestamp: number; record: RootRecord }>()
	const snapshots = new Map<bigint, string>()
	const s = {
		tip: "",
		blocks,
		snapshots,
		holdBot: false,
		holdNode: false,
		classId: REGISTRY_CLASS_ID as string | null,
		rpc: [] as { method: string; params: unknown[] }[],
		/** Each node request's signal, in order. */
		signals: [] as (AbortSignal | null | undefined)[],
		bot: [] as string[],
		/** When each bot request came, on `now`. */
		botAt: [] as number[],
		/** Runs once, right after a block-data answer: a new block can land between the two reads. */
		afterBlockData: null as (() => void) | null,
		/** Runs once, right after a bot answer: a post can land between a download and the read after it. */
		afterBot: null as (() => void) | null,
	}
	const field = (v: bigint) => `0x${v.toString(16)}`
	const botAnswer = (url: string): Response | Promise<Response> => {
		s.bot.push(url.slice(BOT.length))
		s.botAt.push(now())
		if (s.holdBot) return new Promise<Response>(() => {})
		const text = snapshots.get(BigInt(url.split("/").at(-1) as string))
		const next = s.afterBot
		s.afterBot = null
		next?.()
		return text === undefined ? new Response(null, { status: 404 }) : new Response(text)
	}
	const fetchFn = (async (url: string, init?: RequestInit) => {
		if (url.startsWith(BOT)) return botAnswer(url)
		const { method, params } = JSON.parse(init?.body as string) as { method: string; params: unknown[] }
		s.rpc.push({ method, params })
		s.signals.push(init?.signal)
		if (s.holdNode) return heldUntilAbort(init?.signal)
		const at = (p: unknown) =>
			p === "latest"
				? s.tip
				: typeof p === "number"
					? ([...blocks].find(([, b]) => b.number === p)?.[0] ?? "")
					: (p as { hash: string }).hash
		if (method === "node_getBlockData") {
			const h = at(params[0])
			const b = blocks.get(h)
			const answer = Response.json({
				result: b ? { blockHash: h, header: { globalVariables: { blockNumber: b.number, timestamp: b.timestamp } } } : null,
			})
			const next = s.afterBlockData
			s.afterBlockData = null
			next?.()
			return answer
		}
		if (method === "node_getContract")
			return Response.json({ result: s.classId === null ? null : { currentContractClassId: s.classId } })
		const r = blocks.get(at(params[0]))?.record as RootRecord
		const read = RECORD_LAYOUT.find((e) => e.slot === BigInt(params[2] as string))
		return Response.json({ result: field(r[read?.field as keyof RootRecord]) })
	}) as typeof fetch
	const post = (n: number, timestamp: number, record: RootRecord) => {
		blocks.set(hash(n), { number: n, timestamp, record })
		s.tip = hash(n)
	}
	return { s, fetchFn, post }
}

/**
 * In-process workers over the real job code; `hold` keeps each check, the record's too, unanswered until a `release`,
 * and `holdLoads` each load until a `releaseLoads`; `holds` switches both for requests to come, and `free` ends them and
 * releases every request held. `afterReply` runs right after each answer reaches the page.
 */
export function workers(o: { hold?: boolean; holdLoads?: boolean } = {}) {
	const holds = { hold: o.hold ?? false, holdLoads: o.holdLoads ?? false }
	const made: { requests: JobRequest[]; terminated: boolean; crash(): void; release(): void; releaseLoads(): void }[] = []
	const hooks = { afterReply: null as ((reply: JobReply) => void) | null }
	const factory = (): JobWorker => {
		let crash = () => {}
		let reply: Parameters<JobWorker["onReply"]>[0] = () => {}
		const jobs = snapshotJobs((r) => {
			reply(r)
			hooks.afterReply?.(r)
		})
		let released = 0
		const release = () => {
			const checks = log.requests.filter((req) => req.kind !== "load")
			for (const req of checks.slice(released)) jobs.handle(req)
			released = checks.length
		}
		let loadsReleased = 0
		const releaseLoads = () => {
			const loads = log.requests.filter((q) => q.kind === "load")
			for (const req of loads.slice(loadsReleased)) jobs.handle(req)
			loadsReleased = loads.length
		}
		const log = { requests: [] as JobRequest[], terminated: false, crash: () => crash(), release, releaseLoads }
		made.push(log)
		return {
			post(req) {
				log.requests.push(req)
				const held = req.kind === "load" ? holds.holdLoads : holds.hold
				if (!held) queueMicrotask(() => jobs.handle(req))
			},
			onReply(f) {
				reply = f
			},
			onError(f) {
				crash = f
			},
			terminate() {
				log.terminated = true
			},
		}
	}
	const free = () => {
		holds.hold = false
		holds.holdLoads = false
		for (const w of made) {
			w.release()
			w.releaseLoads()
		}
	}
	return {
		made,
		hooks,
		holds,
		free,
		factory,
		loads: () => made.flatMap((w) => w.requests).filter((r) => r.kind === "load").length,
	}
}

/** The stack's allow list over `chain` and `workers`, on `timer`; `fetch` is stubbed with the chain's own. */
export function rig<T extends Timer = ReturnType<typeof virtualTimer>>(
	o: { hold?: boolean; holdLoads?: boolean } = {},
	timer: T = virtualTimer() as unknown as T,
) {
	const c = chain(() => timer.now())
	const w = workers(o)
	vi.stubGlobal("fetch", c.fetchFn)
	const port = stackAllowList({ nodeUrl: NODE, registry: REGISTRY, botUrl: BOT, timer, worker: w.factory, fetch: c.fetchFn })
	return { ...c, w, timer, port }
}

export type Rig<T extends Timer = ReturnType<typeof virtualTimer>> = ReturnType<typeof rig<T>>

/** `leaves` as one pool list at `sequence`, its snapshot served, declaring `declared` for its root; its record. */
export function listOf(
	r: { s: { snapshots: Map<bigint, string> } },
	sequence: bigint,
	leaves: bigint[],
	priorRoot: bigint,
	declared?: bigint,
): RootRecord {
	const hashed = leaves.map(aspLeaf)
	const root = buildLeanImt(hashed).root
	const text = serializeAspSnapshot({ sequence, poolRoot: root, poolLeaves: hashed })
	r.s.snapshots.set(sequence, JSON.stringify({ ...JSON.parse(text), poolRoot: String(declared ?? root) }))
	return { ...recordOf(sequence), root: registryRoot(root), priorRoot, poolRoot: root, poolSize: BigInt(leaves.length) }
}
