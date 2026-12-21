import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import type { AspRecordBindingV1, AspRecordV1 } from "@pp/bridge-spec/aztec/asp-record"
import { type AspSnapshot, combineRoots, type RootRecord, serializeAspSnapshot } from "@pp/label-paths"
import type { SignedRecord } from "./record-signer"

type Lists = { poolRoot: bigint; birthRoot: bigint; poolSize: bigint; birthSize: bigint }
type Held = Lists & { body: string }

const descending = (a: bigint, b: bigint) => (a > b ? -1 : a < b ? 1 : 0)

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

	/** Holds `s` as `install` does. Throws if the snapshot's roots do not rebuild. */
	hold(s: AspSnapshot): void {
		this.install(this.prepare(s))
	}

	/** Serializes `s`, which rebuilds both trees, and changes nothing the book serves. Throws as `hold` does. */
	prepare(s: AspSnapshot): Prepared {
		const body = serializeAspSnapshot(s)
		const [poolSize, birthSize] = [BigInt(s.poolLeaves.length), BigInt(s.birthLeaves.length)]
		return { sequence: s.sequence, held: { poolRoot: s.poolRoot, birthRoot: s.birthRoot, poolSize, birthSize, body } }
	}

	/**
	 * Holds a prepared body beside the others at its sequence, replacing one with the same lists, whose body is
	 * the same. Past {@link MAX_HELD_PER_SEQUENCE} the oldest is dropped and its lists returned: a record that
	 * lands on that send then has no body here until the next post.
	 */
	install(p: Prepared): Lists | undefined {
		const held = (this.held.get(p.sequence) ?? []).filter((h) => !sameLists(h, p.held))
		held.push(p.held)
		this.held.set(p.sequence, held)
		return held.length > MAX_HELD_PER_SEQUENCE ? held.shift() : undefined
	}

	/**
	 * Run right after `setCurrent` of the same record `r`. Below its sequence, keeps only the bodies a spend can
	 * still prove against, one per root: the newest whose combined root is `r.root` or `r.priorRoot`, matched by
	 * root, since a same-root re-post leaves the live prior more than one sequence back. A root the record's own
	 * body serves keeps none below it. So the book stays bounded however often the same lists are re-posted. A
	 * client asking an older sequence of a live root gets a 404 and reads the latest record. A retired prior's
	 * body goes at once: serving it would help build a path the ASP revoked. Sends never resolved at one sequence
	 * go together: the record moved past before a read could tell which landed. The record's sequence and newer
	 * ones stay, as sends not yet checkpointed or failed ones a retry can overwrite.
	 */
	prune(r: Pick<RootRecord, "sequence" | "root" | "priorRoot">): void {
		const resolved = (sequence: bigint) => {
			const held = this.held.get(sequence)
			return held?.length === 1 && held[0] ? combineRoots(held[0].poolRoot, held[0].birthRoot) : null
		}
		const served = new Set([resolved(r.sequence)])
		for (const sequence of [...this.held.keys()].sort(descending)) {
			if (sequence >= r.sequence) continue
			const root = resolved(sequence)
			const live = root !== null && (root === r.root || (r.priorRoot !== 0n && root === r.priorRoot))
			if (live && !served.has(root)) served.add(root)
			else this.held.delete(sequence)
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
	setCurrent(r: Pick<RootRecord, "sequence" | "poolRoot" | "birthRoot" | "poolSize" | "birthSize">): void {
		const held = this.held.get(r.sequence)
		const match = held?.find((h) => sameLists(h, r))
		// Another record under this sequence means each body held there is a send that lost, to another post or to
		// a reset; the last post's body, under an older sequence, keeps serving its root while that root is live.
		if (held && !match) this.held.delete(r.sequence)
		if (match) this.held.set(r.sequence, [match])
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

	/** The sequence and lists `/latest` serves, or `undefined` when it serves nothing. */
	latest(): (Lists & { sequence: bigint }) | undefined {
		const n = this.current
		const held = n === null ? undefined : this.held.get(n)
		return n !== null && held?.length === 1 && held[0] ? { ...held[0], sequence: n } : undefined
	}
}

// A key per field, so a field `AspRecordV1` gains fails the build here instead of vanishing from the route.
const RECORD_FIELDS: Record<keyof AspRecordV1, true> = {
	sequence: true,
	poolRoot: true,
	birthRoot: true,
	l1Block: true,
	rootTime: true,
	root: true,
	priorRoot: true,
}

/**
 * The last record the ASP key signed, in memory only: a restart serves none until the next signature. `binding` is
 * the signer's, which its digest commits to; a client checks the record under the binding it pins, never this one.
 */
export class LatestRecord {
	private last: SignedRecord | null = null

	constructor(private readonly binding: AspRecordBindingV1) {}

	/** The signer's sink: each record replaces the one before. */
	put(r: SignedRecord): void {
		this.last = r
	}

	/**
	 * The body of `/v1/records/latest`: the last record, while its pool and birth lists have the roots and lengths of the
	 * snapshot `/v1/snapshots/latest` serves, named by `snapshot`, so a client never holds a signature for lists it
	 * cannot download. Every number is a decimal string; `signed` is the `signed` member of the signed-lists wire form.
	 */
	body(book: SnapshotBook): string | undefined {
		const served = book.latest()
		const last = this.last
		if (!served || !last) return undefined
		const r = last.signed.record
		const lists = { ...r, poolSize: BigInt(last.lists.pool.length), birthSize: BigInt(last.lists.birth.length) }
		if (!sameLists(lists, served)) return undefined
		const b = this.binding
		return JSON.stringify({
			version: 1,
			binding: { chainId: b.chainId.toString(), rollupVersion: b.rollupVersion.toString(), registry: b.registry },
			snapshot: served.sequence.toString(),
			signed: {
				record: Object.fromEntries(Object.keys(RECORD_FIELDS).map((k) => [k, r[k as keyof AspRecordV1].toString()])),
				signedAt: last.signed.signedAt.toString(),
				signature: last.signed.signature,
			},
		})
	}
}

export type Reply = { status: number; headers: Record<string, string>; body: string }

const HEADERS = {
	"cache-control": "no-store",
	"access-control-allow-origin": "*",
	"cross-origin-resource-policy": "cross-origin",
}
const SEQUENCE = /^\/v1\/snapshots\/([1-9][0-9]{0,19})$/

function routed(path: string | undefined, book: SnapshotBook, latest: LatestRecord | undefined): string | undefined {
	if (path === "/v1/snapshots/latest") return book.body("latest")
	if (path === "/v1/records/latest") return latest?.body(book)
	const digits = path?.match(SEQUENCE)?.[1]
	return digits ? book.body(BigInt(digits)) : undefined
}

/**
 * The two snapshot routes and the record route, which `latest` serves; without it, that route answers 404. The query
 * string is dropped unread, so no request can name a label. The page verifies both lists of a snapshot when it
 * downloads it, before it checks any label.
 */
export function respond(method: string, url: string, book: SnapshotBook, latest?: LatestRecord): Reply {
	if (method !== "GET") return { status: 405, headers: { ...HEADERS, allow: "GET" }, body: "" }
	const body = routed(url.split("?", 1)[0], book, latest)
	if (body === undefined) return { status: 404, headers: HEADERS, body: "" }
	return { status: 200, headers: { ...HEADERS, "content-type": "application/json" }, body }
}

/** Listens on 127.0.0.1; `port` 0 picks a free one, reported in `url`. */
export async function serve(
	book: SnapshotBook,
	port = 0,
	latest?: LatestRecord,
): Promise<{ url: string; port: number; close(): Promise<void> }> {
	const server: Server = createServer((req, res) => {
		const r = respond(req.method ?? "", req.url ?? "/", book, latest)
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
