import { describe, expect, it } from "vitest"
import { errorText, fixed } from "./error-text"

const URL_TEXT = "https://user:key@node.example/rpc"

/** An error carrying a client's text in its message, with `extra` set on it. */
const client = (extra: Record<string, unknown> = {}, name?: string) => {
	const e = Object.assign(new Error(`fetch ${URL_TEXT} failed: {"echo":"${URL_TEXT}"}`), extra)
	if (name !== undefined) Object.defineProperty(e, "name", { value: name })
	return e
}

describe("errorText", () => {
	it("logs a fixed error whole, and a client's by its class and a numeric or known runtime code alone", () => {
		expect(errorText(fixed(new Error("node: a page of payments is out of order")))).toBe("node: a page of payments is out of order")
		expect(errorText(client())).toBe("client Error")
		expect(errorText(client({ code: -32702 }))).toBe("client Error, code -32702")
		expect(errorText(client({ cause: { code: -32600, message: URL_TEXT } }))).toBe("client Error, code -32600")
		expect(errorText(client({ status: 503 }))).toBe("client Error, code 503")
		expect(errorText(client({ code: "ECONNREFUSED" }, "TypeError"))).toBe("client TypeError, code ECONNREFUSED")
		expect(errorText("a string")).toBe("a rejection that is not an Error")
	})

	it("withholds a name or code that could carry text, and survives getters that throw", () => {
		const texts = [
			client({ code: "key123abc" }),
			client({ code: URL_TEXT }),
			client({ cause: { code: "ECONNREFUSED" } }),
			client({ status: "503" }),
			client({ code: 1.5 }),
			client({}, "Key0abc"),
			client({}, URL_TEXT),
		]
		for (const e of texts) expect(errorText(e)).toMatch(/^client (Error|error)$/)
		const hostile = new Error(URL_TEXT)
		Object.defineProperty(hostile, "code", {
			get: () => {
				throw new Error(URL_TEXT)
			},
		})
		Object.defineProperty(hostile, "name", {
			get: () => {
				throw new Error(URL_TEXT)
			},
		})
		expect(errorText(hostile)).toBe("client error")
	})

	it("marks only the error itself: one wrapping a fixed error, or its cause, is a client's", () => {
		const own = fixed(new Error("births: fixed words"))
		expect(errorText(new Error(URL_TEXT, { cause: own }))).toBe("client Error")
		expect(errorText(new AggregateError([own], URL_TEXT))).toBe("client AggregateError")
	})
})
