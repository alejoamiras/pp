import { BOUNDED_HTTP_KEY } from "@pp/l1-http"
import { expect, it } from "vitest"
import { L1_READ_TIMEOUT_MS, l1Client } from "./l1"

it("reads L1 over the bounded transport, each attempt within 10 s, body included, with viem's three retries", () => {
	expect(L1_READ_TIMEOUT_MS).toBe(10_000)
	const client = l1Client("http://127.0.0.1:9")
	expect(client.transport).toMatchObject({ key: BOUNDED_HTTP_KEY, timeout: L1_READ_TIMEOUT_MS, retryCount: 3 })
	expect(client.ccipRead).toBe(false)
})
