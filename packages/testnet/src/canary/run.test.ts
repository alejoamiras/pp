import { Fr } from "@aztec-labs/aztec.js/fields"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { secretDerivationTypedData } from "@pp/pool-client"
import type { Address, Hex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { BridgeClientError } from "@pp/bridge-core"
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
	prepareBridgeSpend: vi.fn(),
	burnTickets: vi.fn(),
	epochThenSettle: vi.fn(),
}))
vi.mock("@pp/bridge-core", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core")>()),
	openBridgeSession: m.openBridgeSession,
	prepareBridgeSpend: m.prepareBridgeSpend,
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
vi.mock("../token", async (actual) => ({ ...(await actual<typeof import("../token")>()), tokenView: () => ({}) }))
vi.mock("./settle", () => ({ burnTickets: m.burnTickets, epochThenSettle: m.epochThenSettle }))

const { attachKeyless, exitAll, runCanary } = await import("./run")

const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex
const OWNER_KEY = `0x${"11".repeat(32)}` as Hex
const SECRET = `0x${"22".repeat(32)}` as Hex
const PAYEE = privateKeyToAccount(OWNER_KEY).address
const ASSET: Address = `0x${"ab".repeat(20)}`
const SIGNER: Address = `0x${"5e".repeat(20)}`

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
		post: { block: 7, blockHash: h(70) },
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

describe("the canary's refusals that need no key", () => {
	const POSTED = { status: "checkpointed", executionResult: "success", blockNumber: 7, blockHash: h(70) }
	function attachable(o: { paused?: boolean; status?: string } = {}) {
		const calls: string[] = []
		const called = <T>(name: string, v: T): T => {
			calls.push(name)
			return v
		}
		const c = {
			d: { bridge: { factory: ASSET } },
			l1: { readContract: async () => called("entriesPaused", o.paused ?? false) },
			node: {
				getTxReceipt: async () => called("post", { ...POSTED, status: o.status ?? POSTED.status }),
				getBlockData: async () => ({ blockHash: h(70) }),
			},
			postHash: h(1),
		}
		const readKeys = vi.fn(() => called("keys", { CANARY_OWNER_KEY: OWNER_KEY }))
		return { c: c as never, readKeys, calls }
	}

	it("refuses paused entries and a --post not checkpointed before it reads a key, and reads the keys once both pass", async () => {
		const paused = attachable({ paused: true })
		await expect(attachKeyless(paused.c, paused.readKeys)).rejects.toMatchObject({ errorClass: "ENTRIES_PAUSED" })
		expect(paused.calls).toEqual(["entriesPaused"])
		const pending = attachable({ status: "pending" })
		await expect(attachKeyless(pending.c, pending.readKeys)).rejects.toMatchObject({ errorClass: "POST_NOT_CHECKPOINTED" })
		expect(pending.calls).toEqual(["entriesPaused", "post"])
		const open = attachable()
		await expect(attachKeyless(open.c, open.readKeys)).resolves.toEqual({
			post: { block: 7, blockHash: h(70) },
			keys: { CANARY_OWNER_KEY: OWNER_KEY },
		})
		expect(open.calls).toEqual(["entriesPaused", "post", "keys"])
	})
})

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

	it("sends no bridge when the time left before --until could not take it to both burns, and stops the device", async () => {
		const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true)
		onTestFinished(() => quiet.mockRestore())
		const stop = vi.fn(async () => {})
		const counted = { kind: "counted", count: 1n }
		m.watchLists.mockResolvedValue({ overlap: [], shields: counted, payments: counted, birthBound: "within", headroom: 1n })
		const c = context(stop)
		m.account.mockResolvedValue({ address: { toString: () => h(3) } })
		const preflight = vi.fn(async () => {})
		const run = runCanary({ ...c, client: { preflight }, until: Date.now() + 30 * 60_000 } as never)
		await expect(run).rejects.toMatchObject({ errorClass: "DEADLINE" })
		expect([preflight.mock.calls.length, stop.mock.calls.length]).toEqual([0, 1])
	})

	it("checks the time again at the deposit's own send, after the preflight and the proof, and refuses it as DEADLINE", async () => {
		const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true)
		onTestFinished(() => quiet.mockRestore())
		const counted = { kind: "counted", count: 1n }
		m.watchLists.mockResolvedValue({ overlap: [], shields: counted, payments: counted, birthBound: "within", headroom: 1n })
		const c = context(vi.fn(async () => {}))
		m.account.mockResolvedValue({ address: { toString: () => h(3) } })
		m.prepareBridgeSpend.mockResolvedValue({})
		const start = Date.now()
		let elapsed = 0
		const clock = vi.spyOn(Date, "now").mockImplementation(() => start + elapsed)
		onTestFinished(() => clock.mockRestore())
		// The proof takes 2 of the 36 minutes the first gate found.
		const preflight = vi.fn(async () => void (elapsed += 2 * 60_000))
		const deposit = vi.fn(async () => h(5))
		// As bridge-core does, a send that throws comes back UNCERTAIN.
		const submit = async (_: unknown, sender: { writeContract(a: unknown): Promise<Hex> }) =>
			sender.writeContract({ functionName: "bridgeFromPool" }).catch(() => {
				throw new BridgeClientError("UNCERTAIN")
			})
		const run = runCanary({
			...c,
			client: { preflight, submit },
			sender: { writeContract: deposit },
			until: start + 36 * 60_000,
		} as never)
		await expect(run).rejects.toMatchObject({ errorClass: "DEADLINE" })
		expect([preflight.mock.calls.length, deposit.mock.calls.length]).toEqual([1, 0])
	})
})

describe("the run's accounting", () => {
	/** Two burns of 1 and 9 from a holder bridged `bridged`, with `publicLeft` public, whose settles credit the owner `credit`. */
	async function exits(o: { bridged?: bigint; publicLeft?: bigint; credit?: bigint }) {
		let balance = 100n
		m.burnTickets.mockResolvedValue([])
		m.epochThenSettle.mockImplementation(async () => {
			balance += o.credit ?? 10n
		})
		const set = vi.fn()
		const c = {
			burns: [{ amount: 1n }, { amount: 9n }],
			payee: PAYEE,
			target: { cosigner: SIGNER },
			d: { pool: { asset: ASSET } },
			l1: { readContract: async () => balance },
			report: { set },
		}
		const holder = { token: { publicBalance: async () => o.publicLeft ?? 0n } }
		await exitAll(c as never, holder as never, o.bridged ?? 10n)
		return { set, settled: m.epochThenSettle.mock.calls.map((call) => call[2]) }
	}

	it("passes when the burns carry what was bridged, nothing is public and the owner gains the burns' total", async () => {
		m.epochThenSettle.mockClear()
		const { set, settled } = await exits({})
		// Each settled burn's S1 is held to the --signer's key.
		expect([set.mock.calls, settled]).toEqual([[["balanceDelta", 10n]], [SIGNER]])
	})

	it.each([
		["the owner gains less than the burns carried", { credit: 0n }, "BALANCE_DELTA"],
		["the burns carry less than was bridged, before any settle", { bridged: 11n }, "BURNS_INCOMPLETE"],
		["a public balance is left, before any settle", { publicLeft: 1n }, "PUBLIC_LEFT"],
	])("fails when %s", async (_, o, errorClass) => {
		m.epochThenSettle.mockClear()
		await expect(exits(o)).rejects.toMatchObject({ errorClass })
		if (errorClass !== "BALANCE_DELTA") expect(m.epochThenSettle).not.toHaveBeenCalled()
	})
})
