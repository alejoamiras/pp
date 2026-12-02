import { afterEach, expect, mock, test } from "bun:test"
import * as fetched from "../env/fetch/index.ts"
import { deployPoolOn } from "./deploy.ts"

const real = { ...fetched }
afterEach(() => mock.module("../env/fetch/index.ts", () => real))

const o = {
	rpcUrl: "http://127.0.0.1:1",
	sendRpcUrl: "http://127.0.0.1:1",
	chainId: 11155111,
	deployerKey: `0x${"11".repeat(32)}`,
	mint: { to: `0x${"22".repeat(20)}`, amount: 1n },
	runDir: "",
	checkBuild: () => {
		throw new Error("checkBuild ran")
	},
} as const

test("refuses a relative forge before any read, build or key use", async () => {
	await expect(deployPoolOn({ ...o, forge: "forge" })).rejects.toThrow("forge must be an absolute path, not forge")
	await expect(deployPoolOn({ ...o, forge: "./bin/forge" })).rejects.toThrow("forge must be an absolute path, not ./bin/forge")
})

test("verifies the fetched checkout against its fetch before any read, build or key use", async () => {
	mock.module("../env/fetch/index.ts", () => ({
		...real,
		verifiedCheckout: async () => {
			throw new Error("the checkout changed since its fetch")
		},
	}))
	await expect(deployPoolOn({ ...o, forge: "/pinned/forge" })).rejects.toThrow("the checkout changed since its fetch")
})
