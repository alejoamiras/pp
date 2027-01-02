import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { type Hex, RegistryAddressError, RegistryClassError, readRootRecord, SnapshotError } from "@pp/label-paths"
import { describe, expect, it } from "vitest"
import { errorText } from "./error-text"
import { recordPort } from "./record-port"

const REGISTRY = `0x${"1".padStart(64, "0")}` as Hex
const AT = `0x${"a".padStart(64, "0")}` as Hex

describe("the record port", () => {
	const failing = (e: unknown) =>
		recordPort({ aztecNode: "http://node.invalid", registry: REGISTRY }, (async () => {
			throw e
		}) as never)

	it("logs the reader's own errors whole, and a runtime's error or an abort's reason by its class", async () => {
		const own = [
			new Error("node_getBlockData: HTTP 502 (1 attempt)"),
			new RangeError("at: not a block hash: 0x12"),
			new SnapshotError("RootMismatch", "root"),
			new RegistryAddressError("0x12"),
			new RegistryClassError(null),
			new RegistryClassError(`0x${"ab".repeat(32)}`),
		]
		for (const e of own) await expect(failing(e)(AT).catch(errorText)).resolves.toBe(e.message)
		const text = "https://user:key@node.example/rpc"
		const passing = [new TypeError(text), new DOMException(text, "AbortError"), new SyntaxError(text)]
		// A DOMException carries its legacy numeric code.
		for (const e of passing)
			await expect(failing(e)(AT).catch(errorText)).resolves.toMatch(new RegExp(`^client ${e.name}(, code \\d+)?$`))
	})

	it("passes the real reader's words through, with no endpoint in them", async () => {
		const server = createServer((_, res) => res.writeHead(502).end("upstream https://user:key@gw.example said no"))
		await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
		try {
			const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
			const logged = await recordPort({ aztecNode: url, registry: REGISTRY }, readRootRecord)(AT).catch(errorText)
			expect(logged).toMatch(/^node_getBlockData: HTTP 502 \(1 attempt\)$/)
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})

	it("leaves the signal's reason unmarked, a plain Error included, as the real reader rethrows it", async () => {
		const stop = new AbortController()
		stop.abort(new Error("stop: https://user:key@node.example/rpc"))
		const port = recordPort({ aztecNode: "http://127.0.0.1:9", registry: REGISTRY, signal: stop.signal }, readRootRecord)
		await expect(port(AT).catch(errorText)).resolves.toBe("client Error")
	})
})
