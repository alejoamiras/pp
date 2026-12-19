import * as net from "node:net"
import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { keccak256 } from "@aztec-labs/foundation/crypto/keccak"
import { recoverAddress } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import type { SettleRequestV2 } from "@pp/tee-policy/policy-signer"
import { SYNTHETIC_CORE as CORE, settleWorld } from "@pp/tee-policy/fixtures/synthetic"
import { SettleV2Schema } from "@pp/tee-policy/requests"
import { checkSettle, cosignExitDigestV2 } from "@pp/tee-policy/settle"
import { decodeFunctionData, encodeFunctionResult, type Hex } from "viem"
import { afterEach, describe, expect, it } from "vitest"
import { ROLLUP_READS } from "../src/client/exits-chain"
import { type ArchiveGuard, type HostRefusal, startHost, startLocalSigner } from "./local-signer"

const ZERO: Hex = `0x${"00".repeat(32)}`
const FINALIZED = { number: "0x20", hash: `0x${"f1".repeat(32)}` as Hex }
const ROLLUP: Hex = "0x00000000000000000000000000000000000a0001"

/** The L1 the host reads: the rollup's proven checkpoint and archives, as of the finalized block only. */
type Chain = { proven: bigint; roots: Map<bigint, Hex>; down?: boolean }

const guardOf = (chain: Chain): ArchiveGuard => ({
	rollup: ROLLUP,
	teeRegistries: [CORE.teeRegistry],
	reader: {
		request: (async ({ method, params }: { method: string; params: unknown[] }) => {
			if (chain.down) throw new Error("the node is down")
			if (method === "eth_getBlockByNumber" && params[0] === "finalized") return FINALIZED
			const [call, at] = params as [{ to: Hex; data: Hex }, { blockHash: Hex }]
			if (method !== "eth_call" || call.to !== ROLLUP || at.blockHash !== FINALIZED.hash)
				throw new Error("not a finalized rollup read")
			const { functionName, args } = decodeFunctionData({ abi: ROLLUP_READS, data: call.data })
			if (functionName === "getProvenCheckpointNumber")
				return encodeFunctionResult({ abi: ROLLUP_READS, functionName, result: chain.proven })
			return encodeFunctionResult({ abi: ROLLUP_READS, functionName, result: chain.roots.get(args[0]) ?? ZERO })
		}) as never,
	},
})

const frame = (text: string) => {
	const body = Buffer.from(text)
	const head = Buffer.alloc(4)
	head.writeUInt32BE(body.length, 0)
	return Buffer.concat([head, body])
}

/** One request frame to `port`, and its response frame's text. */
function roundTrip(port: number, bytes: Uint8Array): Promise<string> {
	return new Promise((resolve, reject) => {
		let held = Buffer.alloc(0)
		const client = net.connect(port, "127.0.0.1", () => client.write(bytes))
		client.on("data", (chunk) => {
			held = Buffer.concat([held, chunk])
			if (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
				client.end()
				resolve(held.subarray(4, 4 + held.readUInt32BE(0)).toString())
			}
		})
		client.on("error", reject)
	})
}

const settle = (port: number, params: unknown) => roundTrip(port, frame(jsonStringify({ method: "cosignSettle", params })))
const refusal = (code: HostRefusal | string) => JSON.stringify({ ok: false, error: code }).padEnd(512, " ")
const listening = (server: net.Server) =>
	new Promise<number>((resolve) => server.once("listening", () => resolve((server.address() as net.AddressInfo).port)))

const closers: (() => unknown)[] = []
afterEach(async () => {
	for (const close of closers.splice(0)) await close()
})

/** A stand-in enclave that counts the frames it is sent, each a signature the real one could have spent. */
async function countingEnclave() {
	const seen: Buffer[] = []
	const server = net.createServer((socket) =>
		socket.on("data", (chunk) => {
			seen.push(chunk)
			socket.end(frame("answered by the enclave"))
		}),
	)
	server.listen({ port: 0, host: "127.0.0.1" })
	closers.push(() => new Promise((r) => server.close(r)))
	return { port: await listening(server), seen }
}

describe("the local host's archive guard", () => {
	/** `chain` sees the honest request's root. */
	type Case = { why: string; code: HostRefusal; chain?: (root: Hex) => Partial<Chain>; request?: (r: SettleRequestV2) => unknown }
	const CASES: Case[] = [
		{
			why: "a root that is not archiveAt(N)",
			code: "ARCHIVE_UNPROVEN",
			request: (r) => ({ ...r, archiveRoot: `0x${"01".repeat(32)}` }),
		},
		{ why: "a checkpoint above the proven tip", code: "ARCHIVE_UNPROVEN", chain: () => ({ proven: 6n }) },
		{
			why: "checkpoint 0",
			code: "ARCHIVE_UNPROVEN",
			chain: (root) => ({
				roots: new Map([
					[0n, root],
					[7n, root],
				]),
			}),
			request: (r) => ({ ...r, checkpointNumber: 0n }),
		},
		{
			why: "a checkpoint with no archive",
			code: "ARCHIVE_UNPROVEN",
			chain: () => ({ roots: new Map() }),
			request: (r) => ({ ...r, archiveRoot: ZERO }),
		},
		{
			why: "a registry outside the deployment's set",
			code: "REGISTRY_REFUSED",
			request: (r) => ({ ...r, core: { ...r.core, teeRegistry: "0x7e00000000000000000000000000000000000008" } }),
		},
		{ why: "an L1 read that fails", code: "UNAVAILABLE", chain: () => ({ down: true }) },
		{ why: "a request the schema does not take", code: "REQUEST_MALFORMED", request: (r) => ({ ...r, indexInTx: -1 }) },
	]

	it.each(CASES)("answers $why with $code and sends the enclave nothing, then forwards an honest request", async (c) => {
		const { request } = await settleWorld(CORE)
		const chain: Chain = { proven: 7n, roots: new Map([[7n, request.archiveRoot]]), ...c.chain?.(request.archiveRoot) }
		const enclave = await countingEnclave()
		const host = startHost(guardOf(chain), enclave.port, { port: 0, host: "127.0.0.1" })
		closers.push(() => new Promise((r) => host.close(r)))
		const port = await listening(host)
		expect(await settle(port, (c.request ?? ((r) => r))(request))).toBe(refusal(c.code))
		expect(enclave.seen).toHaveLength(0)
		Object.assign(chain, { proven: 7n, roots: new Map([[7n, request.archiveRoot]]), down: false })
		expect(await settle(port, request)).toBe("answered by the enclave")
		expect(enclave.seen).toHaveLength(1)
	})

	it("forwards every other request unchanged", async () => {
		const enclave = await countingEnclave()
		const host = startHost(guardOf({ proven: 7n, roots: new Map() }), enclave.port, { port: 0, host: "127.0.0.1" })
		closers.push(() => new Promise((r) => host.close(r)))
		const sent = frame(JSON.stringify({ method: "getAttestation" }))
		expect(await roundTrip(await listening(host), sent)).toBe("answered by the enclave")
		expect(Buffer.concat(enclave.seen).equals(sent)).toBe(true)
	})
})

describe("the local signer: the host in front of the enclave child process", () => {
	it("refuses at the enclave's response size, then co-signs an honest request with the attested key", async () => {
		const w = await settleWorld(CORE)
		const other = await settleWorld(CORE, { regAt: 6n })
		const forwarded = { ...other.request, checkpointNumber: 8n }
		const roots = new Map([
			[7n, w.request.archiveRoot],
			[8n, other.request.archiveRoot],
		])
		const signer = await startLocalSigner(guardOf({ proven: 8n, roots }), { port: 0, host: "127.0.0.1" })
		closers.push(signer.close)
		const attestation = JSON.parse(await roundTrip(signer.port, frame(JSON.stringify({ method: "getAttestation" }))))
		const key = attestation.result.userData as { publicKeyX: string; publicKeyY: string }
		const attested = keccak256(Buffer.from(key.publicKeyX.slice(2) + key.publicKeyY.slice(2), "hex")).subarray(12)
		const byHost = await settle(signer.port, { ...w.request, checkpointNumber: 9n })
		const byEnclave = await settle(signer.port, forwarded)
		expect([byHost, byEnclave]).toEqual([refusal("ARCHIVE_UNPROVEN"), refusal("S2_SIGNER_UNREGISTERED")])
		const cosigned = SettleV2Schema.parse(JSON.parse(await settle(signer.port, w.request)).result)
		const digest = Buffer32.fromString(cosignExitDigestV2(await checkSettle(w.request)))
		expect(recoverAddress(digest, Signature.fromString(cosigned.signature)).toBuffer().equals(attested)).toBe(true)
	}, 60_000)
})
