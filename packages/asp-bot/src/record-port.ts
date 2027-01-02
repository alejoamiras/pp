import { type Hex, RegistryAddressError, RegistryClassError, readRootRecord, SnapshotError } from "@pp/label-paths"
import { fixed } from "./error-text"
import type { Ports } from "./loop"

/**
 * Whether `e` is in the record reader's own words, which by its contract name a method, a status, a
 * code or a well-formed class id, never a node's text: a plain `Error` or `RangeError`, or its three
 * classes. Anything else passing through it, a runtime's `TypeError` or an abort's reason, is not.
 */
function readersOwn(e: unknown): e is Error {
	if (!(e instanceof Error)) return false
	const kind = Object.getPrototypeOf(e)
	if (kind === Error.prototype || kind === RangeError.prototype) return true
	return e instanceof SnapshotError || e instanceof RegistryAddressError || e instanceof RegistryClassError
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
