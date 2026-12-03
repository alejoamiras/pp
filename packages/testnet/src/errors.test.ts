import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"
import { AFTER_KEY_READ, errorName, firstLine, GuardError, markKeysRead, refusalLine } from "./errors"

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

test("prints an error's class name only when it is a plain identifier, else Error", () => {
	expect(errorName(Object.assign(new Error("x"), { name: "TimeoutError" }))).toBe("TimeoutError")
	expect(errorName(Object.assign(new Error("x"), { name: "upstream said: \u001b[31mhi" }))).toBe("Error")
	expect(errorName("a string")).toBe("Error")
	const throwing = new Error("x")
	Object.defineProperty(throwing, "name", {
		get() {
			throw new Error("no")
		},
	})
	expect(errorName(throwing)).toBe("Error")
})

test("prints an error's first line in printable ASCII only, capped, whatever the endpoint wrote", () => {
	expect(firstLine(new Error("header not found\nURL: https://rpc.example\nDetails: x"))).toBe("header not found")
	expect(firstLine(new Error("bad\u001b[2J‮word\tend\r\nsecond"))).toBe("bad?[2J?word?end")
	expect(firstLine(`plain text line`)).toBe("plain text?line")
	const long = firstLine(new Error("x".repeat(600)))
	expect([long.length, long.endsWith("...")]).toEqual([500, true])
	const throwing = new Error("x")
	Object.defineProperty(throwing, "message", {
		get() {
			throw new Error("no")
		},
	})
	expect(firstLine(throwing)).toBe("?")
})
