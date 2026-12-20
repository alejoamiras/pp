import { Fr } from "@aztec-labs/aztec.js/fields"
import { Gas, GasFees, GasSettings } from "@aztec-labs/stdlib/gas"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { secretDerivationTypedData } from "@pp/pool-client"
import type { Address, Hex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { SnapshotError } from "@pp/label-paths"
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

const { deployAndClaim, runCanary } = await import("./run")

const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex
const OWNER_KEY = `0x${"11".repeat(32)}` as Hex
const SECRET = `0x${"22".repeat(32)}` as Hex
const PAYEE = privateKeyToAccount(OWNER_KEY).address
const ASSET: Address = `0x${"ab".repeat(20)}`

/** The attach step's context: a fresh account that fails, so a run that gets past the watch stops there. */
function context(stop: () => Promise<void>) {
	m.openBridgeSession.mockResolvedValue({
		pool: { notes: async () => [{ status: "approved", value: 10n, asset: ASSET, label: 1n }] },
	})
	m.activePath.mockResolvedValue({ record: { sequence: 5n } })
	m.device.mockResolvedValue({ stop })
	m.account.mockRejectedValue(new Error("no account"))
	m.generateKey.mockReturnValue(SECRET)
	return {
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
			record: async () => ({ sequence: 5n, birthSize: 2n }),
			snapshot: async () => ({}),
		},
		ownerKey: OWNER_KEY,
		payee: PAYEE,
		minSequence: 5n,
		report: new CanaryReport(scratchHome(), { command: "canary", target: "t", l1ChainId: 1 }),
	}
}

describe("the canary's attach and account steps", () => {
	it("scrubs the owner's derivation signature and the fresh account's secrets, and stops the device when the account fails", async () => {
		const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true)
		onTestFinished(() => quiet.mockRestore())
		const stop = vi.fn(async () => {})
		const counted = { kind: "counted", count: 1n }
		m.watchLists.mockResolvedValue({ overlap: [], shields: counted, payments: counted, birthBound: "within", headroom: 1n })
		await expect(runCanary(context(stop) as never)).rejects.toThrow("no account")
		const signature = await privateKeyToAccount(OWNER_KEY).signTypedData(secretDerivationTypedData(PAYEE))
		const { signingKey, secretKey } = await deriveNuloAccountKeys(Fr.fromHexString(SECRET))
		expect(m.watchLists.mock.calls.length).toBe(1)
		expect([stop.mock.calls.length, m.device.mock.calls[0]?.[1]]).toEqual([1, { proverEnabled: true, sandboxKeysOnly: false }])
		expect(redact([signature, SECRET, signingKey.toString(), secretKey.toString()].join(" "))).toBe(
			Array(4).fill("[redacted]").join(" "),
		)
	})

	it("fails on more births than counted shields and payments, a history not served whole, or a snapshot that is not the record's", async () => {
		const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true)
		onTestFinished(() => quiet.mockRestore())
		const none = { kind: "counted", count: 0n }
		const over = { overlap: [], shields: { kind: "counted", count: 1n }, payments: none, birthBound: "over", headroom: 1n }
		const pruned = { kind: "indeterminate", reason: "pruned" }
		const unknown = { overlap: [], shields: pruned, payments: none, birthBound: "indeterminate", headroom: 1n }
		const cases: [string, () => void, RegExp | string][] = [
			[
				"over",
				() => m.watchLists.mockResolvedValue(over),
				/^BIRTHS_OVER_SOURCES: 2 births declared, 1 shields and 0 request payments landed$/,
			],
			[
				"not the record's",
				() => m.watchLists.mockRejectedValue(new SnapshotError("SizeMismatch", "birthSize")),
				/^BOT_SNAPSHOT: SizeMismatch/,
			],
			[
				"indeterminate",
				() => m.watchLists.mockResolvedValue(unknown),
				/^BIRTH_HISTORY_MISSING: no whole ShieldDebited history from block 1 through block \d+: pruned$/,
			],
		]
		for (const [name, arrange, refusal] of cases) {
			m.openBridgeSession.mockClear()
			arrange()
			await expect(runCanary(context(vi.fn(async () => {})) as never), name).rejects.toThrow(refusal)
			// A refusal at the watch opens no session.
			expect(m.openBridgeSession.mock.calls.length, name).toBe(0)
		}
	})
})

describe("the canary's deploy-and-claim step", () => {
	it("holds the sponsor to each claim's own fee limit and sends no claim it does not cover, alone or after the split's deploy", async () => {
		const { BridgeClientError } = await import("@pp/bridge-core")
		// 10 DA and 20 L2 gas at (1, 2) per unit: a fee limit of 50.
		const gasSettings = GasSettings.fallback({ gasLimits: new Gas(10, 20), maxFeesPerGas: new GasFees(1, 2) })
		const proven = { tx: { getGasSettings: () => gasSettings }, txHash: h(5) }
		for (const apart of [false, true]) {
			const client = {
				checkSponsor: vi.fn(async (_limit: bigint) => Promise.reject(new BridgeClientError("SPONSOR_SHORT"))),
				claimPayload: vi.fn(async () => ({})),
			}
			const account = {
				proveDeployAndClaim: vi.fn(async () => (apart ? Promise.reject(new Error("no proof")) : proven)),
				deploy: vi.fn(async () => {}),
				prove: vi.fn(async () => proven),
			}
			const report = { set: vi.fn(), push: vi.fn(), flush: vi.fn() }
			const c = { client, report, log: () => {} } as never
			await expect(deployAndClaim(c, { account } as never, {} as never, {} as never), `apart: ${apart}`).rejects.toMatchObject({
				code: "SPONSOR_SHORT",
			})
			expect([client.checkSponsor.mock.calls, report.push.mock.calls.length], `apart: ${apart}`).toEqual([[[50n]], 0])
			expect([account.deploy.mock.calls.length, account.prove.mock.calls.length]).toEqual(apart ? [1, 1] : [0, 0])
		}
	})

	// The split's claim is a new proof, so it takes a new draft and with it a new output seed: the first draft's notes
	// may already have been seen in a transaction that failed or reverted.
	it("proves the split's claim from a fresh draft, never the one the joint transaction carried", async () => {
		let drafts = 0
		const client = {
			checkSponsor: vi.fn(async () => {}),
			claimPayload: vi.fn(async () => ({ draft: ++drafts })),
		}
		const account = {
			proveDeployAndClaim: vi.fn(async (_draft: unknown) => Promise.reject(new Error("no proof"))),
			deploy: vi.fn(async () => {}),
			prove: vi.fn(async (_draft: unknown) => Promise.reject(new Error("stop after the proof"))),
		}
		const c = { client, report: { set: vi.fn(), push: vi.fn(), flush: vi.fn() }, log: () => {} } as never
		await expect(deployAndClaim(c, { account } as never, {} as never, {} as never)).rejects.toThrow("stop after the proof")
		expect([account.proveDeployAndClaim.mock.calls[0]?.[0], account.prove.mock.calls[0]?.[0]]).toEqual([{ draft: 1 }, { draft: 2 }])
	})
})
