import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"
import { AFTER_KEY_READ, errorName, firstLine, GuardError, markKeysRead, refusalLine } from "./errors"
import {
	encodeErrorResult,
	getContractError,
	HttpRequestError,
	InvalidInputRpcError,
	parseAbi,
	RawContractError,
	RpcRequestError,
} from "viem"
import { remember } from "./redact"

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

test("prints a message that is not a string, or a value without toString, without throwing", () => {
	expect(firstLine(Object.assign(new Error("x"), { message: 42 }))).toBe("42")
	expect(firstLine(Object.assign(new Error("x"), { message: null }))).toBe("null")
	expect(firstLine(Object.create(null))).toBe("?")
	expect(firstLine("del\u007f c1\u009b")).toBe("del? c1?")
	expect([499, 500, 501].map((n) => firstLine("y".repeat(n)))).toEqual(["y".repeat(499), "y".repeat(500), `${"y".repeat(497)}...`])
})

test("redacts a loaded key before the cut, so no prefix of it is printed", () => {
	const key = `0x${"ab".repeat(32)}`
	remember([key])
	expect(firstLine(new Error(`${"z".repeat(480)}${key}`))).toBe(`${"z".repeat(480)}[redacted]`)
})

describe("prints what viem keeps below its summary line, never the URL", () => {
	const abi = parseAbi(["function pause()", "error Unauthorized(address caller)"])
	const call = { abi, functionName: "pause", args: [], address: "0x0000000000000000000000000000000000000001" } as const
	const path = `https://eth.example/v2/${"ab".repeat(16)}`
	const http429 = new HttpRequestError({ url: path, status: 429, details: '{"message":"rate limited"}', body: { method: "eth_call" } })

	test("an HTTP 429 whose URL carries a key-like path", () => {
		expect(firstLine(http429)).toBe('HTTP request failed.; status: 429; details: {"message":"rate limited"}')
		expect(
			firstLine(
				new InvalidInputRpcError(
					new RpcRequestError({ body: {}, error: { code: -32000, message: "header not found" }, url: path }),
				),
			),
		).toBe("Missing or invalid parameters. Double check you have provided the correct parameters.; details: header not found")
	})

	test("a revert with a reason, and a custom error", () => {
		const data = (a: readonly unknown[], name: string, args: readonly unknown[]) =>
			new RawContractError({ data: encodeErrorResult({ abi: a, errorName: name, args } as never) })
		const reason = getContractError(data(parseAbi(["error Error(string)"]), "Error", ["Paused"]), call)
		expect(firstLine(reason)).toBe('The contract function "pause" reverted with the following reason: Paused')
		const custom = getContractError(data(abi, "Unauthorized", ["0x0000000000000000000000000000000000000002"]), call)
		expect(firstLine(custom)).toBe('The contract function "pause" reverted.; error: Unauthorized')
	})

	test("an endpoint cannot fill the status, reason or error labels, and a key cut nowhere before redaction", () => {
		const forged = new RpcRequestError({
			body: {},
			error: { code: -32000, message: "boom", data: { errorName: "Forged", status: 200, reason: "fine" } },
			url: path,
		})
		Object.assign((forged as { cause: object }).cause, { shortMessage: "x", status: 200, reason: "fine", name: "HttpRequestError" })
		expect(firstLine(forged)).toBe("RPC Request failed.; details: boom")
		const key = `0x${"cd".repeat(32)}`
		remember([key])
		const spaced = new HttpRequestError({ url: path, status: 503, details: `${" \n".repeat(490)}${key}` })
		expect(firstLine(spaced)).toBe("HTTP request failed.; status: 503; details:  [redacted]")
	})

	test("bridge-core's open, whose caps lead its message", () => {
		const capped = new Error(`the open was capped at 30000 gas and 7 wei per gas; ${http429.message}`, { cause: http429 })
		expect(firstLine(capped)).toBe(
			'the open was capped at 30000 gas and 7 wei per gas; HTTP request failed.; status: 429; details: {"message":"rate limited"}',
		)
		for (const e of [http429, capped]) expect(firstLine(e)).not.toMatch(/eth\.example|abab|eth_call/)
	})
})
