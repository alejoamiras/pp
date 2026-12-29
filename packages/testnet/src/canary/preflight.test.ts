import type { Address } from "viem"
import { expect, it, vi } from "vitest"
import { cosigning } from "./preflight"

const m = vi.hoisted(() => ({ readTeePin: vi.fn() }))
vi.mock("@pp/bridge-core/tee-pin", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core/tee-pin")>()),
	readTeePin: m.readTeePin,
	teePinInputOf: () => ({ pin: {} }),
}))
vi.mock("./signer", async (actual) => ({ ...(await actual<typeof import("./signer")>()), pinnedManifest: async () => ({}) }))
vi.mock("../manifest", () => ({ toStackManifest: () => ({}) }))
vi.mock("./framed", () => ({
	framedSigner: () => async () =>
		JSON.stringify({ ok: true, result: { userData: { publicKeyX: `0x${"11".repeat(32)}`, publicKeyY: `0x${"22".repeat(32)}` } } }),
}))

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address
const nodeInfo = { l1ContractAddresses: { rollupAddress: a(1), inboxAddress: a(2), outboxAddress: a(3) }, rollupVersion: 7 }

it("refuses on a live run a signer whose key only the local stack's allowances pass, before it reads a registration", async () => {
	m.readTeePin.mockResolvedValue({ ok: true, encKey: { x: "0x01", y: "0x02" }, at: { number: 9n, hash: "0x03" }, local: true })
	const g = { d: {} as never, l1: {} as never, node: { getNodeInfo: async () => nodeInfo } as never }
	const r = { set: vi.fn() } as never
	await expect(cosigning(g, { kind: "live" }, `0x${"ab".repeat(48)}`, 7001, r, () => {})).rejects.toMatchObject({
		guard: "enclave",
		message: expect.stringMatching(/passes only the local stack's allowances$/),
	})
})
