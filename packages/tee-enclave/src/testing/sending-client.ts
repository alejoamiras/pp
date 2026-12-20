// A client in its own process that sends a frame and then keeps sending, until the server closes the connection or a
// few seconds pass; argv: the port, then `answered` (a small request) or `refused` (a header past the frame cap). The
// image deletes `src/testing/`.
import * as net from "node:net"

import { MAX_MESSAGE_SIZE, frame } from "../framing"

const [port, kind] = [Number(process.argv[2]), process.argv[3]]
const header = Buffer.alloc(4)
header.writeUInt32BE(MAX_MESSAGE_SIZE + 1, 0)
const first = kind === "refused" ? header : frame(JSON.stringify({ method: "getAttestation" }))
const client = net.connect(port, "127.0.0.1", () => client.write(Buffer.concat([first, Buffer.alloc(Number(process.argv[4]), 0x78)])))
client.on("error", () => {}).on("data", () => {})
client.on("close", () => process.exit(0))
setTimeout(() => process.exit(0), 3000)
