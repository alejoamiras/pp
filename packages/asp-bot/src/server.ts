import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { type AspSnapshot, MAX_ROOT_AGE, type RootRecord, serializeAspSnapshot } from "@pp/label-paths"

type Held = { poolRoot: bigint; birthRoot: bigint; poolSize: bigint; birthSize: bigint; rootTime: bigint; body: string }

/** A serialized snapshot not yet served: `install` puts it in the book. */
export type Prepared = { sequence: bigint; held: Held }

/** Snapshots this process can back: the ones it posted and the record it found current at start, while a transaction can use them. */
export class SnapshotBook {
	private readonly held = new Map<bigint, Held>()
	private current: bigint | null = null

	/**
	 * `rootTime` is the post's until a record under its sequence matches with a later one. A body never
	 * matched keeps it, which is early only if a second sender on the poster account, an unsupported setup,
	 * won that sequence. Throws if the snapshot's roots do not rebuild.
	 */
	hold(s: AspSnapshot, rootTime: bigint): void {
		this.install(this.prepare(s, rootTime))
	}

	/** Serializes `s`, which rebuilds both trees, and changes nothing the book serves. Throws as `hold` does. */
	prepare(s: AspSnapshot, rootTime: bigint): Prepared {
		const body = serializeAspSnapshot(s)
		const [poolSize, birthSize] = [BigInt(s.poolLeaves.length), BigInt(s.birthLeaves.length)]
		return { sequence: s.sequence, held: { poolRoot: s.poolRoot, birthRoot: s.birthRoot, poolSize, birthSize, rootTime, body } }
	}

	/** Serves a prepared body under its sequence, replacing one held there. */
	install(p: Prepared): void {
		this.held.set(p.sequence, p.held)
	}

	/**
	 * Run right after `setCurrent` of the same record: drops each body whose spends can no longer land
	 * (`rootTime + MAX_ROOT_AGE` before Aztec's `now`), except the record's and newer ones, which are a send
	 * not yet checkpointed or a failed one that a retry can overwrite.
	 */
	prune(now: bigint, recordSequence: bigint): void {
		for (const [sequence, h] of this.held) {
			if (sequence < recordSequence && h.rootTime + MAX_ROOT_AGE < now) this.held.delete(sequence)
		}
	}

	has(sequence: bigint): boolean {
		return this.held.has(sequence)
	}

	/**
	 * Points `/latest` at the registry's current record, or at nothing when this process holds no snapshot
	 * with its roots and lengths, as after `set_poster` clears the record at the next sequence.
	 */
	setCurrent(r: Pick<RootRecord, "sequence" | "poolRoot" | "birthRoot" | "poolSize" | "birthSize" | "rootTime">): void {
		const h = this.held.get(r.sequence)
		const same =
			h !== undefined &&
			h.poolRoot === r.poolRoot &&
			h.birthRoot === r.birthRoot &&
			h.poolSize === r.poolSize &&
			h.birthSize === r.birthSize
		// Another record under this sequence means the held body is a send that lost, to another post or to a
		// reset; the last post's body, under an older sequence, keeps serving older anchors.
		if (h && !same) this.held.delete(r.sequence)
		if (same && r.rootTime > h.rootTime) h.rootTime = r.rootTime
		this.current = same ? r.sequence : null
	}

	body(sequence: bigint | "latest"): string | undefined {
		const n = sequence === "latest" ? this.current : sequence
		return n === null ? undefined : this.held.get(n)?.body
	}

	/** Whether `/latest` serves exactly `sequence`'s snapshot. */
	servesLatest(sequence: bigint): boolean {
		return this.current === sequence && this.held.has(sequence)
	}
}

export type Reply = { status: number; headers: Record<string, string>; body: string }

const HEADERS = {
	"cache-control": "no-store",
	"access-control-allow-origin": "*",
	"cross-origin-resource-policy": "cross-origin",
}
const SEQUENCE = /^\/v1\/snapshots\/([1-9][0-9]{0,19})$/

/** The two snapshot routes. The query string is dropped unread, so no request can name a label. */
export function respond(method: string, url: string, book: SnapshotBook): Reply {
	if (method !== "GET") return { status: 405, headers: { ...HEADERS, allow: "GET" }, body: "" }
	const path = url.split("?", 1)[0]
	const digits = path?.match(SEQUENCE)?.[1]
	const body = path === "/v1/snapshots/latest" ? book.body("latest") : digits ? book.body(BigInt(digits)) : undefined
	if (body === undefined) return { status: 404, headers: HEADERS, body: "" }
	return { status: 200, headers: { ...HEADERS, "content-type": "application/json" }, body }
}

/** Listens on 127.0.0.1; `port` 0 picks a free one, reported in `url`. */
export async function serve(book: SnapshotBook, port = 0): Promise<{ url: string; port: number; close(): Promise<void> }> {
	const server: Server = createServer((req, res) => {
		const r = respond(req.method ?? "", req.url ?? "/", book)
		res.writeHead(r.status, r.headers).end(r.body)
	})
	await new Promise<void>((ok, fail) => server.once("error", fail).listen(port, "127.0.0.1", ok))
	const bound = (server.address() as AddressInfo).port
	return {
		url: `http://127.0.0.1:${bound}`,
		port: bound,
		close: () => new Promise((ok, fail) => server.close((e) => (e ? fail(e) : ok()))),
	}
}
