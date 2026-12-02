import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"
import { AFTER_KEY_READ, GuardError, markKeysRead, refusalLine } from "./errors"

test("the README lists exactly the refusals that can come after the key read", () => {
	const readme = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "README.md"), "utf8")
	const list = /ends\s+`\(after the key read\)`: ((?:`[a-z-]+`(?:,\s+|\s+and\s+)?)+)\./.exec(readme)?.[1] ?? ""
	expect([...list.matchAll(/`([a-z-]+)`/g)].map((m) => m[1])).toEqual([...AFTER_KEY_READ])
})

test("a refusal says it came after the key read only once the run holds key material", () => {
	const e = new GuardError("account", "the key is for another account")
	const before = refusalLine(e)
	markKeysRead()
	expect([before, refusalLine(e)]).toEqual([
		"refused: account: the key is for another account",
		"refused: account: the key is for another account (after the key read)",
	])
})
