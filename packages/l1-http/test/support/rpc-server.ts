import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http"
import type { AddressInfo, Socket } from "node:net"

/**
 * A request as {@link serve} hands it to `answer`: the JSON-RPC id and method (0 and "" for a body that is not JSON-RPC)
 * and its path.
 */
export type RpcRequest = { id: number; method: string; path: string }

const callOf = (raw: string): { id: number; method: string } => {
	try {
		const { id, method } = JSON.parse(raw) as { id: number; method: string }
		return { id, method }
	} catch {
		// A redirect followed as GET carries no body; the request still reaches `answer`, to be counted.
		return { id: 0, method: "" }
	}
}

/** Local JSON-RPC servers on port 0; `close` destroys their sockets, a stalled answer's included, then stops them. */
export function rpcServers() {
	const servers: Server[] = []
	const sockets = new Set<Socket>()
	return {
		/** A server that answers each request as `answer` says; resolves to its base URL. */
		async serve(answer: (req: RpcRequest, res: ServerResponse) => void): Promise<string> {
			const handler: RequestListener = (req, res) => {
				let raw = ""
				req.on("data", (c) => {
					raw += c
				})
				req.on("end", () => answer({ ...callOf(raw), path: req.url ?? "/" }, res))
			}
			const server = createServer(handler)
			server.on("connection", (s) => {
				sockets.add(s)
				s.on("close", () => sockets.delete(s))
			})
			servers.push(server)
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
			return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		},
		async close(): Promise<void> {
			for (const s of sockets) s.destroy()
			await Promise.all(servers.map((s) => new Promise((r) => s.close(r))))
		},
	}
}

/** Answers `id` with block number 0x10. */
export const answerBlock = (res: ServerResponse, id: number) =>
	res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x10" }))

/** Sends 200 and the start of a JSON body, then nothing more: a body that stalls after its headers. */
export const stallBody = (res: ServerResponse) => res.writeHead(200, { "content-type": "application/json" }).write('{"jsonrpc":"2.0","id":')
