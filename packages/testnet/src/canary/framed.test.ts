import { createServer, type Socket } from "node:net"
import type { AddressInfo } from "node:net"
import { SIGNER_ANSWER_MAX_BYTES, SignerUnreachable } from "@pp/bridge-core/policy-signer"
import { describe, expect, it } from "vitest"
import { framedSigner, roundTrip } from "./framed"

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

const framed = (text: string) => {
	const body = Buffer.from(text)
	const head = Buffer.alloc(4)
	head.writeUInt32BE(body.length)
	return Buffer.concat([head, body])
}

describe("the framed transport", () => {
	it("frames the request, and takes the one framed answer even when it arrives in pieces", async () => {
		const answer = framed('{"ok":true}')
		const got = await withHost(
			(socket, request) => {
				expect(request).toEqual(framed("{}"))
				socket.write(answer.subarray(0, 3))
				setTimeout(() => socket.write(answer.subarray(3)), 20)
			},
			(port) => roundTrip(port, "{}"),
		)
		expect(got).toBe('{"ok":true}')
	})

	it("gives up on a host that never answers in time, on a frame over the cap, and on a close; each is SignerUnreachable", async () => {
		const silent = await withHost(
			() => {},
			(port) => roundTrip(port, "{}", 200).catch((e: Error) => e.message),
		)
		expect(silent).toBe("no whole answer within 200 ms")
		const head = Buffer.alloc(4)
		head.writeUInt32BE(SIGNER_ANSWER_MAX_BYTES + 1)
		const big = await withHost(
			(socket) => socket.write(head),
			(port) => roundTrip(port, "{}").catch((e: Error) => e.message),
		)
		expect(big).toBe(`the answer declares ${SIGNER_ANSWER_MAX_BYTES + 1} bytes`)
		// Ends once the request arrives, so the close is a FIN after a read, never a reset racing the write.
		const e = await withHost(
			(socket) => socket.end(),
			(port) => framedSigner(port)("{}").catch((x: unknown) => x),
		)
		expect(e).toBeInstanceOf(SignerUnreachable)
		expect((e as { cause?: Error }).cause?.message).toBe("the connection closed unanswered")
	})
})
