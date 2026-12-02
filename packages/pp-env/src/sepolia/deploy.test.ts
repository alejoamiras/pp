import { expect, test } from "bun:test"
import { deployPoolOn } from "./deploy.ts"

test("refuses a relative forge before any read, build or key use", async () => {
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
	await expect(deployPoolOn({ ...o, forge: "forge" })).rejects.toThrow("forge must be an absolute path, not forge")
	await expect(deployPoolOn({ ...o, forge: "./bin/forge" })).rejects.toThrow("forge must be an absolute path, not ./bin/forge")
})
