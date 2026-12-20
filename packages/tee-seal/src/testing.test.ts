import { join } from "node:path"
import type { BunPlugin } from "bun"
import { describe, expect, it } from "vitest"
import { OpenError, openResponse, sealRequest, TEST_RECIPIENT_MARK } from "./index"
import { openRequest, sealResponse, testRecipient } from "./testing"

const utf8 = (s: string) => new TextEncoder().encode(s)

describe("the test recipient", () => {
	it("opens what sealRequest seals to it, under the response key the sender holds, and answers what openResponse opens", async () => {
		const recipient = await testRecipient()
		const sealed = await sealRequest(recipient.point, utf8("request"))
		const opened = await openRequest(recipient, sealed.payload)
		expect(opened).toEqual({ plaintext: utf8("request"), responseKey: sealed.responseKey })
		const response = await sealResponse(opened.responseKey, utf8("response"))
		expect(await openResponse(sealed.responseKey, response)).toEqual(utf8("response"))
	})

	it("refuses a request sealed to another recipient, a cut payload, and a response key of the wrong length", async () => {
		const [recipient, other] = await Promise.all([testRecipient(), testRecipient()])
		const { payload } = await sealRequest(other.point, utf8("x"))
		await expect(openRequest(recipient, payload)).rejects.toThrow(OpenError)
		await expect(openRequest(other, payload.subarray(0, 64))).rejects.toThrow(OpenError)
		await expect(sealResponse(new Uint8Array(15), utf8("x"))).rejects.toThrow(/16 bytes/)
	})

	it("leaves its mark in a minified bundle that opens a request or seals a response, and the client half leaves none", async () => {
		const bundle = async (file: string, name: string) => {
			const entry: BunPlugin = {
				name: "entry",
				setup(build) {
					build.onResolve({ filter: /^entry$/ }, () => ({ path: "entry", namespace: "entry" }))
					build.onLoad({ filter: /.*/, namespace: "entry" }, () => ({
						contents: `import { ${name} } from ${JSON.stringify(join(import.meta.dirname, file))}\nexport default ${name}`,
						loader: "ts",
					}))
				},
			}
			const built = await Bun.build({ entrypoints: ["entry"], plugins: [entry], minify: true, target: "browser" })
			return (await built.outputs[0]?.text()) ?? ""
		}
		for (const name of ["openRequest", "sealResponse"]) expect(await bundle("testing.ts", name)).toContain(TEST_RECIPIENT_MARK)
		for (const name of ["sealRequest", "openResponse"]) expect(await bundle("index.ts", name)).not.toContain(TEST_RECIPIENT_MARK)
	})
})
