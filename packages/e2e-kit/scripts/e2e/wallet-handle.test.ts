import type { StackManifest } from "@pp/bridge-core/stack-manifest"
import { describe, expect, it } from "vitest"
import { identityOf } from "../../test-wallet/identity"
import { walletHandleOf } from "./wallet-handle"

const evm = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const
const aztec = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const

const POOL_ONLY: StackManifest = {
	version: 1,
	chainId: 31337,
	l1Rpc: "http://127.0.0.1:10285",
	aztecNode: "http://127.0.0.1:12024",
	pool: {
		poolVault: evm(1),
		entrypoint: evm(2),
		aspRegistry: evm(3),
		keystore: evm(4),
		asset: evm(5),
		deployBlock: 18n,
		aspApiUrl: "http://127.0.0.1:19001",
	},
}
const BRIDGE = {
	factory: evm(6),
	portal: evm(7),
	hub: aztec(8),
	token: aztec(9),
	registry: aztec(10),
	registryArgs: { admin: aztec(18), poster: aztec(11), birthIntake: aztec(12), aspSigner: evm(19), aspWindowSec: 900 },
	teeRegistry: evm(15),
	teeL2Recipient: aztec(17),
}
const PINNED: StackManifest = {
	...POOL_ONLY,
	bridge: { ...BRIDGE, deployBlock: 2n ** 64n, decimals: 6, nameWord: aztec(13), symbolWord: aztec(14), pcr0Hash: aztec(16) },
}
const SIGNED: StackManifest = {
	...PINNED,
	bridge: { ...(PINNED.bridge as NonNullable<StackManifest["bridge"]>), signer: { url: "http://127.0.0.1:19004" } },
}

/** The handle as `stack.ts` writes it and the wallet's build reads it back. */
const written = (m: StackManifest) => JSON.parse(JSON.stringify(walletHandleOf(m, 3)))

describe("walletHandleOf", () => {
	it("carries exactly the link's manifest fields, and a policy only where the generation names a signer", () => {
		expect(written(PINNED).link).toStrictEqual({ pool: { asset: evm(5) }, bridge: BRIDGE })
		expect([written(PINNED).policy, written(SIGNED).policy]).toStrictEqual([false, true])
		expect(written(POOL_ONLY)).toMatchObject({ tee: null, link: null, policy: false })
	})

	it("writes what the wallet's build reads back unchanged", () => {
		for (const m of [POOL_ONLY, PINNED, SIGNED])
			expect(identityOf(written(m), "http://127.0.0.1:5173")).toStrictEqual({ ...written(m), appOrigin: "http://127.0.0.1:5173" })
	})
})
