import { type Hex, RegistryAddressError, readRootRecord, SnapshotError } from "@pp/label-paths"
import { fixed } from "./error-text"
import type { Ports } from "./loop"

/**
 * Whether `e` is in the record reader's own words, which by its contract name a method, a status or a code and
 * never a node's text: a plain `Error` or `RangeError`, or its two classes. Anything else passing through it, a
 * runtime's `TypeError` or an abort's reason, is not.
 */
function readersOwn(e: unknown): e is Error {
	if (!(e instanceof Error)) return false
	const kind = Object.getPrototypeOf(e)
	return kind === Error.prototype || kind === RangeError.prototype || e instanceof SnapshotError || e instanceof RegistryAddressError
}

/**
 * The record port: the registry's record at a block hash, with the reader's own errors marked {@link fixed}. The
 * signal's reason, which the reader rethrows as it is, stays unmarked whatever its class.
 */
export function recordPort(
	o: { aztecNode: string; registry: Hex; signal?: AbortSignal },
	read: typeof readRootRecord = readRootRecord,
): Ports["record"] {
	return (at) =>
		read({ ...o, at }).catch((e: unknown) => {
			throw !(o.signal?.aborted && e === o.signal.reason) && readersOwn(e) ? fixed(e) : e
		})
}
