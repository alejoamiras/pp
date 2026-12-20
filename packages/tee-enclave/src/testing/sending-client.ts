// A client in its own process that sends one frame, then, once the server has had time to read it alone, keeps sending.
// argv: the port; `answered` (a small request) or `refused` (a header past the frame cap); the bytes to send after it.
// It exits 0 once the server closes the connection after answering as expected, 2 if the server closes it without that
// answer, and 1 if the connection is still open after a few seconds. The image deletes `src/testing/`.
import * as net from "node:net"

import { MAX_MESSAGE_SIZE, frame } from "../framing"

const [port, kind, trailing] = [Number(process.argv[2]), process.argv[3], Number(process.argv[4])]
const header = Buffer.alloc(4)
header.writeUInt32BE(MAX_MESSAGE_SIZE + 1, 0)
const [first, expected] =
	kind === "refused"
		? [header, '"error":"REQUEST_MALFORMED"']
		: [frame(JSON.stringify({ method: "getAttestation" })), '"result":"served"']
let answer = ""
// It keeps its end open after the server ends its own, so only the server closing the connection stops it.
const client = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true }, () => {
	client.write(first)
	setTimeout(() => client.writable && client.write(Buffer.alloc(trailing, 0x78)), 50)
})
client
	.on("error", () => {})
	.on("data", (chunk: Buffer) => {
		answer += chunk.toString("latin1")
	})
client.on("close", () => process.exit(answer.includes(expected) ? 0 : 2))
setTimeout(() => process.exit(1), 3000)
