import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import { ticketExitId } from "./exits-chain"
import {
	cosignSettle,
	httpSigner,
	PolicySignerRefused,
	policyExitCosigner,
	refusalWords,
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

	it("names a front that refuses the call, cuts its answer short or is not there as unreachable, a page origin it was not started for among the causes", async () => {
		const s = await serve((_req, _body, res) => res.writeHead(403).end("no"))
		server = s.server
		const refused = httpSigner(s.url)("{}")
		await expect(refused).rejects.toMatchObject({ status: 403 })
		await expect(refused).rejects.toThrow(/page origin/)
		await closeServer(s.server)
		const absent = httpSigner(s.url)("{}")
		await expect(absent).rejects.toBeInstanceOf(SignerUnreachable)
		await expect(absent).rejects.toThrow(/not be running.*another page origin/)
		const cut = await serve((req, _body, res) => {
			res.writeHead(200, { "content-length": "100" })
			res.write("{")
			setTimeout(() => req.socket.destroy(), 20)
		})
		server = cut.server
		await expect(httpSigner(cut.url)("{}")).rejects.toBeInstanceOf(SignerUnreachable)
	})

	it("names an answer that is not JSON as malformed, whichever request it answers", async () => {
		const notJson: SignerTransport = async () => "<html>"
		await expect(signerAddress(notJson)).rejects.toMatchObject({ code: "RESPONSE_MALFORMED" })
		await expect(cosignSettle(notJson, {} as never)).rejects.toMatchObject({ code: "RESPONSE_MALFORMED" })
		const sealed = { payload: new Uint8Array([1]), responseKey: new Uint8Array(16) }
		const envelope = fakeTransport({ encrypted: { ok: true, ciphertext: "AAAA" } })
		await expect(signValiditySealed(envelope.t, sealed, async () => new TextEncoder().encode("<html>"))).rejects.toMatchObject({
			code: "RESPONSE_MALFORMED",
		})
	})

	it("names an answer that is not an answer object, or a refusal without a code, as malformed, whichever request it answers", async () => {
		const sealed = { payload: new Uint8Array([1]), responseKey: new Uint8Array(16) }
		for (const text of [
			"null",
			"{}",
			"[]",
			"42",
			'"ok"',
			'{"ok":"true"}',
			'{"ok":false}',
			'{"ok":false,"error":123}',
			'{"ok":false,"error":""}',
		]) {
			const t: SignerTransport = async () => text
			await expect(signerAddress(t), text).rejects.toMatchObject({ code: "RESPONSE_MALFORMED" })
			await expect(cosignSettle(t, {} as never), text).rejects.toMatchObject({ code: "RESPONSE_MALFORMED" })
			await expect(
				signValiditySealed(t, sealed, async () => new Uint8Array()),
				text,
			).rejects.toMatchObject({
				code: "RESPONSE_MALFORMED",
			})
		}
		const envelope = fakeTransport({ encrypted: { ok: true, ciphertext: "AAAA" } })
		const undecryptable = async () => {
			throw new Error("the response key does not open this ciphertext")
		}
		await expect(signValiditySealed(envelope.t, sealed, undecryptable)).rejects.toMatchObject({ code: "RESPONSE_MALFORMED" })
		for (const inner of [
			'{"ok":true}',
			'{"ok":true,"result":null}',
			'{"ok":true,"result":7}',
			'{"ok":true,"result":[]}',
			"null",
			'{"ok":false}',
		]) {
			const opens = async () => new TextEncoder().encode(inner)
			await expect(signValiditySealed(envelope.t, sealed, opens), inner).rejects.toMatchObject({ code: "RESPONSE_MALFORMED" })
		}
		const refusedInside = async () => new TextEncoder().encode('{"ok":false,"error":"CAP_REACHED","result":{"s1":1},"note":"x"}')
		expect(await signValiditySealed(envelope.t, sealed, refusedInside)).toStrictEqual({ ok: false, error: "CAP_REACHED" })
		const signedInside = async () => new TextEncoder().encode('{"ok":true,"result":{"s1":1},"error":"CAP_REACHED","note":"x"}')
		expect(await signValiditySealed(envelope.t, sealed, signedInside)).toStrictEqual({ ok: true, result: { s1: 1 } })
	})

	it("says in plain words what a refusal leaves the user to do, and names any other code as it is", () => {
		expect(refusalWords("CAP_REACHED")).toMatch(
			/reported a limit for this request.*nothing was sent by this attempt.*try again in an hour$/is,
		)
		expect(refusalWords("CAP_REACHED")).not.toMatch(/deposit|still yours|key|reached its limit/i)
		expect(refusalWords("ARCHIVE_UNPROVEN")).toMatch(/try again/)
		expect(refusalWords("S2_S1_MISSING")).toBe("S2_S1_MISSING")
		for (const code of ["toString", "constructor", "__proto__", "hasOwnProperty"]) expect(refusalWords(code)).toBe(code)
		expect(new PolicySignerRefused("constructor").message).toBe("the enclave signer refused: constructor")
		expect(new PolicySignerRefused("CAP_REACHED").message).toContain(refusalWords("CAP_REACHED"))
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

	it("co-signs an exit only for the request it built, takes only an answer for that ticket at that checkpoint or an earlier one, and names a refusal by its code", async () => {
		const ticket = { l2TxHash: `0x${"11".repeat(32)}`, messageIndexInTx: 2 } as never
		const exitId = ticketExitId(ticket)
		const signature = `0x${"cd".repeat(65)}`
		const built: unknown[] = []
		const settleRequest = async (t: unknown, at: unknown) => {
			built.push([t, at])
			return { checkpointNumber: 5n } as never
		}
		const answering = (result: object) => policyExitCosigner(fakeTransport({ cosignSettle: { ok: true, result } }).t, settleRequest)
		const ok = fakeTransport({ cosignSettle: { ok: true, result: { checkpointNumber: "5", exitId, signature } } })
		expect(await policyExitCosigner(ok.t, settleRequest).cosignTicket(ticket, "pin" as never)).toEqual({
			checkpointNumber: 5n,
			exitId,
			signature,
		})
		expect(built).toEqual([[ticket, "pin"]])
		expect(ok.sent).toEqual([{ method: "cosignSettle", params: { checkpointNumber: "5" } }])
		// A repeat of an exit gets the enclave's first answer, made at the checkpoint the first request named.
		expect((await answering({ checkpointNumber: "4", exitId, signature }).cosignTicket(ticket, "pin" as never)).checkpointNumber).toBe(
			4n,
		)
		for (const result of [
			{ checkpointNumber: "5", exitId: `0x${"ab".repeat(32)}`, signature },
			{ checkpointNumber: "6", exitId, signature },
		])
			await expect(answering(result).cosignTicket(ticket, "pin" as never), JSON.stringify(result)).rejects.toMatchObject({
				code: "RESPONSE_MISMATCH",
			})
		const unproven = policyExitCosigner(fakeTransport({ cosignSettle: { ok: false, error: "ARCHIVE_UNPROVEN" } }).t, settleRequest)
		await expect(unproven.cosignTicket(ticket, "pin" as never)).rejects.toMatchObject({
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
