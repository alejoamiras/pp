/**
 * The experimental local generation's enclave signer: the stand-in enclave behind its host, with a loopback HTTP front
 * for one page origin, registered on the stack's enclave registry under the enclave's own key. Chain 31337 over a
 * loopback RPC only; the stand-in attests with a mock no real verifier accepts.
 */
import * as net from "node:net"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { claimPort, releasePorts, type RowRef } from "@pp/run-isolation/ports"
import type { TeeKeys } from "@pp/tee-signer"
import { boundedHttp } from "@pp/l1-http"
import { type Account, type Address, createPublicClient, type Hex, keccak256 } from "viem"
import { type ArchiveGuard, frame, type LocalSigner, startLocalSigner } from "../local-signer"
import { L1_READ_TIMEOUT_MS } from "../../src/client/timing"
import { rollupEndpointsOf } from "../../src/generation-bindings"
import { CHAIN_ID } from "../sandbox/constants"
import { createNode } from "../script-bootstrap"
import { isLoopbackRpc, type LocalEnclaveRegistration, registerLocalEnclave } from "./local-tee"

export type StackSignerOptions = {
	l1Rpc: string
	/** The Aztec node whose rollup the host proves settle archives against: the one a generation deployed after it pins. */
	aztecNode: string
	teeRegistry: Address
	/** A funded account that sends the registration. */
	account: Account
	/** The owner the HTTP front's port is claimed under in the host's port registry, and released from on close. */
	runId: string
	/** The one page origin the HTTP front answers. */
	origin: string
}

/**
 * The front's origin, the host's framed loopback port, the enclave's signing address, its process group leader, and the
 * teardown of both.
 */
export type StackSigner = { url: string; port: number; address: Address; pid: number; close: () => Promise<void> }

export type StackSignerDeps = {
	claimPort: (runId: string, service: string) => Promise<number>
	releasePorts: (runId: string) => Promise<void>
	chainId: (l1Rpc: string) => Promise<number>
	rollup: (aztecNode: string) => Promise<Address>
	start: (
		g: ArchiveGuard,
		listen: net.ListenOptions,
		o: { http?: { port: number; origin: string }; release?: RowRef[] },
	) => Promise<LocalSigner & { httpUrl?: string }>
	attest: (port: number) => Promise<{ keys: TeeKeys; address: Address }>
	register: (r: LocalEnclaveRegistration) => Promise<void>
}

/** The request `text`, framed, to the host on loopback `port`, and the text of its one framed response. */
export function roundTrip(port: number, text: string): Promise<string> {
	const bytes = frame(Buffer.from(text))
	return new Promise((resolve, reject) => {
		let held = Buffer.alloc(0)
		const socket = net.connect(port, "127.0.0.1", () => socket.write(bytes))
		socket.on("data", (chunk) => {
			held = Buffer.concat([held, chunk])
			if (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
				socket.end()
				resolve(held.subarray(4, 4 + held.readUInt32BE(0)).toString())
			}
		})
		socket.once("error", reject)
		socket.once("close", () => reject(new Error("the signer closed the connection unanswered")))
	})
}

/** A 32-byte word as the enclave's JSON writes one. */
const word = (v: unknown, name: string): Hex => {
	if (typeof v !== "string" || !/^0x[0-9a-f]{64}$/i.test(v)) throw new Error(`the attestation's ${name} is not a 32-byte word`)
	return v.toLowerCase() as Hex
}

/** The stand-in enclave's keys as it attests them on the host's `port`, in the form the registry takes, and its address. */
export async function attestedKeys(port: number): Promise<{ keys: TeeKeys; address: Address }> {
	const answer = JSON.parse(await roundTrip(port, jsonStringify({ method: "getAttestation" })))
	if (!answer.ok) throw new Error(`the signer refused getAttestation: ${answer.error}`)
	const u = answer.result?.userData ?? {}
	const keys = {
		pubKeyX: word(u.publicKeyX, "publicKeyX"),
		pubKeyY: word(u.publicKeyY, "publicKeyY"),
		encPubKeyX: word(u.encPubKeyX, "encPubKeyX"),
		encPubKeyY: word(u.encPubKeyY, "encPubKeyY"),
	}
	const address = `0x${keccak256(`0x${keys.pubKeyX.slice(2)}${keys.pubKeyY.slice(2)}`).slice(-40)}` as Address
	return { keys, address }
}

const client = (l1Rpc: string) =>
	createPublicClient({ transport: boundedHttp(l1Rpc, { timeout: L1_READ_TIMEOUT_MS, redirect: "error" }), ccipRead: false })

const DEPS: StackSignerDeps = {
	claimPort: (runId, service) => claimPort(runId, service),
	releasePorts,
	chainId: (l1Rpc) => client(l1Rpc).getChainId(),
	rollup: async (aztecNode) => (await rollupEndpointsOf(createNode(aztecNode))).rollup,
	start: (g, listen, o) => startLocalSigner(g, listen, o),
	attest: attestedKeys,
	register: registerLocalEnclave,
}

/**
 * Starts the signer and registers it. Its HTTP front listens on a port claimed under `runId`; its enclave runs as a
 * watched process group this process owns. `close` ends the fronts, then that group, then releases the port; every
 * call returns that one promise.
 * @throws Error before any request when `l1Rpc` is not loopback, and before anything starts when its chain is not 31337
 */
export async function startStackSigner(o: StackSignerOptions, d: StackSignerDeps = DEPS): Promise<StackSigner> {
	if (!isLoopbackRpc(o.l1Rpc)) throw new Error(`a stack signer serves a loopback RPC only, not ${o.l1Rpc}`)
	const chainId = await d.chainId(o.l1Rpc)
	if (chainId !== CHAIN_ID) throw new Error(`a stack signer serves chain ${CHAIN_ID} only, not ${chainId}`)
	const guard: ArchiveGuard = {
		reader: client(o.l1Rpc),
		rollup: await d.rollup(o.aztecNode),
		teeRegistries: [o.teeRegistry],
	}
	const port = await d.claimPort(o.runId, "tee-signer")
	let signer: Awaited<ReturnType<StackSignerDeps["start"]>>
	try {
		// The enclave's group frees the front's row if this process dies before `close` releases it.
		const release = [{ port, service: "tee-signer", owner: o.runId }]
		signer = await d.start(guard, { host: "127.0.0.1", port: 0 }, { http: { port, origin: o.origin }, release })
	} catch (err) {
		await d.releasePorts(o.runId)
		throw err
	}
	let closed: Promise<void> | undefined
	const close = () => {
		closed ??= signer.close().finally(() => d.releasePorts(o.runId))
		return closed
	}
	try {
		if (!signer.httpUrl) throw new Error("the signer started without its HTTP front")
		const { keys, address } = await d.attest(signer.port)
		await d.register({ l1Rpc: o.l1Rpc, account: o.account, teeRegistry: o.teeRegistry, keys, address })
		return { url: signer.httpUrl, port: signer.port, address, pid: signer.pid, close }
	} catch (err) {
		await close()
		throw err
	}
}
