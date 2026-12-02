import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { type AspSnapshot, MAX_ROOT_AGE, type RootRecord, serializeAspSnapshot } from "@pp/label-paths"

type Lists = { poolRoot: bigint; birthRoot: bigint; poolSize: bigint; birthSize: bigint }
type Held = Lists & { rootTime: bigint; body: string }

const sameLists = (a: Lists, b: Lists) =>
	a.poolRoot === b.poolRoot && a.birthRoot === b.birthRoot && a.poolSize === b.poolSize && a.birthSize === b.birthSize

/** A serialized snapshot not yet served: `install` puts it in the book. */
export type Prepared = { sequence: bigint; held: Held }

/**
 * Bodies held at one sequence, each a full pair of lists. More than one is a send whose wait timed out and that may
 * still land, beside a later post at that sequence with other lists, so a fifth comes only after four sends in a row
 * there timed out while the lists kept moving. It drops the oldest.
 */
export const MAX_HELD_PER_SEQUENCE = 4

/** Snapshots this process can back: the ones it posted and the record it found current at start, while a transaction can use them. */
export class SnapshotBook {
	/** Per sequence, oldest first: the body a record there matched, or one per send there not yet resolved. */
	private readonly held = new Map<bigint, Held[]>()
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

	/**
	 * Holds a prepared body beside the others at its sequence, replacing one with the same lists, whose body is
	 * the same, and keeping the later `rootTime` of the two. Past {@link MAX_HELD_PER_SEQUENCE} the oldest is
	 * dropped and its lists returned: a record that lands on that send then has no body here until the next post.
	 */
	install(p: Prepared): Lists | undefined {
		const before = this.held.get(p.sequence) ?? []
		const same = before.find((h) => sameLists(h, p.held))
		const held = before.filter((h) => h !== same)
		held.push(same && same.rootTime > p.held.rootTime ? { ...p.held, rootTime: same.rootTime } : p.held)
		this.held.set(p.sequence, held)
		return held.length > MAX_HELD_PER_SEQUENCE ? held.shift() : undefined
	}

	/**
	 * Run right after `setCurrent` of the same record: drops each body whose spends can no longer land
	 * (`rootTime + MAX_ROOT_AGE` before Aztec's `now`), except the record's and newer ones, which are sends
	 * not yet checkpointed or failed ones that a retry can overwrite. Below the record, sends never resolved
	 * at one sequence are dropped together: the record moved past before a read could tell which landed.
	 */
	prune(now: bigint, recordSequence: bigint): void {
		for (const [sequence, held] of this.held) {
			if (sequence >= recordSequence) continue
			const [only] = held
			if (held.length > 1 || !only || only.rootTime + MAX_ROOT_AGE < now) this.held.delete(sequence)
		}
	}

	has(sequence: bigint): boolean {
		return this.held.has(sequence)
	}

	/**
	 * Points `/latest` at the registry's current record, or at nothing when this process holds no snapshot
	 * with its roots and lengths, as after `set_poster` clears the record at the next sequence. Keeps only the
	 * body that matches at the record's sequence.
	 */
	setCurrent(r: Pick<RootRecord, "sequence" | "poolRoot" | "birthRoot" | "poolSize" | "birthSize" | "rootTime">): void {
		const held = this.held.get(r.sequence)
		const match = held?.find((h) => sameLists(h, r))
		// Another record under this sequence means each body held there is a send that lost, to another post or to
		// a reset; the last post's body, under an older sequence, keeps serving older anchors.
		if (held && !match) this.held.delete(r.sequence)
		if (match) {
			this.held.set(r.sequence, [match])
			if (r.rootTime > match.rootTime) match.rootTime = r.rootTime
		}
		this.current = match ? r.sequence : null
	}

	/** Two or more bodies at one sequence are sends not yet resolved there, so none is served until one is. */
	body(sequence: bigint | "latest"): string | undefined {
		const n = sequence === "latest" ? this.current : sequence
		const held = n === null ? undefined : this.held.get(n)
		return held?.length === 1 ? held[0]?.body : undefined
	}

	/** Whether `/latest` serves exactly `sequence`'s snapshot. */
	servesLatest(sequence: bigint): boolean {
		return this.current === sequence && this.body(sequence) !== undefined
	}
}

export type Reply = { status: number; headers: Record<string, string>; body: string }

const HEADERS = {
	"cache-control": "no-store",
	"access-control-allow-origin": "*",
	"cross-origin-resource-policy": "cross-origin",
}
const SEQUENCE = /^\/v1\/snapshots\/([1-9][0-9]{0,19})$/

/**
 * The two snapshot routes. The query string is dropped unread, so no request can name a label; the page
 * verifies both lists of a snapshot when it downloads it, so whether it downloads again does not depend
 * on a label either.
 */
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
