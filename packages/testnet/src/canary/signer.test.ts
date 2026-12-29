import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { serializeStackManifest } from "@pp/bridge-core"
import { S1_ANCHOR_MARGIN } from "@pp/bridge-core/validity-request"
import type { Address, Hex } from "viem"
import { describe, expect, it, vi } from "vitest"
import { toStackManifest } from "../manifest"
import { parseDeployment } from "../schema"
import { scratchHome } from "../test-support"
import { checkedSigner, pinnedManifest } from "./signer"

const m = vi.hoisted(() => ({ readTeePin: vi.fn(), teePinInputOf: vi.fn(), registrationMessageOf: vi.fn(), teeRegistryFor: vi.fn() }))
vi.mock("@pp/bridge-core/tee-pin", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core/tee-pin")>()),
	readTeePin: m.readTeePin,
	teePinInputOf: m.teePinInputOf,
}))
vi.mock("@pp/bridge-core/validity-request", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core/validity-request")>()),
	registrationMessageOf: m.registrationMessageOf,
}))
vi.mock("../guards", async (actual) => ({ ...(await actual<typeof import("../guards")>()), teeRegistryFor: m.teeRegistryFor }))

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address
const PIN = { teeRegistry: a(0x40), pcr0Hash: `0x${"0c".repeat(32)}` as Hex, teeL2Recipient: `0x${"0d".repeat(32)}` as Hex }
const KEY = { ok: true, encKey: { x: "0x01", y: "0x02" }, at: { number: 9n, hash: "0x03" }, local: false } as const
const LEAF = 5n

/** A signer that attests one key, as the enclave's `getAttestation` answers. */
const attesting = async () =>
	JSON.stringify({ ok: true, result: { userData: { publicKeyX: `0x${"11".repeat(32)}`, publicKeyY: `0x${"22".repeat(32)}` } } })

/** A node at `tip` whose L1→L2 tree holds `leaves[i]` leaves at the i-th read, the last one from then on. */
function node(tip: number, ...leaves: bigint[]) {
	const asked: number[] = []
	const getBlockData = vi.fn(async ({ number }: { number: number }) => {
		asked.push(number)
		const n = leaves[Math.min(asked.length, leaves.length) - 1] as bigint
		return { header: { state: { l1ToL2MessageTree: { nextAvailableLeafIndex: Number(n) } } } }
	})
	const nodeInfo = { l1ContractAddresses: { rollupAddress: a(1), inboxAddress: a(2), outboxAddress: a(3) }, rollupVersion: 7 }
	return { node: { getBlockNumber: async () => tip, getBlockData, getNodeInfo: async () => nodeInfo } as never, asked }
}

function preflight(o: { live?: boolean; tip?: number; leaves?: bigint[]; budgetMs?: number } = {}) {
	m.teePinInputOf.mockReturnValue({ pin: PIN })
	m.registrationMessageOf.mockResolvedValue({ key: "0x04", index: LEAF })
	const n = node(o.tip ?? 100, ...(o.leaves ?? [LEAF + 1n]))
	const lines: string[] = []
	const p = {
		transport: attesting,
		manifest: {} as never,
		l1: {} as never,
		node: n.node,
		live: o.live ?? true,
		log: (l: string) => lines.push(l),
		budgetMs: o.budgetMs ?? 60_000,
		pollMs: 1,
	}
	return { p, asked: n.asked, lines }
}

describe("the checked signer", () => {
	it("takes a key the pin reads once its registration is in the tree of the block before an S1 anchor", async () => {
		m.readTeePin.mockResolvedValue(KEY)
		const { p, asked, lines } = preflight({ tip: 100, leaves: [LEAF, LEAF + 1n] })
		const s = await checkedSigner(p)
		expect([s.key, s.pin, s.transport, asked]).toEqual([KEY, PIN, attesting, [100 - S1_ANCHOR_MARGIN - 1, 100 - S1_ANCHOR_MARGIN - 1]])
		expect(lines).toEqual([`waiting for the signer's registration (L1→L2 leaf ${LEAF}) to reach the L2 tree`])
	})

	it("refuses a key the file's pin refuses", async () => {
		m.readTeePin.mockResolvedValue({ ok: false, refusal: "TEE_NOT_REGISTERED" })
		await expect(checkedSigner(preflight().p)).rejects.toMatchObject({
			guard: "enclave",
			message: expect.stringMatching(/^enclave: the file's pin refuses the signer 0x[0-9a-fA-F]{40}: TEE_NOT_REGISTERED$/),
		})
	})

	it("refuses on a live run a key only the local stack's allowances let through", async () => {
		m.readTeePin.mockResolvedValue({ ...KEY, local: true })
		await expect(checkedSigner(preflight({ live: true }).p)).rejects.toMatchObject({
			guard: "enclave",
			message: expect.stringMatching(/passes only the local stack's allowances$/),
		})
		await expect(checkedSigner(preflight({ live: false }).p)).resolves.toMatchObject({ key: { local: true } })
	})

	it("refuses a registration not in the L2 tree within its budget", async () => {
		m.readTeePin.mockResolvedValue(KEY)
		await expect(checkedSigner(preflight({ tip: 2, leaves: [LEAF], budgetMs: 20 }).p)).rejects.toMatchObject({
			guard: "enclave",
			message: expect.stringMatching(new RegExp(`registration \\(L1→L2 leaf ${LEAF}\\) is not in the L2 tree at block 1 in time$`)),
		})
	})
})

describe("the pinned manifest", () => {
	const d = { network: {}, expected: {} } as never
	const manifest = { bridge: { portal: a(0x99) } } as never

	it("refuses a live generation that binds no enclave registry", async () => {
		await expect(pinnedManifest({ kind: "live" }, {} as never, d, manifest, `0x${"ab".repeat(48)}`)).rejects.toMatchObject({
			guard: "enclave",
			message: expect.stringMatching(/the generation binds no enclave registry/),
		})
	})

	/** A stack manifest whose generation carries `pin`, as the local stack writes one, or none. */
	const stack = (pin?: typeof PIN) => {
		const own = parseDeployment(
			JSON.parse(readFileSync(fileURLToPath(new URL("../../deployments/testnet-own.json", import.meta.url)), "utf8")),
		)
		const m = toStackManifest(own)
		const path = join(scratchHome(), "stack.json")
		writeFileSync(path, serializeStackManifest({ ...m, bridge: { ...(m.bridge as NonNullable<typeof m.bridge>), ...pin } }))
		return { kind: "rehearse", manifest: path } as const
	}

	it("on a rehearsal, carries the stack manifest's pin once the portal takes its registry, and refuses a manifest with none", async () => {
		m.teeRegistryFor.mockResolvedValue({ registry: a(0x40), keyRequired: true })
		const l1 = { readContract: async () => a(0x40) } as never
		expect((await pinnedManifest(stack(PIN), l1, d, manifest, undefined)).bridge).toEqual({ portal: a(0x99), ...PIN })
		await expect(pinnedManifest(stack(), l1, d, manifest, undefined)).rejects.toMatchObject({
			guard: "enclave",
			message: expect.stringMatching(/records no enclave pin$/),
		})
	})

	it("refuses a portal that takes co-signatures from another registry than the pin's", async () => {
		m.teeRegistryFor.mockResolvedValue({ registry: a(0x40), keyRequired: true })
		const l1 = { readContract: async () => a(0x41) } as never
		await expect(pinnedManifest(stack(PIN), l1, d, manifest, undefined)).rejects.toMatchObject({
			guard: "enclave",
			message: expect.stringMatching(new RegExp(`the portal takes co-signatures from ${a(0x41)}, the file's pin names ${a(0x40)}`)),
		})
	})
})
