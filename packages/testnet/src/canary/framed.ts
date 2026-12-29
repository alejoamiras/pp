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
 * The text of the one framed answer to `text` from loopback `port`.
 * @throws Error when no whole answer arrives within `deadlineMs`, when its frame declares more than `SIGNER_ANSWER_MAX_BYTES`,
 *   or when the connection fails or closes first
 */
export function roundTrip(port: number, text: string, deadlineMs = SIGNER_ROUND_TRIP_MS): Promise<string> {
	const request = frame(text)
	return new Promise((resolve, reject) => {
		// The header is read on its own, as it can arrive split; then each byte is copied once, however small the pieces.
		const head = Buffer.alloc(4)
		let headHeld = 0
		let body: Buffer | undefined
		let bodyHeld = 0
		const socket = net.connect(port, "127.0.0.1", () => socket.write(request))
		const deadline = setTimeout(() => fail(new Error(`no whole answer within ${deadlineMs} ms`)), deadlineMs)
		const end = () => {
			clearTimeout(deadline)
			socket.destroy()
		}
		const fail = (e: Error) => {
			end()
			reject(e)
		}
		socket.on("data", (chunk: Buffer) => {
			let piece = chunk
			if (!body) {
				const taken = piece.copy(head, headHeld)
				headHeld += taken
				if (headHeld < 4) return
				const size = head.readUInt32BE(0)
				if (size > SIGNER_ANSWER_MAX_BYTES) return fail(new Error(`the answer declares ${size} bytes`))
				body = Buffer.alloc(size)
				piece = piece.subarray(taken)
			}
			bodyHeld += piece.copy(body, bodyHeld)
			if (bodyHeld < body.length) return
			end()
			resolve(body.toString())
		})
		socket.once("error", fail)
		socket.once("close", () => fail(new Error("the connection closed unanswered")))
	})
}

/** The enclave behind loopback `port`; a failed round trip is `SignerUnreachable`, its cause kept. */
export const framedSigner =
	(port: number, deadlineMs = SIGNER_ROUND_TRIP_MS): SignerTransport =>
	(payload) =>
		roundTrip(port, payload, deadlineMs).catch((e: unknown) => Promise.reject(Object.assign(new SignerUnreachable(), { cause: e })))
