// Each TEE command refuses a PCR0 no registry may pin before it reads a key or any chain state: these drive the three
// command bodies themselves, so a body that stops calling `assertRegistryPcr0` fails here, not only the guard's own test.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ANVIL_CLIENT_VERSION } from "@pp/sepolia-fork/anvil"
import type { Hex } from "viem"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { GuardError } from "../errors"
import { configuredTarget } from "../schema"
import { initLedger } from "../sepolia-spend"
import { attestedEnclave } from "../tee-attestation"
import { committedPcr0, TEST_ONLY_PCR0S } from "../tee-pins"
import { scratchHome } from "../test-support"
import { cosignSettle } from "./cosign-settle-run"
import { deployTeeRegistry } from "./deploy-tee-registry-run"
import { teeRegister } from "./tee-register-run"

const read = (rel: string) => JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8"))
const OWN = read("../../fixtures/testnet-own.template.json")
const RUN3 = read("../../fixtures/nitro-run3.rpc-result.json") as { attestation: string }
// The TEST-ONLY image `contracts/bridge/evm/test/fixtures` was recorded from: well-formed, and never pinnable on Sepolia.
const TEST_ONLY = TEST_ONLY_PCR0S[1] as Hex

// What `guarded` asks before a command's own checks: the endpoint's chain id and, on a fork, that it is the pinned anvil.
const IDENTITY = ["eth_chainId", "web3_clientVersion"]
// A loopback Sepolia fork that answers only those and records every method asked; any read of chain state errors.
let server: Server
let rpc: string
const seen: string[] = []
beforeAll(async () => {
	server = createServer((req, res) => {
		let body = ""
		req.on("data", (b) => (body += b))
		req.on("end", () => {
			const { id, method } = JSON.parse(body) as { id: number; method: string }
			seen.push(method)
			const result = { eth_chainId: "0xaa36a7", web3_clientVersion: ANVIL_CLIENT_VERSION }[method]
			res.setHeader("content-type", "application/json")
			res.end(
				JSON.stringify(
					result === undefined ? { jsonrpc: "2.0", id, error: { code: -32601, message: "no" } } : { jsonrpc: "2.0", id, result },
				),
			)
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	rpc = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))
beforeEach(() => {
	seen.length = 0
})

/** The own target on the stand-in fork, `extra` merged in, with a fresh ledger: the argv every one of these commands takes. */
function setup(extra: Record<string, unknown>) {
	const home = scratchHome()
	const file = join(home, "deployment.json")
	writeFileSync(file, JSON.stringify({ ...configuredTarget(OWN), ...extra, network: { ...OWN.network, l1Rpc: rpc, l1SendRpc: rpc } }))
	const ledger = join(home, "ledger.jsonl")
	initLedger(ledger)
	// A fork run's key read starts at this variable: a get of it is the read.
	const gets = new Set<string>()
	const env = new Proxy({ PATH: process.env.PATH, PP_TESTNET_SCRATCH_HOME: join(home, "keys") } as NodeJS.ProcessEnv, {
		get: (t, k) => {
			if (typeof k === "string") gets.add(k)
			return Reflect.get(t, k)
		},
	})
	return { home, file, ledger, fork: ["--rehearse-fork", rpc], env, keyRead: () => gets.has("PP_TESTNET_SCRATCH_HOME") }
}

/** The command reached its own checks (the chain answered who it is), then refused with `message` and read nothing more. */
async function refusedFirst(run: Promise<number>, message: RegExp, keyRead: () => boolean): Promise<void> {
	const refusal = await run.then(
		() => undefined,
		(e: unknown) => e,
	)
	expect(refusal).toBeInstanceOf(GuardError)
	expect(refusal).toMatchObject({ guard: "enclave", message: expect.stringMatching(message) })
	expect(seen).toContain("eth_chainId")
	expect(seen.filter((m) => !IDENTITY.includes(m))).toEqual([])
	expect(keyRead()).toBe(false)
}

describe("the TEE commands' registry PCR0 check", () => {
	it("deploy-tee-registry refuses a TEST-ONLY image's PCR0 before any key read or chain-state read", async () => {
		const s = setup({ expected: { ...OWN.expected, teeL2Recipient: `0x${"0a".repeat(32)}` } })
		const run = deployTeeRegistry([s.file, "--ledger", s.ledger, ...s.fork], TEST_ONLY, s.env)
		await refusedFirst(run, /TEST-ONLY/, s.keyRead)
	})

	it("tee-register refuses an attestation of another image than the measured one before any key read or chain-state read", async () => {
		const s = setup({})
		const dir = join(s.home, "attestation")
		mkdirSync(dir)
		writeFileSync(join(dir, "rpc_result.json"), JSON.stringify(RUN3))
		const cose = Buffer.from(RUN3.attestation, "base64")
		writeFileSync(join(dir, "attestation.cose"), cose)
		const measured = committedPcr0()
		expect(attestedEnclave(RUN3, new Uint8Array(cose)).attestation.pcrs.PCR0.toLowerCase()).not.toBe(measured)
		const run = teeRegister([s.file, "--attestation", dir, "--ledger", s.ledger, ...s.fork], measured, s.env)
		await refusedFirst(run, /not the measured image's/, s.keyRead)
	})

	it("cosign-settle refuses a TEST-ONLY image's PCR0 before any key read or chain-state read", async () => {
		const s = setup({ pool: OWN.pool, bridge: OWN.bridge })
		const exitFile = join(s.home, "exit.json")
		writeFileSync(
			exitFile,
			JSON.stringify({
				portal: OWN.bridge.portal,
				payee: `0x${"c3".repeat(20)}`,
				amount: "1",
				epoch: "7",
				numCheckpointsInEpoch: "2",
				leafIndex: "0",
				path: [`0x${"11".repeat(32)}`],
				cosign: { checkpointNumber: "14", exitId: `0x${"22".repeat(32)}`, signature: `0x${"33".repeat(65)}` },
				rejectionCheckpoint: "13",
			}),
		)
		const run = cosignSettle([s.file, "--exit", exitFile, "--ledger", s.ledger, ...s.fork], TEST_ONLY, s.env)
		await refusedFirst(run, /TEST-ONLY/, s.keyRead)
	})
})
