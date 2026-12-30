import { PolicySignerRefused } from "@pp/bridge-core/policy-signer"
import { describe, expect, test } from "vitest"
import { relaySealed } from "./spend-s1"

/** Bytes whose base64 needs no padding: 00 ff 10. */
const PAYLOAD = "0x00ff10"

/** The front's answer as it writes one: its JSON padded with spaces to a fixed size. */
const padded = (answer: unknown) => JSON.stringify(answer).padEnd(512, " ")

const refusedAs = (p: Promise<unknown>) =>
	p.then(
		() => "relayed",
		(e: unknown) => (e instanceof PolicySignerRefused ? e.code : e),
	)

describe("the relay of a sealed request", () => {
	// Fails if the front is asked for anything but the sealed request's bytes under `encrypted`, or its ciphertext reaches
	// the wallet other than as the front wrote it.
	test("asks the front for the sealed request alone, and returns its ciphertext as written", async () => {
		const asked: unknown[] = []
		const ciphertext = await relaySealed(async (request) => {
			asked.push(JSON.parse(request))
			return padded({ ok: true, ciphertext: "c2VhbGVk+/==" })
		}, PAYLOAD)
		expect(asked).toEqual([{ method: "encrypted", payload: "AP8Q" }])
		expect(ciphertext).toBe("c2VhbGVk+/==")
	})

	// Fails if a refusal the front gives in the clear loses its code, or an answer with no ciphertext to hand on reads as
	// anything but malformed: the page would hand the wallet nothing, or say why it could not.
	test.each([
		["a refusal in the clear", padded({ ok: false, error: "BUSY" }), "BUSY"],
		["a refusal with no code", padded({ ok: false, error: "" }), "RESPONSE_MALFORMED"],
		["no JSON", "{", "RESPONSE_MALFORMED"],
		["no answer", padded(null), "RESPONSE_MALFORMED"],
		["an answer in the clear, with no ciphertext", padded({ ok: true, result: { s1: "0x01" } }), "RESPONSE_MALFORMED"],
	])("%s: %s", async (_, answer, code) => {
		expect(await refusedAs(relaySealed(async () => answer, PAYLOAD))).toBe(code)
	})
})
