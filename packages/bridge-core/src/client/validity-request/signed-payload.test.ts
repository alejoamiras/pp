import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { FIXTURES_DIR, RecordingSchema } from "@pp/tee-policy/fixtures"
import type { ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { type P256Point, VALIDITY_REQUEST_BUCKETS } from "@pp/tee-seal"
import { bytesToHex } from "viem"
import { describe, expect, it } from "vitest"
import { PolicySignerRefused } from "../policy-signer"
import { payloadWithS1, sealForEnclave } from "./signed-payload"

const REQUEST = { kind: "claims", outputs: [], seed: 7n } as unknown as ValidityRequestV1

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

	it("refused by the signer yields its code and no payload, and reads no chain", async () => {
		let reads = 0
		const refused = payloadWithS1({
			signer: async () => JSON.stringify({ ok: false, error: "BUSY" }),
			sealed: { payload: new Uint8Array(1), responseKey: new Uint8Array(16) },
			reader: {
				readContract: async () => {
					reads++
					throw new Error("unread")
				},
			},
			request: REQUEST,
		} as unknown as Parameters<typeof payloadWithS1>[0])
		await expect(refused).rejects.toBeInstanceOf(PolicySignerRefused)
		await expect(refused).rejects.toMatchObject({ code: "BUSY" })
		expect(reads).toBe(0)
	})
})
