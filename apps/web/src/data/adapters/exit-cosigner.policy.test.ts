import { type ExitTicket, parseStackManifest } from "@pp/bridge-core"
import { PolicySignerRefused, SignerUnreachable, type SignerTransport } from "@pp/bridge-core/policy-signer"
import { SettleRequestError, type SettleRequestContext } from "@pp/bridge-core/settle-request"
import type { TeePinResult } from "@pp/bridge-core/tee-pin"
import { exitIdOf } from "@pp/bridge-spec/cosign"
import type { Hex } from "viem"
import { describe, expect, test, vi } from "vitest"
import { A20, A32, MANIFEST } from "../../build/fixtures/stack-manifest"
import { claimSealer } from "./claim-s1"
import { exitCosigner } from "./exit-cosigner.policy"
import { cosignFront } from "./exits"

const built = vi.hoisted(() => ({ requests: [] as unknown[][], fail: null as unknown }))
vi.mock("@pp/bridge-core/settle-request", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core/settle-request")>()),
	settleRequestFor: async (...args: unknown[]) => {
		built.requests.push(args)
		if (built.fail !== null) throw built.fail
		return { checkpointNumber: 5n }
	},
}))

const SEALING = parseStackManifest({
	...MANIFEST,
	bridge: {
		...MANIFEST.bridge,
		teeRegistry: A20("1e"),
		pcr0Hash: A32("3c"),
		teeL2Recipient: A32("1d"),
		registryArgs: { admin: A32("1a"), poster: A32("1b"), birthIntake: A32("1c"), aspSigner: A20("1f"), aspWindowSec: 900 },
		signer: { url: "http://127.0.0.1:40109" },
	},
})
const L2_TX = A32("0b") as Hex
const TICKET = {
	kind: "ragequit",
	token: A32("09"),
	payee: A20("d4"),
	amount: 25n,
	label: 7n,
	l2TxHash: L2_TX,
	messageIndexInTx: 0,
} as unknown as ExitTicket
const PIN = { number: 9n, hash: A32("9a") } as never
const COSIGNED = { ok: true, result: { checkpointNumber: "5", exitId: exitIdOf(L2_TX, 0), signature: `0x${"11".repeat(65)}` } }
const ATTESTED = JSON.stringify({ ok: true, result: { userData: { publicKeyX: A32("4a"), publicKeyY: A32("4b") } } })
const KEY: TeePinResult = {
	ok: true,
	encKey: { x: A32("5a") as Hex, y: A32("5b") as Hex },
	at: { number: 1n, hash: A32("5c") as Hex },
	local: true,
}
const NODE_INFO = { rollupVersion: 7, l1ContractAddresses: { rollupAddress: A20("61"), inboxAddress: A20("62"), outboxAddress: A20("63") } }

/** A context only its identity matters for: the request builder is replaced. */
const context = () => Object.freeze({ deployment: {}, reader: {}, node: {} }) as unknown as SettleRequestContext

describe("the policy co-signer of a build naming the enclave signer", () => {
	// Fails if the page's factory builds a ticket's settle request from anything but the context the client hands it, or
	// sends it anywhere but the front it was given.
	test("builds each settle request from the context it is handed, and asks the front it was given", async () => {
		built.requests.length = 0
		built.fail = null
		const sent: unknown[] = []
		const front: SignerTransport = async (payload) => {
			sent.push(JSON.parse(payload).method)
			return JSON.stringify(COSIGNED)
		}
		const factory = exitCosigner(SEALING, front)
		const [one, two] = [context(), context()]
		const cosign = await factory(one).cosignTicket(TICKET, PIN)
		await factory(two).cosignTicket(TICKET, PIN)
		expect(cosign).toMatchObject({ checkpointNumber: 5n, exitId: exitIdOf(L2_TX, 0) })
		expect(built.requests.map(([ctx, t, at]) => [ctx === one ? "one" : ctx === two ? "two" : "other", t, at])).toEqual([
			["one", TICKET, PIN],
			["two", TICKET, PIN],
		])
		expect(sent).toEqual(["cosignSettle", "cosignSettle"])
		expect(() => exitCosigner(parseStackManifest(MANIFEST), front)).toThrow(/policy-signer-builds-only: the manifest names no/)
	})

	// Fails if a co-signature request that never reached the signer leaves the page's verdict clear, or if one exit's own
	// failure, its settle request's or the policy's refusal of it, closes every collect and claim.
	test("through the sealer's front, a signer gone writes the page's verdict, and one exit's failures do not", async () => {
		built.fail = null
		let cosign: () => Promise<string> = async () => JSON.stringify(COSIGNED)
		const signer: SignerTransport = async (payload) => (JSON.parse(payload).method === "cosignSettle" ? cosign() : ATTESTED)
		const sealer = claimSealer(SEALING, {} as never, {
			node: { getNodeInfo: async () => NODE_INFO } as never,
			signer,
			readPin: async () => KEY,
		})
		if (sealer === undefined) throw new Error("a manifest naming the signer gives a sealer")
		const factory = exitCosigner(SEALING, cosignFront(sealer.enclave))
		const collect = () => factory(context()).cosignTicket(TICKET, PIN)
		await sealer.ready()
		built.fail = new SettleRequestError("S1_MISSING")
		await expect(collect()).rejects.toMatchObject({ code: "S1_MISSING" })
		built.fail = null
		cosign = async () => JSON.stringify({ ok: false, error: "S2_EXPIRED" })
		await expect(collect()).rejects.toBeInstanceOf(PolicySignerRefused)
		expect(sealer.watch.verdict()).toBeNull()
		cosign = async () => Promise.reject(new SignerUnreachable())
		await expect(collect()).rejects.toBeInstanceOf(SignerUnreachable)
		expect(sealer.watch.verdict()).toMatchObject({ kind: "unreachable", code: "SIGNER_UNREACHABLE" })
	})
})
