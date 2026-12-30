import { Fr } from "@aztec-labs/aztec.js/fields"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { bridgeKeysTypedData } from "@pp/bridge-spec"
import { secretDerivationTypedData } from "@pp/pool-client"
import { type Address, type Hex, zeroAddress } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { BridgeClientError } from "@pp/bridge-core"
import { SnapshotError } from "@pp/label-paths"
import { redact } from "../redact"
import { CanaryReport, outcomeOf } from "../report"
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
	circuitsDir: vi.fn(() => "/no-circuits"),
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
vi.mock("../manifest", async (actual) => ({ ...(await actual<typeof import("../manifest")>()), toStackManifest: () => ({ chainId: 1 }) }))
vi.mock("@pp/pool-client/testing", () => ({ circuitsDir: m.circuitsDir }))
vi.mock("../token", async (actual) => ({ ...(await actual<typeof import("../token")>()), tokenView: () => ({}) }))
vi.mock("./settle", () => ({ burnTickets: m.burnTickets, epochThenSettle: m.epochThenSettle }))

const { attachKeyless, exitAll, runCanary } = await import("./run")

const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex
const OWNER_KEY = `0x${"11".repeat(32)}` as Hex
const SECRET = `0x${"22".repeat(32)}` as Hex
const PAYEE = privateKeyToAccount(OWNER_KEY).address
const ASSET: Address = `0x${"ab".repeat(20)}`
const PORTAL: Address = `0x${"cd".repeat(20)}`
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
			bridge: { factory: ASSET, token: h(9), portal: PORTAL },
			network: { aztecNode: "n" },
		},
		post: { block: 7, blockHash: h(70) },
		circuits: "/run-circuits",
		ownerKey: OWNER_KEY,
		payee: PAYEE,
		minSequence: 5n,
		report: new CanaryReport(scratchHome(), { command: "canary", target: "t", l1ChainId: 1 }),
	}
}

describe("the canary's checks that need no key", () => {
	const POSTED = { status: "checkpointed", executionResult: "success", blockNumber: 7, blockHash: h(70) }
	const counted = { kind: "counted", count: 1n }
	const WITHIN = { overlap: [], shields: counted, payments: counted, birthBound: "within", headroom: 1n }
	function attachable(o: { paused?: boolean; status?: string; blockHash?: Hex; snapshot?: boolean; until?: number } = {}) {
		const calls: string[] = []
		const called = <T>(name: string, v: T): T => {
			calls.push(name)
			return v
		}
		const c = {
			d: { bridge: { factory: ASSET, token: h(9) } },
			l1: {
				// The factory's pause flag, and only it: any other read is a change the case must see.
				readContract: async (r: { address: string; functionName: string; args?: unknown }) => {
					if (r.address !== ASSET || r.functionName !== "entriesPaused" || r.args !== undefined)
						throw new Error(`unexpected L1 read ${r.functionName} at ${r.address}`)
					return called("entriesPaused", o.paused ?? false)
				},
			},
			node: {
				getTxReceipt: async () => called("post", { ...POSTED, status: o.status ?? POSTED.status }),
				getBlockData: async () => called("block", { blockHash: o.blockHash ?? h(70) }),
			},
			postHash: h(1),
			until: o.until,
			spendIo: {
				tip: async () => called("tip", { number: 7, hash: h(70), timestamp: 0n }),
				record: async () => ({ sequence: 5n, birthSize: 2n }),
				snapshot: async () => called("snapshot", o.snapshot === false ? undefined : {}),
			},
		}
		const readKeys = vi.fn(() => called("keys", { CANARY_OWNER_KEY: OWNER_KEY }))
		m.circuitsDir.mockImplementation(() => called("circuits", "/circuits"))
		return { c: c as never, readKeys, calls }
	}

	it("refuses paused entries, a --post not checkpointed or reorged, and a failing list watch before it reads a key", async () => {
		const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true)
		onTestFinished(() => quiet.mockRestore())
		m.watchLists.mockResolvedValue(WITHIN)
		const cases: [string, Parameters<typeof attachable>[0], string, string[]][] = [
			["paused", { paused: true }, "ENTRIES_PAUSED", ["entriesPaused"]],
			["pending", { status: "pending" }, "POST_NOT_CHECKPOINTED", ["entriesPaused", "post"]],
			["reorged", { blockHash: h(71) }, "POST_REORGED", ["entriesPaused", "post", "block"]],
			["no snapshot", { snapshot: false }, "BOT_SNAPSHOT", ["entriesPaused", "post", "block", "tip", "snapshot"]],
		]
		for (const [name, o, errorClass, calls] of cases) {
			const a = attachable(o)
			await expect(attachKeyless(a.c, a.readKeys), name).rejects.toMatchObject({ errorClass })
			expect(a.calls, name).toEqual(calls)
		}
		const watched: [string, () => void, string][] = [
			[
				"over",
				() => m.watchLists.mockResolvedValue({ ...WITHIN, payments: { kind: "counted", count: 0n }, birthBound: "over" }),
				"BIRTHS_OVER_SOURCES",
			],
			["not the record's", () => m.watchLists.mockRejectedValue(new SnapshotError("SizeMismatch", "birthSize")), "BOT_SNAPSHOT"],
			[
				"indeterminate",
				() =>
					m.watchLists.mockResolvedValue({
						...WITHIN,
						shields: { kind: "indeterminate", reason: "pruned" },
						birthBound: "indeterminate",
					}),
				"BIRTH_HISTORY_MISSING",
			],
		]
		for (const [name, arrange, errorClass] of watched) {
			arrange()
			const a = attachable()
			await expect(attachKeyless(a.c, a.readKeys), name).rejects.toMatchObject({ errorClass })
			expect(a.readKeys, name).not.toHaveBeenCalled()
		}
		m.watchLists.mockResolvedValue(WITHIN)
		const all = ["entriesPaused", "post", "block", "tip", "snapshot", "circuits"]
		// The circuit checkout, a local prerequisite of the owner's session.
		const noCheckout = attachable()
		m.circuitsDir.mockImplementation(() => {
			noCheckout.calls.push("circuits")
			throw new Error("no circuit checkout")
		})
		await expect(attachKeyless(noCheckout.c, noCheckout.readKeys)).rejects.toThrow("no circuit checkout")
		expect(noCheckout.calls).toEqual(all)
		// The bridge's deadline, checked again after the watch, which takes time: the bridge step's own failure, as before.
		const late = attachable({ until: Date.now() + 60_000 })
		const missed = await attachKeyless(late.c, late.readKeys).catch((e: unknown) => e)
		expect(outcomeOf(missed)).toEqual({ exitClass: "FAILED", exitCode: 1, errorClass: "DEADLINE" })
		expect(late.calls).toEqual(all)
	})

	it("reads the keys once every check that needs none has passed, last", async () => {
		const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true)
		onTestFinished(() => quiet.mockRestore())
		m.watchLists.mockResolvedValue(WITHIN)
		const open = attachable()
		await expect(attachKeyless(open.c, open.readKeys)).resolves.toEqual({
			post: { block: 7, blockHash: h(70) },
			circuits: "/circuits",
			keys: { CANARY_OWNER_KEY: OWNER_KEY },
		})
		expect(open.calls).toEqual(["entriesPaused", "post", "block", "tip", "snapshot", "circuits", "keys"])
	})
})

describe("the canary's attach and account steps", () => {
	it("scrubs both of the owner's sign-in signatures, each alone and its r, and the fresh account's secrets, and stops the device when the account fails", async () => {
		const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true)
		onTestFinished(() => quiet.mockRestore())
		const stop = vi.fn(async () => {})
		m.watchLists.mockClear()
		m.circuitsDir.mockClear()
		await expect(runCanary({ ...context(stop), post: { block: 9, blockHash: h(90) } } as never)).rejects.toThrow("no account")
		const signature = await privateKeyToAccount(OWNER_KEY).signTypedData(secretDerivationTypedData(PAYEE))
		const keys = bridgeKeysTypedData({ l1Address: PAYEE, chainId: 1, portal: PORTAL })
		const bridgeSignature = await privateKeyToAccount(OWNER_KEY).signTypedData(keys)
		expect(m.openBridgeSession.mock.calls[0]?.[0]).toMatchObject({ signature, bridgeSignature })
		const { signingKey, secretKey } = await deriveNuloAccountKeys(Fr.fromHexString(SECRET))
		// The watch ran before the key read (`attachKeyless`); the attached line names the post that resolved there.
		expect([m.watchLists.mock.calls.length, m.circuitsDir.mock.calls.length]).toEqual([0, 0])
		expect(m.openBridgeSession.mock.calls[0]?.[0].artifacts.path).toBe("/run-circuits")
		const attached = quiet.mock.calls.map(([line]) => String(line)).find((line) => line.includes('"event":"attached"'))
		expect(JSON.parse(attached ?? "{}")).toMatchObject({ postBlock: 9 })
		expect([stop.mock.calls.length, m.device.mock.calls[0]?.[1]]).toEqual([1, { proverEnabled: true, sandboxKeysOnly: false }])
		const secrets = [
			signature,
			bridgeSignature,
			signature.slice(2, 66),
			bridgeSignature.slice(2, 66),
			SECRET,
			signingKey.toString(),
			secretKey.toString(),
		]
		expect(redact(secrets.join(" "))).toBe(Array(secrets.length).fill("[redacted]").join(" "))
	})

	it("scrubs the pool's sign-in signature and its r as soon as it is made, before the second signature exists", async () => {
		const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true)
		onTestFinished(() => quiet.mockRestore())
		const ownerKey = `0x${"33".repeat(32)}` as Hex
		const payee = privateKeyToAccount(ownerKey).address
		const c = context(vi.fn(async () => {}))
		m.openBridgeSession.mockClear()
		// The bridge-keys payload refuses a zero portal, so the run stops between the two signatures.
		const d = { ...c.d, bridge: { ...c.d.bridge, portal: zeroAddress } }
		await expect(runCanary({ ...c, d, ownerKey, payee, post: { block: 9, blockHash: h(90) } } as never)).rejects.toThrow()
		expect(m.openBridgeSession).not.toHaveBeenCalled()
		const signature = await privateKeyToAccount(ownerKey).signTypedData(secretDerivationTypedData(payee))
		expect(redact(`${signature} ${signature.slice(2, 66)}`)).toBe("[redacted] [redacted]")
	})

	it("sends no bridge when the time left before --until could not take it to both burns, and stops the device", async () => {
		const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true)
		onTestFinished(() => quiet.mockRestore())
		const stop = vi.fn(async () => {})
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
