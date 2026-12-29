/**
 * The enclave's own protocol from the operator's side: one request and one answer, each a 4-byte big-endian length then
 * that many bytes, over one loopback TCP connection to an SSH forward of the parent's vsock relay, or to the stand-in's
 * host on a local stack.
 */
import * as net from "node:net"
import { SIGNER_ANSWER_MAX_BYTES, SIGNER_ROUND_TRIP_MS, type SignerTransport, SignerUnreachable } from "@pp/bridge-core/policy-signer"

const frame = (text: string): Buffer => {
	const payload = Buffer.from(text)
	const out = Buffer.alloc(4 + payload.length)
	out.writeUInt32BE(payload.length, 0)
	payload.copy(out, 4)
	return out
}

/**
 * A reader of one framed answer, fed the pieces a connection hands over in order. It reads the 4-byte header on its own,
 * as that can arrive split, then copies the body into one buffer of the declared size, so each byte is copied once
 * however small the pieces. Bytes past the frame are ignored.
 * @returns a function that takes the next piece and returns the whole body once it is complete, else `undefined`
 * @throws Error from that function as soon as the header declares more than `SIGNER_ANSWER_MAX_BYTES`
 */
export function frameReader(): (piece: Buffer) => Buffer | undefined {
	const head = Buffer.alloc(4)
	let headHeld = 0
	let body: Buffer | undefined
	let bodyHeld = 0
	return (piece) => {
		let rest = piece
		if (!body) {
			const taken = rest.copy(head, headHeld)
			headHeld += taken
			if (headHeld < 4) return undefined
			const size = head.readUInt32BE(0)
			if (size > SIGNER_ANSWER_MAX_BYTES) throw new Error(`the answer declares ${size} bytes`)
			body = Buffer.alloc(size)
			rest = rest.subarray(taken)
		}
		bodyHeld += rest.copy(body, bodyHeld)
		return bodyHeld < body.length ? undefined : body
	}
}

/**
 * The text of the one framed answer to `text` from loopback `port`.
 * @throws Error when no whole answer arrives within `deadlineMs`, when its frame declares more than `SIGNER_ANSWER_MAX_BYTES`,
 *   or when the connection fails or closes first
 */
export function roundTrip(port: number, text: string, deadlineMs = SIGNER_ROUND_TRIP_MS): Promise<string> {
	const request = frame(text)
	return new Promise((resolve, reject) => {
		const take = frameReader()
		// Once settled, a late piece, timer or close does nothing; the error listener stays so a late error is not thrown.
		let done = false
		const socket = net.connect(port, "127.0.0.1", () => socket.write(request))
		const deadline = setTimeout(() => fail(new Error(`no whole answer within ${deadlineMs} ms`)), deadlineMs)
		const end = () => {
			done = true
			clearTimeout(deadline)
			socket.destroy()
		}
		const fail = (e: Error) => {
			if (done) return
			end()
			reject(e)
		}
		socket.on("data", (chunk: Buffer) => {
			if (done) return
			let body: Buffer | undefined
			try {
				body = take(chunk)
			} catch (e) {
				return fail(e as Error)
			}
			if (!body) return
			end()
			resolve(body.toString())
		})
		socket.on("error", fail)
		socket.once("close", () => fail(new Error("the connection closed unanswered")))
	})
}

/** The enclave behind loopback `port`; a failed round trip is `SignerUnreachable`, its cause kept. */
export const framedSigner =
	(port: number, deadlineMs = SIGNER_ROUND_TRIP_MS): SignerTransport =>
	(payload) =>
		roundTrip(port, payload, deadlineMs).catch((e: unknown) => Promise.reject(Object.assign(new SignerUnreachable(), { cause: e })))
