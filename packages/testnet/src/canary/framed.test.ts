import { createServer, type Socket } from "node:net"
import type { AddressInfo } from "node:net"
import { SIGNER_ANSWER_MAX_BYTES, SignerUnreachable } from "@pp/bridge-core/policy-signer"
import { afterEach, describe, expect, it, vi } from "vitest"
import { frameReader, framedSigner, roundTrip } from "./framed"

/** A loopback host that hands each request's socket to `on`, closed after `f`. */
async function withHost<T>(on: (socket: Socket, request: Buffer) => void, f: (port: number) => Promise<T>): Promise<T> {
	const server = createServer((socket) => socket.once("data", (request) => on(socket, request)))
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	try {
		return await f((server.address() as AddressInfo).port)
	} finally {
		server.close()
	}
}

const header = (size: number) => {
	const head = Buffer.alloc(4)
	head.writeUInt32BE(size)
	return head
}
const framed = (text: string) => Buffer.concat([header(Buffer.byteLength(text)), Buffer.from(text)])
const bytesOf = (b: Buffer) => Array.from(b, (_, i) => b.subarray(i, i + 1))

describe("the framed transport", () => {
	it("frames the request, and takes the one framed answer even when it arrives in pieces with bytes after it", async () => {
		const answer = framed('{"ok":true}')
		const got = await withHost(
			(socket, request) => {
				expect(request).toEqual(framed("{}"))
				socket.write(answer.subarray(0, 3))
				setTimeout(() => socket.write(Buffer.concat([answer.subarray(3), Buffer.from("after")])), 20)
			},
			(port) => roundTrip(port, "{}", 2_000),
		)
		expect(got).toBe('{"ok":true}')
	}, 10_000)

	it("gives up on a host that never answers in time, on a header over the cap sent byte by byte, and on a close", async () => {
		const silent = await withHost(
			() => {},
			(port) => roundTrip(port, "{}", 200).catch((e: Error) => e.message),
		)
		expect(silent).toBe("no whole answer within 200 ms")
		const big = await withHost(
			(socket) => {
				socket.setNoDelay(true)
				bytesOf(header(SIGNER_ANSWER_MAX_BYTES + 1)).forEach((b, i) => setTimeout(() => socket.write(b), 10 * i))
			},
			(port) => roundTrip(port, "{}", 2_000).catch((e: Error) => e.message),
		)
		expect(big).toBe(`the answer declares ${SIGNER_ANSWER_MAX_BYTES + 1} bytes`)
		// Ends once the request arrives, so the close is a FIN after a read, never a reset racing the write.
		const e = await withHost(
			(socket) => socket.end(framed('{"ok":true}').subarray(0, 6)),
			(port) => framedSigner(port, 2_000)("{}").catch((x: unknown) => x),
		)
		expect(e).toBeInstanceOf(SignerUnreachable)
		expect((e as { cause?: Error }).cause?.message).toBe("the connection closed unanswered")
	}, 10_000)
})

describe("the frame reader", () => {
	afterEach(() => vi.restoreAllMocks())

	it("takes an 8 KiB answer fed one byte per piece, copying each byte about once", () => {
		const text = "x".repeat(8 * 1024)
		const pieces = bytesOf(framed(text))
		const take = frameReader()
		const concat = vi.spyOn(Buffer, "concat")
		const copy = vi.spyOn(Buffer.prototype, "copy")
		const got = pieces.map(take)
		const bytes =
			concat.mock.results.reduce((n, r) => n + (r.value as Buffer).length, 0) +
			copy.mock.results.reduce((n, r) => n + (r.value as number), 0)
		expect(got).toHaveLength(4 + text.length)
		expect(got.findIndex((b) => b !== undefined)).toBe(got.length - 1)
		expect(got.at(-1)?.toString()).toBe(text)
		expect(bytes).toBeLessThanOrEqual(2 * pieces.length)
	})

	it("refuses a header over the cap at its fourth byte, and takes a size of 0 and exactly the cap", () => {
		const take = frameReader()
		const [a, b, c, d] = bytesOf(header(SIGNER_ANSWER_MAX_BYTES + 1))
		expect([a, b, c].map(take)).toEqual([undefined, undefined, undefined])
		expect(() => take(d)).toThrow(`the answer declares ${SIGNER_ANSWER_MAX_BYTES + 1} bytes`)
		expect(frameReader()(header(0))?.length).toBe(0)
		const full = Buffer.concat([header(SIGNER_ANSWER_MAX_BYTES), Buffer.alloc(SIGNER_ANSWER_MAX_BYTES, 1)])
		expect(frameReader()(full)?.length).toBe(SIGNER_ANSWER_MAX_BYTES)
	})
})
