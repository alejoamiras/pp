/**
 * The local host in front of an enclave child process. It forwards each framed request unchanged, but answers a settle
 * request itself, before the enclave sees it, unless the portal would take its archive and the deployment's registry
 * set holds its registry: a settle the portal would refuse spends no signature. Local chains only: the enclave it
 * starts attests with a stand-in no verifier accepts.
 */
import { spawn } from "node:child_process"
import * as net from "node:net"
import { fileURLToPath } from "node:url"
import type { SettleRequestV2 } from "@pp/tee-policy/policy-signer"
import { SettleRequestV2Schema } from "@pp/tee-policy/requests"
import type { Address, Hex } from "viem"
import { type ExitReader, ROLLUP_READS, viewAt } from "../src/client/exits-chain"

/** The enclave's frame cap and response floor; a test holds the host's refusals to the enclave's size. */
const MAX_FRAME_BYTES = 9 * 1024 * 1024
const RESPONSE_FLOOR_BYTES = 512

/** The enclave entry with the stand-in attestation; the image deletes it, so only a local host can start it. */
const MOCK_ENCLAVE = fileURLToPath(new URL("../../tee-enclave/src/testing/mock-enclave.ts", import.meta.url))

/** Why the host answers a settle request itself; the client may retry each one later. */
export type HostRefusal = "ARCHIVE_UNPROVEN" | "REGISTRY_REFUSED" | "REQUEST_MALFORMED" | "UNAVAILABLE"

/** What the host checks a settle against: the L1 it reads, the rollup the portal pays from, and the registries it serves. */
export type ArchiveGuard = { reader: Pick<ExitReader, "request">; rollup: Address; teeRegistries: readonly Address[] }

type SettleArchive = Pick<SettleRequestV2, "checkpointNumber" | "archiveRoot" | "core">

const proven = (g: ArchiveGuard, at: { number: bigint; hash: Hex }) =>
	viewAt(g, at, g.rollup, ROLLUP_READS, "getProvenCheckpointNumber") as Promise<bigint>
const archiveAt = (g: ArchiveGuard, at: { number: bigint; hash: Hex }, n: bigint) =>
	viewAt(g, at, g.rollup, ROLLUP_READS, "archiveAt", [n]) as Promise<Hex>

/**
 * The portal's `_provenArchive` for `req`'s checkpoint, read at L1's finalized block, then `req`'s root against it, and
 * `req`'s registry against the set: `undefined` admits it. A failed read refuses.
 */
export async function guardSettle(g: ArchiveGuard, req: SettleArchive): Promise<HostRefusal | undefined> {
	const registry = req.core.teeRegistry.toLowerCase()
	if (!g.teeRegistries.some((r) => r.toLowerCase() === registry)) return "REGISTRY_REFUSED"
	if (req.checkpointNumber === 0n) return "ARCHIVE_UNPROVEN"
	try {
		const block = await g.reader.request({ method: "eth_getBlockByNumber", params: ["finalized", false] })
		if (!block?.hash || !block.number) return "UNAVAILABLE"
		const at = { number: BigInt(block.number), hash: block.hash }
		if (req.checkpointNumber > (await proven(g, at))) return "ARCHIVE_UNPROVEN"
		const root = BigInt(await archiveAt(g, at, req.checkpointNumber))
		return root === 0n || root !== BigInt(req.archiveRoot) ? "ARCHIVE_UNPROVEN" : undefined
	} catch {
		return "UNAVAILABLE"
	}
}

const frame = (payload: Buffer): Buffer => {
	const out = Buffer.alloc(4 + payload.length)
	out.writeUInt32BE(payload.length, 0)
	payload.copy(out, 4)
	return out
}

const refusalFrame = (code: HostRefusal) => frame(Buffer.from(JSON.stringify({ ok: false, error: code }).padEnd(RESPONSE_FLOOR_BYTES, " ")))

/** `socket`'s first frame, header included; `undefined` if it ends first or declares more than the cap. */
function firstFrame(socket: net.Socket): Promise<Buffer | undefined> {
	return new Promise((resolve) => {
		let held = Buffer.alloc(0)
		const take = (chunk: Buffer) => {
			held = Buffer.concat([held, chunk])
			if (held.length < 4) return
			const length = held.readUInt32BE(0)
			if (length > MAX_FRAME_BYTES) return done(undefined)
			if (held.length >= 4 + length) done(held.subarray(0, 4 + length))
		}
		const done = (framed: Buffer | undefined) => {
			socket.off("data", take)
			resolve(framed)
		}
		socket.on("data", take)
		socket.once("end", () => done(undefined))
		socket.once("error", () => done(undefined))
	})
}

/** The enclave's response to `framed`, or `UNAVAILABLE` when it cannot be reached. */
function forward(enclavePort: number, framed: Buffer): Promise<Buffer> {
	return new Promise((resolve) => {
		const enclave = net.connect(enclavePort, "127.0.0.1", () => enclave.write(framed))
		void firstFrame(enclave).then((response) => {
			enclave.destroy()
			resolve(response ?? refusalFrame("UNAVAILABLE"))
		})
	})
}

/** The host's own refusal of `payload`, read as the enclave reads it, or `undefined` to forward it. */
async function refusalOf(g: ArchiveGuard, payload: Buffer): Promise<HostRefusal | undefined> {
	let body: { method?: unknown; params?: unknown }
	try {
		body = JSON.parse(payload.toString("utf8"))
	} catch {
		return undefined
	}
	if (body?.method !== "cosignSettle") return undefined
	const parsed = await SettleRequestV2Schema.safeParseAsync(body.params)
	return parsed.success ? guardSettle(g, parsed.data) : "REQUEST_MALFORMED"
}

/** A framed server on `listen` that answers each connection's one request: refused here, or by the enclave. */
export function startHost(g: ArchiveGuard, enclavePort: number, listen: net.ListenOptions): net.Server {
	const server = net.createServer((socket) => {
		socket.on("error", () => socket.destroy())
		void firstFrame(socket).then(async (framed) => {
			if (!framed) return socket.end(refusalFrame("REQUEST_MALFORMED"))
			const refused = await refusalOf(g, framed.subarray(4))
			socket.end(refused ? refusalFrame(refused) : await forward(enclavePort, framed))
		})
	})
	server.listen(listen)
	return server
}

export type LocalSigner = { port: number; close: () => Promise<void> }

/** The port a just-started enclave names in its listening line. */
function listeningPort(output: NodeJS.ReadableStream): Promise<number> {
	return new Promise((resolve, reject) => {
		let seen = ""
		output.on("data", (chunk: Buffer) => {
			seen += chunk.toString("utf8")
			const at = /listening on 127\.0\.0\.1:(\d+)/.exec(seen)
			if (at) resolve(Number(at[1]))
		})
		output.once("end", () => reject(new Error("the enclave stopped before it listened")))
	})
}

/**
 * Starts the stand-in enclave as a child in its own process group, on a port the OS picks, and the host in front of it
 * on `listen`. `close` stops the host and kills that group only.
 */
export async function startLocalSigner(g: ArchiveGuard, listen: net.ListenOptions): Promise<LocalSigner> {
	const child = spawn(process.execPath, [MOCK_ENCLAVE], {
		detached: true,
		env: { PATH: process.env.PATH, HOME: process.env.HOME, OXIDE_TEE_LISTEN_PORT: "0" },
		stdio: ["ignore", "pipe", "inherit"],
	})
	const kill = () => child.pid && process.kill(-child.pid, "SIGKILL")
	let server: net.Server
	try {
		const enclavePort = await listeningPort(child.stdout!)
		server = startHost(g, enclavePort, listen)
		await new Promise<void>((resolve, reject) => server.once("listening", resolve).once("error", reject))
	} catch (err) {
		kill()
		throw err
	}
	const close = async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()))
		kill()
	}
	return { port: (server.address() as net.AddressInfo).port, close }
}
