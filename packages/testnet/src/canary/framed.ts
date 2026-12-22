/**
 * The enclave's own protocol from the operator's side: one request and one answer, each a 4-byte big-endian length then
 * that many bytes, over one loopback TCP connection to an SSH forward of the parent's vsock relay, or to the stand-in's
 * host on a local stack.
 */
import * as net from "node:net"
import { type SignerTransport, SignerUnreachable } from "@pp/bridge-core/policy-signer"

/** Every answer the canary asks for (an attestation, an S1, a co-signature) is a few kilobytes. */
export const MAX_ANSWER_BYTES = 1024 * 1024
/** A whole answer, not an idle gap: a relay that trickles bytes must not hold the run. The stand-in's host alone allows 30 s. */
export const ROUND_TRIP_MS = 45_000

const frame = (text: string): Buffer => {
	const payload = Buffer.from(text)
	const out = Buffer.alloc(4 + payload.length)
	out.writeUInt32BE(payload.length, 0)
	payload.copy(out, 4)
	return out
}

/**
 * The text of the one framed answer to `text` from loopback `port`.
 * @throws Error when no whole answer arrives within `deadlineMs`, when its frame declares more than `MAX_ANSWER_BYTES`,
 *   or when the connection fails or closes first
 */
export function roundTrip(port: number, text: string, deadlineMs = ROUND_TRIP_MS): Promise<string> {
	const request = frame(text)
	return new Promise((resolve, reject) => {
		let held = Buffer.alloc(0)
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
		socket.on("data", (chunk) => {
			held = Buffer.concat([held, chunk])
			if (held.length < 4) return
			const size = held.readUInt32BE(0)
			if (size > MAX_ANSWER_BYTES) return fail(new Error(`the answer declares ${size} bytes`))
			if (held.length < 4 + size) return
			end()
			resolve(held.subarray(4, 4 + size).toString())
		})
		socket.once("error", fail)
		socket.once("close", () => fail(new Error("the connection closed unanswered")))
	})
}

/** The enclave behind loopback `port`; a failed round trip is `SignerUnreachable`, its cause kept. */
export const framedSigner =
	(port: number, deadlineMs = ROUND_TRIP_MS): SignerTransport =>
	(payload) =>
		roundTrip(port, payload, deadlineMs).catch((e: unknown) => Promise.reject(Object.assign(new SignerUnreachable(), { cause: e })))
