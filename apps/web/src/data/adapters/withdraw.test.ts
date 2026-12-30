import { type FunctionCall, FunctionSelector, FunctionType } from "@aztec-labs/aztec.js/abi"
import { AztecAddress as SdkAddress, EthAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { Capsule, ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { OUTPUT_SEED_SLOT, outputSeedCapsule } from "@pp/bridge-core"
import { tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import { NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import type { Address } from "viem"
import { describe, expect, test, vi } from "vitest"
import { caughtUp } from "../../test-utils/caught-up"
import { hubStorage } from "../../test-utils/hub-tee"
import { withRoot } from "../../test-utils/record"
import { kitNotMember } from "../../test-utils/wallet-errors"
import { stageManifest } from "../capabilities"
import { NothingSent } from "../errors"
import type { AllowListPort, IntentHooks } from "../ports"
import type { AztecAddress, LabelCheck, LabelPath } from "../stack-types"
import type { HeldWallet } from "../wallet/connector"
import { parseGrant } from "../wallet/grant"
import type { AztecDeps } from "./aztec"
import { stackWithdraw } from "./withdraw"

const at = (n: string) => `0x${n.repeat(32)}` as AztecAddress
const [HUB, TOKEN, FPC, ME, OTHER] = [at("08"), at("09"), at("0c"), at("1c"), at("2a")]
const PAYEE = `0x${"ab".repeat(20)}` as Address
const T = { hub: HUB, token: TOKEN, sponsoredFpc: FPC }
const MANIFEST = stageManifest("2e", T)
const GRANT = parseGrant(MANIFEST, {
	granted: MANIFEST.capabilities.map((c) => (c.type === "accounts" ? { ...c, accounts: [{ item: ME }] } : c)),
})
const ACTIVE: LabelCheck = { state: "ACTIVE", path: { index: 1, depth: 1, siblings: [7n, ...Array(18).fill(0n)] } }
const sdk = (a: AztecAddress) => SdkAddress.fromStringUnsafe(a)

type Exit = {
	hub?: AztecAddress
	token?: AztecAddress
	payee?: Address
	amount?: bigint
	label?: bigint
	path?: LabelPath
	fpc?: AztecAddress
	feePayer?: AztecAddress
	extra?: boolean
	/** Fields to change on the sponsor's call, or on the exit's. */
	sponsor?: Partial<FunctionCall>
	exit?: Partial<FunctionCall>
	/** An input no call takes, added to the payload. */
	witness?: boolean
	capsule?: boolean
	hashedArgs?: boolean
	/**
	 * The private exit's output seed, which bridge-core adds for the token: made for the hub, twice, left out, or made
	 * as `outputSeedCapsule` never makes it (another slot, a zero seed, two fields, a scope).
	 */
	seed?: "hub" | "twice" | "none" | "slot" | "zero" | "wide" | "scoped"
}

const changed = (c: FunctionCall, patch: Partial<FunctionCall>): FunctionCall =>
	Object.assign(Object.create(Object.getPrototypeOf(c)), c, patch)

/** The output seeds bridge-core adds to `fn` on `token`'s behalf, or as `w` gets them wrong. */
function exitSeeds(fn: "exit_public" | "exit_private", token: AztecAddress, w: Exit) {
	if (fn === "exit_public" || w.seed === "none") return []
	const seed = () => outputSeedCapsule(sdk(w.seed === "hub" ? HUB : token))
	const made = (slot: Fr, data: Fr[], scope?: SdkAddress) => [new Capsule(sdk(token), slot, data, scope)]
	if (w.seed === "slot") return made(OUTPUT_SEED_SLOT.add(Fr.ONE), [Fr.random()])
	if (w.seed === "zero") return made(OUTPUT_SEED_SLOT, [Fr.ZERO])
	if (w.seed === "wide") return made(OUTPUT_SEED_SLOT, [Fr.random(), Fr.random()])
	if (w.seed === "scoped") return made(OUTPUT_SEED_SLOT, [Fr.random()], sdk(ME))
	return w.seed === "twice" ? [seed(), seed()] : [seed()]
}

/** The hub's exit `fn` as bridge-core builds it, its seed included, with any field a test wants wrong. */
async function hubExit(
	wallet: Wallet,
	fn: "exit_public" | "exit_private",
	a: { payee: Address; amount: bigint; label?: bigint; path?: LabelPath },
	w: Exit,
): Promise<ExecutionPayload> {
	const hub = Contract.at(sdk(w.hub ?? HUB), tokenBridgeHubArtifact, wallet)
	const fee = { paymentMethod: new SponsoredFeePaymentMethod(sdk(w.fpc ?? FPC)) }
	const args: unknown[] = [sdk(w.token ?? TOKEN), EthAddress.fromString(w.payee ?? a.payee), w.amount ?? a.amount]
	const path = w.path ?? a.path
	if (fn === "exit_private" && path)
		args.push(new Fr(w.label ?? a.label ?? 0n), { index: path.index, depth: path.depth, siblings: [...path.siblings] })
	const p = await hub.methods[fn](...args).request({ fee, capsules: exitSeeds(fn, w.token ?? TOKEN, w) })
	const [sponsor, exit] = p.calls as [FunctionCall, FunctionCall]
	const calls = [changed(sponsor, w.sponsor ?? {}), changed(exit, w.exit ?? {}), ...(w.extra ? [exit] : [])]
	const one = (add: boolean | undefined, xs: unknown[]) => [...xs, ...(add ? [{}] : [])] as never[]
	return new ExecutionPayload(
		calls,
		one(w.witness, p.authWitnesses),
		one(w.capsule, p.capsules),
		one(w.hashedArgs, p.extraHashedArgs),
		w.feePayer ? sdk(w.feePayer) : p.feePayer,
	)
}

function rig(check: LabelCheck = ACTIVE, wrong?: Exit) {
	const wallet = {
		getAccounts: vi.fn(async () => [{ alias: "me", item: sdk(ME) }]),
		getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337n), version: new Fr(5n) })),
		registerContract: vi.fn(async () => {}),
		sendTx: vi.fn(async (_p: ExecutionPayload) => ({ txHash: { toString: () => at("dd") } })),
	}
	const live: HeldWallet = { epoch: 3, wallet: wallet as unknown as Wallet, grant: GRANT, kind: "web" }
	const node = {
		getContract: vi.fn(async (a: { toString(): string }) => ({ address: a })),
		getTxReceipt: vi.fn(async (txHash: unknown) => ({
			txHash,
			status: "proposed",
			isPending: () => false,
			isDropped: () => false,
			isMined: () => true,
			hasExecutionSucceeded: () => true,
		})),
		getNodeInfo: vi.fn(async () => ({ l1ChainId: 31337, rollupVersion: 5 })),
		getPublicStorageAt: hubStorage(HUB),
	}
	const aztec: AztecDeps = {
		deployment: { hub: HUB, token: TOKEN, chainId: 31337 },
		node: node as never,
		current: () => live,
		hubTee: NO_HUB_TEE,
	}
	const allowList = {
		current: vi.fn<AllowListPort["current"]>(async () => ({
			record: withRoot({ sequence: 1n, poolRoot: 9n, birthRoot: 0n, l1Block: 1n, rootTime: 1n, poolSize: 1n, birthSize: 0n }),
			nowSec: 2n,
		})),
		check: vi.fn<AllowListPort["check"]>(async () => check),
	}
	const listed = caughtUp(allowList)
	const client = {
		exitPublicPayload: vi.fn((a: { payee: Address; amount: bigint }) => hubExit(live.wallet, "exit_public", a, wrong ?? {})),
		exitPrivatePayload: vi.fn((a: { payee: Address; amount: bigint; label: bigint; path: LabelPath }) =>
			hubExit(live.wallet, "exit_private", a, wrong ?? {}),
		),
	}
	const notes = vi.fn(async (_owner: AztecAddress, _label: bigint) => [5n])
	const publicBalance = vi.fn(async (_owner: AztecAddress) => 5n)
	const port = stackWithdraw({ aztec, allowList: listed, sponsoredFpc: FPC, client, notes, publicBalance })
	return { wallet, allowList, client, notes, publicBalance, port }
}

const on = (handoff = vi.fn()): IntentHooks & { handoff: ReturnType<typeof vi.fn> } => ({ epoch: 3, handoff, live: () => true })
const confirmed = { payee: PAYEE, amount: 5n, label: 77n } as const
const sentPayload = (r: ReturnType<typeof rig>) => r.wallet.sendTx.mock.calls[0]?.[0] as ExecutionPayload
const seedsOf = (p: ExecutionPayload) => p.capsules.map((c) => [c.contractAddress.toString(), c.storageSlot.toString()])
const SEEDED = [[TOKEN, OUTPUT_SEED_SLOT.toString()]]

describe("withdrawals to Ethereum", () => {
	test("a payload that is not exactly what was confirmed never reaches the handoff", async () => {
		const wrongs: [string, Exit][] = [
			["another token", { token: OTHER }],
			["another hub", { hub: OTHER }],
			["another payee", { payee: `0x${"cd".repeat(20)}` }],
			["another amount", { amount: 6n }],
			["another fee payer", { fpc: OTHER }],
			["another fee payer on the payload alone", { feePayer: OTHER }],
			["an extra call", { extra: true }],
			["the sponsor routed as a public call", { sponsor: { type: FunctionType.PUBLIC } }],
			["another function name on the exit's selector", { exit: { name: "exit" } }],
			["the exit's name on another selector", { exit: { selector: FunctionSelector.empty() } }],
			["an exit call with its arguments dropped", { exit: { args: [] } }],
			["a static exit call", { exit: { isStatic: true } }],
			["an exit call that hides its sender", { exit: { hideMsgSender: true } }],
			["a witness no call takes", { witness: true }],
			["a capsule no call takes", { capsule: true }],
			["hashed arguments no call takes", { hashedArgs: true }],
		]
		// Only the private exit carries a label, a path and an output seed.
		const labelled: [string, Exit][] = [
			["another label", { label: 78n }],
			["a path with another sibling", { path: { ...ACTIVE.path, siblings: [8n, ...ACTIVE.path.siblings.slice(1)] } }],
			["the output seed made for the hub", { seed: "hub" }],
			["a second output seed", { seed: "twice" }],
			["no output seed", { seed: "none" }],
			["an output seed at another slot", { seed: "slot" }],
			["a zero output seed", { seed: "zero" }],
			["an output seed of two fields", { seed: "wide" }],
			["a scoped output seed", { seed: "scoped" }],
		]
		// The batch at its widest, every part wrong: an extra input is refused though the batch would drop it, and an extra
		// call before the batch would pass the entrypoint's limit.
		const four = [77n, 78n, 79n, 80n].map((label) => ({ label, amount: 5n }))
		for (const [what, wrong] of [...wrongs, ...labelled])
			for (const send of ["exitPublic", "exitPrivate", "exitPrivateBatch"] as const) {
				if (labelled.some(([, w]) => w === wrong) && send === "exitPublic") continue
				const r = rig(ACTIVE, wrong)
				const hooks = on()
				const sent =
					send === "exitPrivateBatch"
						? r.port.exitPrivateBatch(ME, { payee: PAYEE, sends: four }, hooks)
						: r.port[send](ME, confirmed, hooks)
				await expect(sent, `${send}: ${what}`).rejects.toMatchObject({ code: "SPEND_MISMATCH" })
				expect(hooks.handoff, `${send}: ${what}`).not.toHaveBeenCalled()
				expect(r.wallet.sendTx, `${send}: ${what}`).not.toHaveBeenCalled()
			}
	})

	test("the private exit is the sponsor then exit_private, with the confirmed payee, amount, label and checked path", async () => {
		const r = rig()
		const hooks = on()
		await expect(r.port.exitPrivate(ME, confirmed, hooks)).resolves.toMatchObject({ status: "success" })
		expect(r.client.exitPrivatePayload).toHaveBeenCalledWith({ payee: PAYEE, amount: 5n, label: 77n, path: ACTIVE.path })
		const p = sentPayload(r)
		expect(p.feePayer?.toString()).toBe(FPC)
		expect(p.calls.map((c) => [c.to.toString(), c.name])).toEqual([
			[FPC, "sponsor_unconditionally"],
			[HUB, "exit_private"],
		])
		expect(p.calls[1]?.args.slice(0, 7).map((a) => a.toBigInt())).toEqual([BigInt(TOKEN), BigInt(PAYEE), 5n, 77n, 1n, 1n, 7n])
		expect(seedsOf(p)).toEqual(SEEDED)
		expect(hooks.handoff).toHaveBeenCalledOnce()
	})

	test("a private exit whose proof fails the label check is built again on a path from the moved record and lands; a second failure sent nothing", async () => {
		const NOT_MEMBER = kitNotMember()
		const r = rig()
		const record = (sequence: bigint) => ({
			record: withRoot({ sequence, poolRoot: 8n + sequence, birthRoot: 0n, l1Block: 1n, rootTime: 1n, poolSize: 1n, birthSize: 0n }),
			nowSec: 2n,
		})
		let sequence = 1n
		r.allowList.current.mockImplementation(async () => record(sequence))
		r.allowList.check.mockImplementation(async (v) => ({
			state: "ACTIVE",
			path: { ...ACTIVE.path, siblings: [v.record.sequence, ...ACTIVE.path.siblings.slice(1)] },
		}))
		r.wallet.sendTx.mockImplementationOnce(async () => {
			sequence++
			throw NOT_MEMBER
		})
		const hooks = on()
		await expect(r.port.exitPrivate(ME, confirmed, hooks)).resolves.toMatchObject({ status: "success" })
		expect(r.client.exitPrivatePayload.mock.calls.map(([a]) => a.path.siblings[0])).toEqual([1n, 2n])
		expect([hooks.handoff.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([2, 2])
		r.wallet.sendTx.mockRejectedValue(NOT_MEMBER)
		await expect(r.port.exitPrivate(ME, confirmed, on())).rejects.toBeInstanceOf(NothingSent)
		expect(r.wallet.sendTx).toHaveBeenCalledTimes(4)
	})

	test("the private exit builds nothing for a label the list does not hold; a refused payee, notes that no longer cover it, or a refused handoff send nothing", async () => {
		const absent = rig({ state: "ABSENT" })
		await expect(absent.port.exitPrivate(ME, confirmed, on())).rejects.toMatchObject({ code: "LABEL_ABSENT" })
		expect(absent.client.exitPrivatePayload).not.toHaveBeenCalled()
		const refused = rig()
		refused.client.exitPrivatePayload.mockRejectedValue(Object.assign(new Error("payee"), { code: "SPEND_MISMATCH" }))
		await expect(refused.port.exitPrivate(ME, confirmed, on())).rejects.toMatchObject({ code: "SPEND_MISMATCH" })
		const spent = rig()
		spent.notes.mockResolvedValue([4n])
		const late = on()
		await expect(spent.port.exitPrivate(ME, confirmed, late)).rejects.toMatchObject({ code: "OVER_NOTE_CAP" })
		expect(spent.notes).toHaveBeenCalledWith(ME, confirmed.label)
		// The notes are read after the allow-list check.
		expect(spent.notes.mock.invocationCallOrder[0]).toBeGreaterThan(spent.allowList.check.mock.invocationCallOrder[0] ?? 0)
		expect(late.handoff).not.toHaveBeenCalled()
		const moved = rig()
		const hooks = on(
			vi.fn(() => {
				throw new Error("the page's account changed")
			}),
		)
		await expect(moved.port.exitPrivate(ME, confirmed, hooks)).rejects.toThrow("the page's account changed")
		for (const r of [absent, refused, spent, moved]) expect(r.wallet.sendTx).not.toHaveBeenCalled()
	})

	test("an exit across labels is the sponsor, then two labels to each exit_private_pair and a lone last one to exit_private, to the one payee, each on its path from one record, notes read after the checks", async () => {
		const r = rig()
		r.allowList.check.mockImplementation(async (_v, label) => ({
			state: "ACTIVE",
			path: { ...ACTIVE.path, siblings: [label, ...ACTIVE.path.siblings.slice(1)] },
		}))
		const sends = [
			{ label: 77n, amount: 5n },
			{ label: 78n, amount: 4n },
			{ label: 79n, amount: 3n },
		]
		const hooks = on()
		await expect(r.port.exitPrivateBatch(ME, { payee: PAYEE, sends }, hooks)).resolves.toMatchObject({ status: "success" })
		const p = sentPayload(r)
		expect(p.feePayer?.toString()).toBe(FPC)
		expect(p.calls.map((c) => [c.to.toString(), c.name])).toEqual([
			[FPC, "sponsor_unconditionally"],
			[HUB, "exit_private_pair"],
			[HUB, "exit_private"],
		])
		// (token, payee, then each part as amount, label and its path: index, depth, siblings), a part as wide as the
		// lone call's arguments past its token and payee.
		const [pair, lone] = p.calls.slice(1).map((c) => c.args.map((a) => a.toBigInt())) as [bigint[], bigint[]]
		const part = lone.length - 2
		const [a, b, c] = sends.map((s) => [s.amount, s.label, 1n, 1n, s.label])
		expect([pair.slice(0, 7), pair.slice(2 + part, 7 + part), lone.slice(0, 7), pair.length]).toEqual([
			[BigInt(TOKEN), BigInt(PAYEE), ...(a ?? [])],
			b,
			[BigInt(TOKEN), BigInt(PAYEE), ...(c ?? [])],
			2 + 2 * part,
		])
		expect(r.client.exitPrivatePayload, "each part is refused alone first").toHaveBeenCalledTimes(3)
		expect(seedsOf(p), "one seed for the whole transaction").toEqual(SEEDED)
		const checked = r.allowList.check.mock.calls.map(([v]) => v)
		expect(new Set(checked).size, "every label is checked against one record").toBe(1)
		expect(r.notes.mock.calls.map(([, l]) => l)).toEqual([77n, 78n, 79n])
		expect(r.notes.mock.invocationCallOrder[0]).toBeGreaterThan(r.allowList.check.mock.invocationCallOrder[2] ?? 0)
		expect(hooks.handoff).toHaveBeenCalledOnce()
	})

	test("an exit pair whose total would pass a u128 goes as an exit_private, and the next part pairs with the one after it", async () => {
		const half = 1n << 127n
		const r = rig()
		r.notes.mockImplementation(async () => [half])
		const sends = [
			{ label: 77n, amount: half },
			{ label: 78n, amount: half },
			{ label: 79n, amount: 1n },
		]
		await expect(r.port.exitPrivateBatch(ME, { payee: PAYEE, sends }, on())).resolves.toMatchObject({ status: "success" })
		expect(sentPayload(r).calls.map((c) => c.name)).toEqual(["sponsor_unconditionally", "exit_private", "exit_private_pair"])
	})

	test("an exit across labels sends nothing when one label is absent or one label's notes no longer cover it", async () => {
		const sends = [
			{ label: 77n, amount: 5n },
			{ label: 78n, amount: 5n },
		]
		const absent = rig()
		absent.allowList.check.mockImplementation(async (_v, label) => (label === 78n ? { state: "ABSENT" } : ACTIVE))
		await expect(absent.port.exitPrivateBatch(ME, { payee: PAYEE, sends }, on())).rejects.toMatchObject({ code: "LABEL_ABSENT" })
		expect(absent.client.exitPrivatePayload).not.toHaveBeenCalled()
		const spent = rig()
		spent.notes.mockImplementation(async (_o, label) => (label === 78n ? [4n] : [5n]))
		await expect(spent.port.exitPrivateBatch(ME, { payee: PAYEE, sends }, on())).rejects.toMatchObject({ code: "OVER_NOTE_CAP" })
		for (const r of [absent, spent]) expect(r.wallet.sendTx).not.toHaveBeenCalled()
	})

	test.each([
		["a label twice", [77n, 77n]],
		["a fifth label", [1n, 2n, 3n, 4n, 5n]],
	])("an exit across labels with %s is refused before anything is read", async (_, labels) => {
		const r = rig()
		const sends = labels.map((label) => ({ label, amount: 1n }))
		await expect(r.port.exitPrivateBatch(ME, { payee: PAYEE, sends }, on())).rejects.toBeInstanceOf(RangeError)
		expect([r.allowList.current, r.notes, r.client.exitPrivatePayload].map((f) => f.mock.calls.length)).toEqual([0, 0, 0])
	})

	test("the public row's withdraw is exit_public alone, paid by the SponsoredFPC, and refuses a public balance spent since the form", async () => {
		const r = rig()
		await r.port.exitPublic(ME, { payee: PAYEE, amount: 5n }, on())
		expect(sentPayload(r).calls.map((c) => c.name)).toEqual(["sponsor_unconditionally", "exit_public"])
		expect(sentPayload(r).capsules, "a public exit writes no protected output").toEqual([])
		expect(r.allowList.check).not.toHaveBeenCalled()
		const spent = rig()
		spent.publicBalance.mockResolvedValue(4n)
		const hooks = on()
		await expect(spent.port.exitPublic(ME, { payee: PAYEE, amount: 5n }, hooks)).rejects.toMatchObject({ code: "OVER_PUBLIC_BALANCE" })
		expect(spent.publicBalance).toHaveBeenCalledWith(ME)
		expect(hooks.handoff).not.toHaveBeenCalled()
		expect(spent.wallet.sendTx).not.toHaveBeenCalled()
	})
})
