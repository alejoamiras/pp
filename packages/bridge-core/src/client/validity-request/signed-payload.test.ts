import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { FIXTURES_DIR, RecordingSchema } from "@pp/tee-policy/fixtures"
import type { ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { type P256Point, VALIDITY_REQUEST_BUCKETS } from "@pp/tee-seal"
import { bytesToHex } from "viem"
import { describe, expect, it } from "vitest"
import { PolicySignerRefused } from "../policy-signer"
import { ValidityRequestError } from "./errors"
import { payloadWithS1, sealForEnclave } from "./signed-payload"

const TEE_REGISTRY = `0x${"1e".repeat(20)}`
const TEE = `0x${"7e".repeat(20)}`
const REQUEST = { kind: "claims", outputs: [], seed: 7n, core: { teeRegistry: TEE_REGISTRY } } as unknown as ValidityRequestV1
/** The leaf of the enclave's registration message in the L1→L2 tree, as the registry's `$registrationMessages` reads. */
const REGISTRATION_LEAF = 5n

/** `payloadWithS1`'s input around `signer`, anchored where the L1→L2 tree's next leaf is `next`; `reads` counts L1 reads. */
function signing(signer: (payload: string) => Promise<string>, next: bigint, reads: { n: number }) {
	return {
		signer,
		sealed: { payload: new Uint8Array(1), responseKey: new Uint8Array(16) },
		reader: {
			readContract: async (call: { address: string; functionName: string; args: readonly string[] }) => {
				reads.n++
				expect([call.address, call.functionName, call.args]).toEqual([TEE_REGISTRY, "$registrationMessages", [TEE]])
				return [`0x${"11".repeat(32)}`, REGISTRATION_LEAF]
			},
		},
		request: REQUEST,
		anchor: { state: { l1ToL2MessageTree: { nextAvailableLeafIndex: Number(next) } } },
		tee: TEE,
	} as unknown as Parameters<typeof payloadWithS1>[0]
}

describe("a validity request the page sends", () => {
	it("is sealed as the wallet seals it: a signValidity call carrying the request, to the pinned enclave key's point", async () => {
		const sealed = { payload: new Uint8Array([1]), responseKey: new Uint8Array([2]) }
		const calls: [P256Point, string][] = []
		const encKey = { x: `0x${"0a".repeat(32)}`, y: `0x${"0b".repeat(32)}` } as const
		const got = await sealForEnclave(encKey, REQUEST, async (recipient, plaintext) => {
			calls.push([recipient, new TextDecoder().decode(plaintext)])
			return sealed
		})
		expect(got).toBe(sealed)
		const json = `{"method":"signValidity","params":${jsonStringify(REQUEST)}}`
		expect(calls.map(([point, text]) => [point, text.trimEnd(), text.length])).toEqual([
			[{ x: new Uint8Array(32).fill(0x0a), y: new Uint8Array(32).fill(0x0b) }, json, VALIDITY_REQUEST_BUCKETS[0]],
		])
	})

	// Fails if a sealed request's length tells the host more than its bucket: an operation, a note count or an amount.
	it("seals every recorded request, whatever its operation, notes and amounts, to one length: the floor bucket's", async () => {
		const key = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
		const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey))
		const encKey = { x: bytesToHex(raw.subarray(1, 33)), y: bytesToHex(raw.subarray(33)) }
		const names = readdirSync(FIXTURES_DIR).filter((n) => n.startsWith("s1-") && n.endsWith(".json"))
		const lengths = new Set<number>()
		for (const name of names) {
			const recording = await RecordingSchema.parseAsync(JSON.parse(readFileSync(join(FIXTURES_DIR, name), "utf8")))
			if (recording.method !== "signValidity") throw new Error(`${name} is not a validity request`)
			lengths.add((await sealForEnclave(encKey, recording.request)).payload.length)
		}
		expect(names.length).toBeGreaterThanOrEqual(10)
		// enc (65 bytes) and the AEAD tag (16) around the padded plaintext.
		expect([...lengths]).toEqual([(VALIDITY_REQUEST_BUCKETS[0] as number) + 81])
	})

	// Fails if the registration is read after the signer answers, or twice: the L1 endpoint would learn how each attempt
	// ended, and the index published could differ from the one checked.
	it("refused by the signer yields its code and no payload, the registration read once, before it", async () => {
		const reads = { n: 0 }
		const atSigner: number[] = []
		const signer = async () => {
			atSigner.push(reads.n)
			return JSON.stringify({ ok: false, error: "BUSY" })
		}
		const refused = payloadWithS1(signing(signer, REGISTRATION_LEAF + 1n, reads))
		await expect(refused).rejects.toBeInstanceOf(PolicySignerRefused)
		await expect(refused).rejects.toMatchObject({ code: "BUSY" })
		expect([atSigner, reads.n]).toEqual([[1], 1])
	})

	// Fails if the enclave is asked while the anchor's L1→L2 tree lacks its key's registration: its S1 would name a key a
	// recipient's wallet may not find yet, and the attempt would cost one of the note's few signatures.
	it("asks the enclave nothing until the anchor's L1→L2 tree holds its key's registration", async () => {
		const asked: string[] = []
		const signer = async (payload: string) => {
			asked.push(payload)
			return JSON.stringify({ ok: false, error: "BUSY" })
		}
		const early = payloadWithS1(signing(signer, REGISTRATION_LEAF, { n: 0 }))
		await expect(early).rejects.toBeInstanceOf(ValidityRequestError)
		await expect(early).rejects.toMatchObject({ code: "SIGNER_NOT_IN_ANCHOR" })
		expect(asked).toHaveLength(0)
		// A later anchor, whose tree holds the leaf, reaches the signer.
		await expect(payloadWithS1(signing(signer, REGISTRATION_LEAF + 1n, { n: 0 }))).rejects.toMatchObject({ code: "BUSY" })
		expect(asked).toHaveLength(1)
	})
})
