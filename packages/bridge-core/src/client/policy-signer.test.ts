import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import {
	cosignSettle,
	httpSigner,
	PolicySignerRefused,
	policyExitCosigner,
	SignerUnreachable,
	type SignerTransport,
	signerAddress,
	signValiditySealed,
} from "./policy-signer"

const PUB_X = `0x${"11".repeat(32)}`
const PUB_Y = `0x${"22".repeat(32)}`

/** A transport that answers each request from `answers` by method and records what it sent. */
function fakeTransport(answers: Record<string, unknown>) {
	const sent: Record<string, unknown>[] = []
	const t: SignerTransport = async (payload) => {
		const body = JSON.parse(payload)
		sent.push(body)
		return JSON.stringify(answers[body.method])
	}
	return { t, sent }
}

/** A loopback server answering each request with `answer`; its URL once it listens. */
async function serve(answer: (req: IncomingMessage, body: string, res: ServerResponse) => void): Promise<{ server: Server; url: string }> {
	const server = createServer((req, res) => {
		let body = ""
		req.on("data", (c) => {
			body += c
		})
		req.on("end", () => answer(req, body, res))
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

const closeServer = (s: Server) => new Promise<void>((resolve) => s.close(() => resolve()))

describe("the policy signer client", () => {
	let server: Server | undefined
	afterEach(async () => {
		if (server?.listening) await closeServer(server)
		server = undefined
	})

	it("posts JSON to the front's /rpc with the page origin it is given, and reads the body back", async () => {
		const seen: { path: string | undefined; type: string | undefined; origin: string | undefined; body: string }[] = []
		const s = await serve((req, body, res) => {
			seen.push({ path: req.url, type: req.headers["content-type"], origin: req.headers.origin, body })
			res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"result":7}')
		})
		server = s.server
		const t = httpSigner(s.url, { origin: "http://localhost:5173" })
		expect(JSON.parse(await t('{"method":"getAttestation"}'))).toEqual({ ok: true, result: 7 })
		expect(seen).toEqual([
			{ path: "/rpc", type: "application/json", origin: "http://localhost:5173", body: '{"method":"getAttestation"}' },
		])
	})

	it("names a front that refuses the call, or is not there, as unreachable", async () => {
		const s = await serve((_req, _body, res) => res.writeHead(403).end("no"))
		server = s.server
		await expect(httpSigner(s.url)("{}")).rejects.toMatchObject({ status: 403 })
		await closeServer(s.server)
		await expect(httpSigner(s.url)("{}")).rejects.toBeInstanceOf(SignerUnreachable)
	})

	it("reads the enclave's signing address from its attested key", async () => {
		const { t } = fakeTransport({ getAttestation: { ok: true, result: { userData: { publicKeyX: PUB_X, publicKeyY: PUB_Y } } } })
		expect(await signerAddress(t)).toMatch(/^0x[0-9a-f]{40}$/)
		const refused = fakeTransport({ getAttestation: { ok: false, error: "UNAVAILABLE" } })
		await expect(signerAddress(refused.t)).rejects.toThrow(PolicySignerRefused)
	})

	it("sends a sealed request as the enclave's envelope and opens its answer with the request's own key", async () => {
		const ciphertext = Buffer.from("sealed answer")
		const { t, sent } = fakeTransport({ encrypted: { ok: true, ciphertext: ciphertext.toString("base64") } })
		const sealed = { payload: new Uint8Array([1, 2, 3]), responseKey: new Uint8Array(16).fill(9) }
		const opened: [Uint8Array, Uint8Array][] = []
		const open = async (key: Uint8Array, c: Uint8Array) => {
			opened.push([key, c])
			return new TextEncoder().encode('{"ok":false,"error":"CAP_REACHED"}')
		}
		expect(await signValiditySealed(t, sealed, open)).toEqual({ ok: false, error: "CAP_REACHED" })
		expect(sent).toEqual([{ method: "encrypted", payload: "AQID" }])
		expect(opened).toEqual([[sealed.responseKey, new Uint8Array(ciphertext)]])
		const host = fakeTransport({ encrypted: { ok: false, error: "BUSY" } })
		expect(await signValiditySealed(host.t, sealed, open)).toEqual({ ok: false, error: "BUSY" })
	})

	it("co-signs an exit only for the request it built, and names a refusal by its code", async () => {
		const exitId = `0x${"ab".repeat(32)}`
		const signature = `0x${"cd".repeat(65)}`
		const built: unknown[] = []
		const settleRequest = async (t: unknown, at: unknown) => {
			built.push([t, at])
			return { core: { exitId } } as never
		}
		const ok = fakeTransport({ cosignSettle: { ok: true, result: { checkpointNumber: "5", exitId, signature } } })
		const cosigner = policyExitCosigner(ok.t, settleRequest)
		expect(await cosigner.cosignTicket("ticket" as never, "pin" as never)).toEqual({ checkpointNumber: 5n, exitId, signature })
		expect(built).toEqual([["ticket", "pin"]])
		expect(ok.sent).toEqual([{ method: "cosignSettle", params: { core: { exitId } } }])
		const unproven = policyExitCosigner(fakeTransport({ cosignSettle: { ok: false, error: "ARCHIVE_UNPROVEN" } }).t, settleRequest)
		await expect(unproven.cosignTicket("ticket" as never, "pin" as never)).rejects.toMatchObject({
			code: "ARCHIVE_UNPROVEN",
			message: expect.stringContaining("try again"),
		})
	})

	it("sends a settle request's integers as the host's JSON writes them", async () => {
		const req = { core: { exitId: `0x${"ab".repeat(32)}` }, checkpointNumber: 7n } as never
		const sent: string[] = []
		await cosignSettle(async (payload) => {
			sent.push(payload)
			return JSON.stringify({ ok: false, error: "BUSY" })
		}, req)
		expect(sent).toEqual([jsonStringify({ method: "cosignSettle", params: req })])
	})
})
