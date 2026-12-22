// Node only, apart from the send path's entry, so a dependent without Node's types can import that.
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs"
import { dirname } from "node:path"
import type { JournalEntry } from "./send-path.ts"

/** Runs `use` on `fd`, then syncs and closes it, closing it also when either throws. */
function synced(fd: number, use: (fd: number) => void = () => {}): void {
	try {
		use(fd)
		fsyncSync(fd)
	} finally {
		closeSync(fd)
	}
}

/**
 * A journal that appends each entry as a JSON line to `path`, readable by this user only. The line and the file's
 * entry in its folder are on disk when the call returns: the send path journals an attempt before its bytes can
 * leave, so after a host crash the log still holds every send that could have gone out. The folder is synced on
 * every line, since a call cannot tell whether the one that created the file synced it; the folder's own entry in
 * its parent is not. Each entry is one write that starts with a line break, so a line a short write or a crash left
 * unfinished never runs into it, and readers skip the blank lines that leaves.
 * @throws the fs error of an open, write or sync that fails, or an Error for a write that comes up short; the send
 * path sends no attempt whose first line throws
 */
export const journalTo =
	(path: string) =>
	(entry: JournalEntry): void => {
		const line = Buffer.from(`\n${JSON.stringify(entry)}\n`)
		synced(openSync(path, "a", 0o600), (fd) => {
			const n = writeSync(fd, line)
			if (n !== line.length) throw new Error(`the send log ${path} took ${n} of ${line.length} bytes`)
		})
		synced(openSync(dirname(path), "r"))
	}
