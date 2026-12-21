import { L1_READ_TIMEOUT_MS } from "@pp/bridge-core/timing"
import { BOUNDED_HTTP_KEY } from "@pp/l1-http"
import { describe, expect, it } from "vitest"
import { spendConfigOf } from "./spend-config"

const LINK = {
	pool: { asset: "0x0000000000000000000000000000000000000005" },
	bridge: {
		factory: "0x0000000000000000000000000000000000000006",
		portal: "0x0000000000000000000000000000000000000007",
		hub: `0x${"08".repeat(32)}`,
		token: `0x${"09".repeat(32)}`,
		registry: `0x${"0a".repeat(32)}`,
	},
} as const

describe("spendConfigOf", () => {
	it("has no L1 client and no link on a run that names neither", () => {
		expect(spendConfigOf({ l1ChainId: 31337, l1Rpc: null, link: null, policy: false })).toStrictEqual({
			manifest: null,
			policy: false,
			l1: null,
		})
	})

	it("builds one bounded L1 client on first use, and the link's manifest on the wallet's chain", () => {
		const config = spendConfigOf({ l1ChainId: 31337, l1Rpc: "http://127.0.0.1:8545", link: LINK, policy: true })
		expect(config.manifest).toStrictEqual({ chainId: 31337, ...LINK })
		expect(config.policy).toBe(true)
		const client = config.l1?.()
		expect(client).toBe(config.l1?.())
		expect(client?.transport).toMatchObject({ key: BOUNDED_HTTP_KEY, timeout: L1_READ_TIMEOUT_MS, url: "http://127.0.0.1:8545" })
		expect(client?.ccipRead).toBe(false)
	})
})
