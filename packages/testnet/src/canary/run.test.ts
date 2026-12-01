import { Fr } from "@aztec-labs/aztec.js/fields"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { secretDerivationTypedData } from "@pp/pool-client"
import type { Address, Hex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { redact } from "../redact"
import { CanaryReport } from "../report"
import { scratchHome } from "../test-support"

const m = vi.hoisted(() => ({
	openBridgeSession: vi.fn(),
	activePath: vi.fn(),
	device: vi.fn(),
	account: vi.fn(),
	generateKey: vi.fn(),
	watchLists: vi.fn(),
}))
vi.mock("@pp/bridge-core", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core")>()),
	openBridgeSession: m.openBridgeSession,
}))
vi.mock("@pp/bridge-core/account", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core/account")>()),
	device: m.device,
	account: m.account,
}))
vi.mock("../checked-transfer", async (actual) => ({ ...(await actual<typeof import("../checked-transfer")>()), activePath: m.activePath }))
vi.mock("../watch", async (actual) => ({ ...(await actual<typeof import("../watch")>()), watchLists: m.watchLists }))
vi.mock("../keyfile", async (actual) => ({ ...(await actual<typeof import("../keyfile")>()), generateKey: m.generateKey }))
vi.mock("../manifest", async (actual) => ({ ...(await actual<typeof import("../manifest")>()), toStackManifest: () => ({}) }))
vi.mock("@pp/pool-client/testing", () => ({ circuitsDir: () => "/no-circuits" }))

const { runCanary } = await import("./run")

const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex
const OWNER_KEY = `0x${"11".repeat(32)}` as Hex
const SECRET = `0x${"22".repeat(32)}` as Hex
const PAYEE = privateKeyToAccount(OWNER_KEY).address
const ASSET: Address = `0x${"ab".repeat(20)}`

describe("the canary's attach and account steps", () => {
	it("scrubs the owner's derivation signature and the fresh account's secrets, and stops the device when the account fails", async () => {
		const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true)
		onTestFinished(() => quiet.mockRestore())
		const stop = vi.fn(async () => {})
		m.openBridgeSession.mockResolvedValue({
			pool: { notes: async () => [{ status: "approved", value: 10n, asset: ASSET, label: 1n }] },
		})
		m.activePath.mockResolvedValue({ record: { sequence: 5n } })
		m.device.mockResolvedValue({ stop })
		m.account.mockRejectedValue(new Error("no account"))
		m.generateKey.mockReturnValue(SECRET)
		m.watchLists.mockResolvedValue({ overlap: [], shields: { kind: "counted", count: 0n }, birthBound: "within", headroom: 1n })
		const c = {
			d: {
				expected: { amounts: { bridge: 10n } },
				pool: { asset: ASSET },
				bridge: { factory: ASSET, token: h(9) },
				network: { aztecNode: "n" },
			},
			l1: { readContract: async () => false },
			node: {
				getTxReceipt: async () => ({ status: "checkpointed", executionResult: "success", blockNumber: 7, blockHash: h(70) }),
				getBlockData: async () => ({ blockHash: h(70) }),
			},
			postHash: h(1),
			spendIo: {
				tip: async () => ({ number: 7, hash: h(70), timestamp: 0n }),
				record: async () => ({ sequence: 5n, birthSize: 0n }),
				snapshot: async () => ({}),
			},
			ownerKey: OWNER_KEY,
			payee: PAYEE,
			minSequence: 5n,
			report: new CanaryReport(scratchHome(), { command: "canary", target: "t", l1ChainId: 1 }),
		}
		await expect(runCanary(c as never)).rejects.toThrow("no account")
		const signature = await privateKeyToAccount(OWNER_KEY).signTypedData(secretDerivationTypedData(PAYEE))
		const { signingKey, secretKey } = await deriveNuloAccountKeys(Fr.fromHexString(SECRET))
		expect(m.watchLists.mock.calls.length).toBe(1)
		expect([stop.mock.calls.length, m.device.mock.calls[0]?.[1]]).toEqual([1, { proverEnabled: true, sandboxKeysOnly: false }])
		expect(redact([signature, SECRET, signingKey.toString(), secretKey.toString()].join(" "))).toBe(
			Array(4).fill("[redacted]").join(" "),
		)
	})
})
