import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { OUTPUT_SEED_SLOT } from "@pp/bridge-core"
import { NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import { BIRTH_INTAKE_SLOT } from "@pp/label-paths"
import { describe, expect, test, vi } from "vitest"
import { caughtUp } from "../../test-utils/caught-up"
import { hubStorage } from "../../test-utils/hub-tee"
import { withRoot } from "../../test-utils/record"
import { kitNotMember, NOT_MEMBER_MESSAGE } from "../../test-utils/wallet-errors"
import { stageManifest } from "../capabilities"
import { type AllowListCode, AllowListError, codeOf, NothingSent, ProviderError } from "../errors"
import type { AllowListPort, AllowListView, AztecSendHooks, IntentHooks, Stage } from "../ports"
import type { AztecAddress, LabelCheck } from "../stack-types"
import { beforeHandoffOutcome } from "../tx"
import type { HeldWallet } from "../wallet/connector"
import type { WalletKind } from "../wallet/types"
import { parseGrant } from "../wallet/grant"
import type { AztecDeps } from "./aztec"
import { checkedPaths, stackTokenSends, type TokenSendDeps } from "./token-sends"
import { handled } from "../../test-utils/handled"

const at = (n: string) => `0x${n.repeat(32)}` as AztecAddress
const [HUB, TOKEN, FPC, ME, YOU, REGISTRY] = [at("08"), at("09"), at("0c"), at("1c"), at("2d"), at("0e")]
const T = { hub: HUB, token: TOKEN, sponsoredFpc: FPC }
/** A label holding more than any test spends, in one note. */
const ENOUGH = async () => [1000n]
/** The whole request granted, as an honest wallet answers it. */
function grantAt(stage: Stage) {
	const manifest = stageManifest(stage, T)
	return parseGrant(manifest, {
		granted: manifest.capabilities.map((c) => (c.type === "accounts" ? { ...c, accounts: [{ item: ME }] } : c)),
	})
}
/** The port over a registry whose birth intake is whatever the rig's node reads, and over enough public notes unless `d` says otherwise. */
const sendsOf = (
	d: Omit<TokenSendDeps, "registry" | "publicNotes" | "allowList"> &
		Partial<Pick<TokenSendDeps, "publicNotes">> & { allowList: Pick<AllowListPort, "current" | "check"> },
) => stackTokenSends({ publicNotes: ENOUGH, ...d, allowList: caughtUp(d.allowList), registry: REGISTRY })
/** More public balance than any test shields. */
const PUBLIC = async () => 1000n
const ACTIVE: LabelCheck = { state: "ACTIVE", path: { index: 1, depth: 1, siblings: [7n, ...Array(18).fill(0n)] } }

/** A connected wallet whose answers a test can change while the send waits on the allow list. */
function rig(stage: Stage = "2b", kind: WalletKind = "web") {
	const wallet = {
		getAccounts: vi.fn(async () => [{ alias: "me", item: SdkAddress.fromStringUnsafe(ME) }]),
		getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337n), version: new Fr(5n) })),
		registerContract: vi.fn(async () => {}),
		sendTx: vi.fn(async (_p: ExecutionPayload) => ({ txHash: { toString: () => at("dd") } })),
	}
	let live: HeldWallet | null = { epoch: 3, wallet: wallet as unknown as Wallet, grant: grantAt(stage), kind }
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
		/** The registry's birth intake: set unless a test pauses it. */
		getPublicStorageAt: vi.fn(async (_block: unknown, _contract: unknown, _slot: Fr) => new Fr(0x1eaen)),
	}
	const aztec: AztecDeps = {
		deployment: { hub: HUB, token: TOKEN, chainId: 31337 },
		// The hub's reads answer an unchecked hub, so `node.getPublicStorageAt` sees only the registry's.
		node: { ...node, getPublicStorageAt: hubStorage(HUB, node.getPublicStorageAt) } as never,
		current: () => live,
		hubTee: NO_HUB_TEE,
	}
	let release: (c: LabelCheck) => void = () => {}
	const checked = new Promise<LabelCheck>((r) => {
		release = r
	})
	const allowList: Pick<AllowListPort, "current" | "check"> = {
		current: async () => ({
			record: withRoot({ sequence: 1n, poolRoot: 9n, birthRoot: 0n, l1Block: 1n, rootTime: 1n, poolSize: 1n, birthSize: 0n }),
			nowSec: 2n,
		}),
		check: () => checked,
	}
	const sends = sendsOf({ aztec, allowList, sponsoredFpc: FPC, notes: ENOUGH, publicBalance: PUBLIC })
	return {
		wallet,
		aztec,
		node,
		sends,
		release: (c: LabelCheck = ACTIVE) => release(c),
		reconnect: () => {
			live = live && { ...live, epoch: live.epoch + 1 }
		},
	}
}

const on = (handoff = () => {}): IntentHooks => ({ epoch: 3, handoff, live: () => true })
const transfer = (r: ReturnType<typeof rig>, hooks = on()) => r.sends.transferPrivate(ME, { to: YOU, amount: 5n, label: 77n }, hooks)
const unshield = (r: ReturnType<typeof rig>, hooks = on()) => r.sends.unshield(ME, { amount: 5n, label: 77n }, hooks)
const settle = () => new Promise((r) => setTimeout(r, 0))

describe("the token's checked spends", () => {
	test("a change of account, chain or epoch while the send is held sends nothing through the wallet", async () => {
		const changes: [string, (r: ReturnType<typeof rig>) => void, string][] = [
			["the connection is replaced", (r) => r.reconnect(), "CONTEXT_CHANGED"],
			["the wallet drops the account", (r) => r.wallet.getAccounts.mockResolvedValue([]), "RECIPIENT_NOT_IN_WALLET"],
			[
				"the wallet moves to another rollup",
				(r) => r.wallet.getChainInfo.mockResolvedValue({ chainId: new Fr(31337n), version: new Fr(6n) }),
				"CONTEXT_CHANGED",
			],
		]
		for (const send of [transfer, unshield])
			for (const [what, change, code] of changes) {
				const r = rig()
				const sent = handled(send(r))
				await settle()
				change(r)
				r.release()
				await expect(sent, what).rejects.toMatchObject({ code })
				expect(r.wallet.sendTx, what).not.toHaveBeenCalled()
			}
		const r = rig()
		const handoff = vi.fn(() => {
			throw new Error("the page's account changed")
		})
		const sent = unshield(r, on(handoff))
		r.release()
		await expect(sent).rejects.toThrow("the page's account changed")
		expect(handoff).toHaveBeenCalledOnce()
		expect(r.wallet.sendTx).not.toHaveBeenCalled()
	})

	test("checks the label again against the record that is latest after the first check, and sends nothing if it left", async () => {
		const r = rig()
		const first = {
			record: withRoot({ sequence: 1n, poolRoot: 9n, birthRoot: 0n, l1Block: 1n, rootTime: 1n, poolSize: 1n, birthSize: 0n }),
			nowSec: 2n,
		}
		const later = { ...first, record: withRoot({ ...first.record, sequence: 2n, poolRoot: 10n }) }
		const current = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(later)
		const check = vi.fn().mockResolvedValueOnce(ACTIVE).mockResolvedValueOnce({ state: "ABSENT" })
		const sends = sendsOf({
			aztec: r.aztec,
			allowList: { current, check },
			sponsoredFpc: FPC,
			notes: ENOUGH,
			publicBalance: PUBLIC,
		})
		await expect(sends.unshield(ME, { amount: 5n, label: 77n }, on())).rejects.toMatchObject({ code: "LABEL_ABSENT" })
		expect(check.mock.calls.map(([view]) => view)).toEqual([first, later])
		expect(r.wallet.sendTx).not.toHaveBeenCalled()
	})

	test("takes a path only once the record read after its check has the same roots, and waits for a load while the list moves on", async () => {
		const r = rig()
		const view = (sequence: bigint, poolRoot: bigint) => ({
			record: withRoot({ sequence, poolRoot, birthRoot: 0n, l1Block: 1n, rootTime: sequence, poolSize: 1n, birthSize: 0n }),
			nowSec: 2n,
		})
		const settled = vi.fn().mockResolvedValueOnce(view(1n, 9n)).mockResolvedValue(view(2n, 9n))
		const check = vi.fn().mockResolvedValue(ACTIVE)
		const sends = sendsOf({
			aztec: r.aztec,
			allowList: { current: settled, check },
			sponsoredFpc: FPC,
			notes: ENOUGH,
			publicBalance: PUBLIC,
		})
		await sends.unshield(ME, { amount: 5n, label: 77n }, on())
		// The check's two reads, then the one right before the handoff.
		expect([check.mock.calls.length, settled.mock.calls.length]).toEqual([1, 3])
		/** A record whose root moves on at each of its first `moves` reads, then holds. */
		const movingFor = (moves: number) => {
			let root = 20n
			return vi.fn(async () => view(root, moves-- > 0 ? root++ : root))
		}
		const spend = (current: AllowListPort["current"], waiting = vi.fn()) =>
			sendsOf({ aztec: r.aztec, allowList: { current, check }, sponsoredFpc: FPC, notes: ENOUGH, publicBalance: PUBLIC }).unshield(
				ME,
				{ amount: 5n, label: 77n },
				{ ...on(), waiting },
			)
		check.mockClear()
		const waiting = vi.fn()
		await spend(movingFor(3), waiting)
		expect([check.mock.calls.length, waiting.mock.calls]).toEqual([3, [[true], [false], [true], [false]]])
		// An absence under a list that moves on is no more final than a path: it stands once a load holds those lists.
		check.mockClear().mockResolvedValue({ state: "ABSENT" })
		await expect(spend(movingFor(3))).rejects.toMatchObject({ code: "LABEL_ABSENT" })
		expect(check).toHaveBeenCalledTimes(3)
		expect(r.wallet.sendTx).toHaveBeenCalledTimes(2)
	})

	const posted = withRoot({ sequence: 1n, poolRoot: 9n, birthRoot: 0n, l1Block: 1n, rootTime: 1n, poolSize: 1n, birthSize: 0n })
	const through = (r: ReturnType<typeof rig>, current: AllowListPort["current"], check: AllowListPort["check"]) =>
		sendsOf({ aztec: r.aztec, allowList: { current, check }, sponsoredFpc: FPC, notes: ENOUGH, publicBalance: PUBLIC })

	test.each([
		["absent", async (): Promise<LabelCheck> => ({ state: "ABSENT" })],
		["active", async () => ACTIVE],
	])("a clear that lands during the check refuses the spend as stale, whatever the old list's check %s", async (_, answer) => {
		const r = rig()
		const cleared = withRoot({ sequence: 2n, poolRoot: 0n, birthRoot: 0n, l1Block: 0n, rootTime: 0n, poolSize: 0n, birthSize: 0n })
		const current = vi.fn().mockResolvedValueOnce({ record: posted, nowSec: 2n }).mockResolvedValue({ record: cleared, nowSec: 3n })
		const check = vi.fn(answer)
		const spend = through(r, current, check).unshield(ME, { amount: 5n, label: 77n }, on())
		await expect(spend).rejects.toMatchObject({ code: "LIST_STALE" })
		expect([check.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([1, 0])
	})

	test.each([
		["the first", []],
		["the one after an absence", [{ record: posted, nowSec: 2n }]],
	])("a record read that fails, %s, refuses the spend as an unreadable list before the handoff", async (_, reads) => {
		const r = rig()
		const current = vi.fn()
		for (const read of reads) current.mockResolvedValueOnce(read)
		current.mockRejectedValue(new Error("node_getBlockData: fetch failed"))
		const check = vi.fn().mockResolvedValue({ state: "ABSENT" })
		const handoff = vi.fn()
		const spend = through(r, current, check).unshield(ME, { amount: 5n, label: 77n }, on(handoff))
		await expect(spend).rejects.toMatchObject({ code: "LIST_UNAVAILABLE" })
		expect([handoff.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([0, 0])
	})

	test("a record read that fails with a code of its own keeps that code", async () => {
		const r = rig()
		const current = vi.fn().mockRejectedValue(new AllowListError("LIST_TIMEOUT"))
		const spend = through(r, current, vi.fn()).unshield(ME, { amount: 5n, label: 77n }, on())
		await expect(spend).rejects.toMatchObject({ code: "LIST_TIMEOUT" })
	})

	test("a failure of a check comes through as it was", async () => {
		for (const failure of [new AllowListError("LIST_UNAVAILABLE"), undefined]) {
			const r = rig()
			const current = vi.fn().mockResolvedValue({ record: posted, nowSec: 2n })
			const check = vi.fn().mockRejectedValue(failure)
			const spend = through(r, current, check).unshield(ME, { amount: 5n, label: 77n }, on())
			await expect(spend).rejects.toBe(failure)
			expect(r.wallet.sendTx).not.toHaveBeenCalled()
		}
	})

	test("a label absent from the first record proceeds on the record that moved in during its check and holds it", async () => {
		const r = rig()
		const next = withRoot({ ...posted, sequence: 2n, poolRoot: 10n, rootTime: 2n })
		const current = vi.fn().mockResolvedValueOnce({ record: posted, nowSec: 2n }).mockResolvedValue({ record: next, nowSec: 3n })
		const check = vi.fn().mockResolvedValueOnce({ state: "ABSENT" }).mockResolvedValueOnce(ACTIVE)
		await through(r, current, check).unshield(ME, { amount: 5n, label: 77n }, on())
		expect(check.mock.calls.map(([v]) => v.record.sequence)).toEqual([1n, 2n])
		expect(r.wallet.sendTx).toHaveBeenCalledTimes(1)
	})

	test("keeps a path while the record read after its check proves against its root, at any length or age, and checks again otherwise", async () => {
		const r = rig()
		const at = (sequence: bigint, poolRoot: bigint, poolSize = 1n, priorRoot = 0n): AllowListView => ({
			record: withRoot({ sequence, poolRoot, birthRoot: 0n, l1Block: 1n, rootTime: sequence, poolSize, birthSize: 0n, priorRoot }),
			nowSec: 2n,
		})
		const A = at(1n, 9n)
		const B = at(2n, 10n, 2n, A.record.root)
		/** The sequences checked when the record read after the first check is `after`. */
		const checkedAfter = async (after: AllowListView) => {
			const check = vi.fn().mockResolvedValue(ACTIVE)
			const current = vi.fn().mockResolvedValueOnce(A).mockResolvedValue(after)
			const sends = sendsOf({
				aztec: r.aztec,
				allowList: { current, check },
				sponsoredFpc: FPC,
				notes: ENOUGH,
				publicBalance: PUBLIC,
			})
			await sends.unshield(ME, { amount: 5n, label: 77n }, on())
			return check.mock.calls.map(([v]) => v.record.sequence)
		}
		expect(await checkedAfter({ ...at(1n, 9n, 2n), nowSec: 1n << 40n })).toEqual([1n])
		// An addition keeps the checked root as the prior.
		expect(await checkedAfter(B)).toEqual([1n])
		// A removal retires it, and a second post drops it.
		expect(await checkedAfter(at(2n, 10n, 2n))).toEqual([1n, 2n])
		expect(await checkedAfter(at(3n, 11n, 3n, B.record.root))).toEqual([1n, 3n])
		expect(r.wallet.sendTx).toHaveBeenCalledTimes(4)
	})

	test("refuses as stale, checking nothing, a record that carries no list", async () => {
		const r = rig()
		const cleared = withRoot({ sequence: 9n, poolRoot: 0n, birthRoot: 0n, l1Block: 0n, rootTime: 0n, poolSize: 0n, birthSize: 0n })
		const check = vi.fn().mockResolvedValue(ACTIVE)
		const sends = sendsOf({
			aztec: r.aztec,
			allowList: { current: async () => ({ record: cleared, nowSec: 2n }), check },
			sponsoredFpc: FPC,
			notes: ENOUGH,
			publicBalance: PUBLIC,
		})
		await expect(sends.unshield(ME, { amount: 5n, label: 77n }, on())).rejects.toMatchObject({ code: "LIST_STALE" })
		expect([check.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([0, 0])
	})

	test("reads the label's notes after the list check and refuses before the handoff what one transaction cannot spend", async () => {
		const r = rig()
		const order: string[] = []
		const handoff = vi.fn()
		const sends = sendsOf({
			aztec: r.aztec,
			allowList: {
				current: async () => ({
					record: withRoot({ sequence: 1n, poolRoot: 9n, birthRoot: 0n, l1Block: 1n, rootTime: 1n, poolSize: 1n, birthSize: 0n }),
					nowSec: 2n,
				}),
				check: async () => {
					order.push("check")
					return ACTIVE
				},
			},
			sponsoredFpc: FPC,
			notes: async () => {
				order.push("notes")
				return [5n, 5n]
			},
			publicBalance: PUBLIC,
		})
		await expect(sends.unshield(ME, { amount: 11n, label: 77n }, on(handoff))).rejects.toMatchObject({
			code: "OVER_NOTE_CAP",
		})
		expect(order).toEqual(["check", "notes"])
		expect(handoff).not.toHaveBeenCalled()
		expect(r.wallet.sendTx).not.toHaveBeenCalled()
	})

	test("sends the label's checked path, paid by the SponsoredFPC, and refuses a label the list does not hold", async () => {
		const r = rig()
		const sent = unshield(r)
		r.release()
		await expect(sent).resolves.toMatchObject({ status: "success" })
		const payload = r.wallet.sendTx.mock.calls[0]?.[0] as ExecutionPayload
		expect(payload.calls.map((c) => [c.to.toString(), c.name])).toEqual([
			[FPC, "sponsor_unconditionally"],
			[TOKEN, "unshield"],
		])
		const args = payload.calls[1]?.args.map((a) => a.toBigInt())
		expect(args?.slice(0, 5)).toEqual([5n, 77n, 1n, 1n, 7n])
		for (const [check, code] of [
			[{ state: "ABSENT" }, "LABEL_ABSENT"],
			[{ state: "STALE_ROOT" }, "LIST_STALE"],
		] as const) {
			const q = rig()
			const refused = transfer(q)
			q.release(check)
			await expect(refused).rejects.toMatchObject({ code })
			expect(q.wallet.sendTx).not.toHaveBeenCalled()
		}
	})
})

describe("the shield", () => {
	test("sends shield(to, amount) paid by the SponsoredFPC with no label path, handing off right before the wallet sends", async () => {
		const unchecked = () => ({ current: vi.fn(), check: vi.fn() })
		const shield = (
			r: ReturnType<typeof rig>,
			allowList: ReturnType<typeof unchecked>,
			hooks: AztecSendHooks,
			publicBalance = PUBLIC,
		) =>
			sendsOf({ aztec: r.aztec, allowList, sponsoredFpc: FPC, notes: ENOUGH, publicBalance }).shield(
				ME,
				{ to: YOU, amount: 5n },
				hooks,
			)

		const r = rig("2c")
		const list = unchecked()
		const order: string[] = []
		r.wallet.sendTx.mockImplementation(async () => {
			order.push("send")
			return { txHash: { toString: () => at("dd") } }
		})
		await expect(
			shield(
				r,
				list,
				on(() => void order.push("handoff")),
			),
		).resolves.toMatchObject({ status: "success" })
		expect(order).toEqual(["handoff", "send"])
		const payload = r.wallet.sendTx.mock.calls[0]?.[0] as ExecutionPayload
		expect(payload.calls.map((c) => [c.to.toString(), c.name])).toEqual([
			[FPC, "sponsor_unconditionally"],
			[TOKEN, "shield"],
		])
		expect(payload.calls[1]?.args.map((a) => a.toBigInt())).toEqual([BigInt(YOU), 5n])
		expect(payload.feePayer?.toString()).toBe(FPC)
		expect(payload.capsules, "a shield writes no protected output").toEqual([])
		expect([list.current, list.check].map((f) => f.mock.calls.length)).toEqual([0, 0])

		const refused = rig("2c")
		const handoff = () => {
			throw new Error("the page's account changed")
		}
		await expect(shield(refused, unchecked(), on(handoff))).rejects.toThrow("the page's account changed")
		expect(refused.wallet.sendTx).not.toHaveBeenCalled()
		const ungranted = rig("2b")
		await expect(shield(ungranted, unchecked(), on())).rejects.toMatchObject({ code: "NOT_GRANTED" })
		expect(ungranted.wallet.sendTx).not.toHaveBeenCalled()

		// The balance is read again at the send, so one spent since the dialog opened is refused before the handoff.
		const spent = rig("2c")
		const neverHanded = vi.fn()
		const balance = vi.fn(async () => 4n)
		await expect(shield(spent, unchecked(), on(neverHanded), balance)).rejects.toMatchObject({ code: "OVER_PUBLIC_BALANCE" })
		expect(balance).toHaveBeenCalledWith(ME)
		expect(neverHanded).not.toHaveBeenCalled()
		expect(spent.wallet.sendTx).not.toHaveBeenCalled()

		// A zero birth intake fails the wallet's simulation past the handoff, so the page reads it first.
		const paused = rig("2c")
		paused.node.getPublicStorageAt.mockResolvedValue(Fr.ZERO)
		await expect(shield(paused, unchecked(), on(neverHanded))).rejects.toMatchObject({ code: "INTAKE_PAUSED" })
		expect(paused.node.getPublicStorageAt.mock.calls).toEqual([
			["latest", SdkAddress.fromStringUnsafe(REGISTRY), new Fr(BIRTH_INTAKE_SLOT)],
		])
		expect([neverHanded.mock.calls, paused.wallet.sendTx.mock.calls]).toEqual([[], []])
		await expect(shield(rig("2c"), unchecked(), on(), async () => 5n)).resolves.toMatchObject({ status: "success" })
	})
})

describe("the unshield of public notes", () => {
	test("sends unshield_public_notes(amount, label) paid by the SponsoredFPC, reading the label's public notes and no allow list before the handoff", async () => {
		const r = rig("2c")
		const list = { current: vi.fn(), check: vi.fn() }
		const order: string[] = []
		const publicNotes = vi.fn(async () => {
			order.push("public notes")
			return [5n, 2n]
		})
		const sends = sendsOf({ aztec: r.aztec, allowList: list, sponsoredFpc: FPC, notes: vi.fn(), publicBalance: PUBLIC, publicNotes })
		const unshieldNotes = (amount: bigint, handoff = () => void order.push("handoff")) =>
			sends.unshieldPublicNotes(ME, { amount, label: 77n }, on(handoff))
		r.wallet.sendTx.mockImplementation(async () => {
			order.push("send")
			return { txHash: { toString: () => at("dd") } }
		})
		await expect(unshieldNotes(6n)).resolves.toMatchObject({ status: "success" })
		expect(order).toEqual(["public notes", "handoff", "send"])
		expect(publicNotes).toHaveBeenCalledWith(ME, 77n)
		const payload = r.wallet.sendTx.mock.calls[0]?.[0] as ExecutionPayload
		expect(payload.calls.map((c) => [c.to.toString(), c.name])).toEqual([
			[FPC, "sponsor_unconditionally"],
			[TOKEN, "unshield_public_notes"],
		])
		expect(payload.calls[1]?.args.map((a) => a.toBigInt())).toEqual([6n, 77n])
		expect(payload.feePayer?.toString()).toBe(FPC)
		expect(payload.capsules, "it writes no protected output").toEqual([])
		expect([list.current, list.check].map((f) => f.mock.calls.length)).toEqual([0, 0])

		// The token refuses these only in the wallet's simulation, past the handoff, so the page refuses them first.
		const neverHanded = vi.fn()
		await expect(unshieldNotes(8n, neverHanded)).rejects.toMatchObject({ code: "OVER_NOTE_CAP" })
		await expect(unshieldNotes(0n, neverHanded)).rejects.toMatchObject({ code: "AMOUNT_INVALID" })
		expect([neverHanded.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([0, 1])
		const ungranted = rig("2b")
		await expect(
			sendsOf({
				aztec: ungranted.aztec,
				allowList: list,
				sponsoredFpc: FPC,
				notes: ENOUGH,
				publicBalance: PUBLIC,
			}).unshieldPublicNotes(ME, { amount: 1n, label: 77n }, on()),
		).rejects.toMatchObject({ code: "NOT_GRANTED" })
		expect(ungranted.wallet.sendTx).not.toHaveBeenCalled()
	})
})

describe("a read or build that fails before the handoff", () => {
	const failed = () => Promise.reject(new Error("the wallet's socket closed"))
	// A path too short for the circuit's depth fails the call's argument encoding.
	const SHORT: LabelCheck = { state: "ACTIVE", path: { index: 1, depth: 1, siblings: [7n] } }
	test.each([
		["the label's notes", { notes: failed }, ACTIVE, "unshield", /the wallet's socket closed/],
		["the public balance", { publicBalance: failed }, ACTIVE, "shield", /the wallet's socket closed/],
		["the payload build", {}, SHORT, "unshield", /Expected array of length 19 for 'path.siblings'/],
	] as const)("%s: never asks the wallet to send, and reads as nothing sent", async (_, reads, checked, op, cause) => {
		const r = rig()
		const record = withRoot({ sequence: 1n, poolRoot: 9n, birthRoot: 0n, l1Block: 1n, rootTime: 1n, poolSize: 1n, birthSize: 0n })
		const sends = sendsOf({
			aztec: r.aztec,
			allowList: { current: async () => ({ record, nowSec: 2n }), check: async () => checked },
			sponsoredFpc: FPC,
			notes: ENOUGH,
			publicBalance: PUBLIC,
			...reads,
		})
		const handoff = vi.fn()
		const a = { amount: 5n, label: 77n }
		const sent = op === "shield" ? sends.shield(ME, { to: ME, amount: 5n }, on(handoff)) : sends.unshield(ME, a, on(handoff))
		const err = await sent.then(
			() => null,
			(e: unknown) => e,
		)
		expect(String(err)).toMatch(cause)
		expect(codeOf(err)).toBeNull()
		expect(beforeHandoffOutcome(err)).toEqual({ ok: false, code: "NOT_SENT" })
		expect([handoff.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([0, 0])
	})
})

describe("a batch of label sends", () => {
	const view = (sequence: bigint): AllowListView => ({
		record: withRoot({ sequence, poolRoot: 8n + sequence, birthRoot: 0n, l1Block: 1n, rootTime: 1n, poolSize: 1n, birthSize: 0n }),
		nowSec: 2n,
	})
	/** An ACTIVE path naming the label (its index) and the record it was checked against (its first sibling). */
	const pathIn = (v: AllowListView, label: bigint): LabelCheck => ({
		state: "ACTIVE",
		path: { index: Number(label), depth: 1, siblings: [v.record.sequence, ...Array(18).fill(0n)] },
	})
	const LABELS = [5n, 6n]

	test("builds every path from one record, checking them all again when the record moves during a later label's check", async () => {
		let sequence = 1n
		const current = vi.fn(async () => view(sequence))
		const check = vi.fn(async (v: AllowListView, label: bigint) => {
			if (label === 6n) sequence = 2n
			return pathIn(v, label)
		})
		const paths = await checkedPaths(caughtUp({ current, check }), LABELS)
		expect(check.mock.calls.map(([v, label]) => [v.record.sequence, label])).toEqual([
			[1n, 5n],
			[1n, 6n],
			[2n, 5n],
			[2n, 6n],
		])
		expect(paths.map((p) => [p.index, p.siblings[0]])).toEqual([
			[5, 2n],
			[6, 2n],
		])
	})

	test("a load that replaces the lists between a batch's labels starts the round over, so every path comes from one list", async () => {
		const [first, second] = [view(1n), view(1n)]
		let loaded = first
		const check = vi.fn(async (v: AllowListView, label: bigint) => {
			if (label === 6n) loaded = second
			return pathIn(v, label)
		})
		const allowList = {
			current: async () => view(1n),
			check,
			loaded: async () => ({ view: loaded, loads: 0 }),
			nextLoad: async () => null,
		}
		await checkedPaths(allowList, LABELS)
		expect(check.mock.calls.map(([v, label]) => [v === first ? "first" : "second", label])).toEqual([
			["first", 5n],
			["first", 6n],
			["second", 5n],
			["second", 6n],
		])
	})

	test("a load's failure stops a send only while the lists it waited past are loaded: after others, it waits again", async () => {
		const now = view(2n)
		let loaded: AllowListView | null = null
		let replaced = false
		const check = vi.fn(async (v: AllowListView, label: bigint) => {
			// Lists of an older record, which the record now does not keep as its prior, replace these mid-batch.
			if (label === 6n && !replaced) [loaded, replaced] = [view(1n), true]
			return pathIn(v, label)
		})
		// The first wait ends with a load that failed and then one that took the record's lists; the second, a load that did.
		const ends: (AllowListCode | null)[] = ["LIST_TIMEOUT", null]
		const allowList = {
			current: async () => now,
			check,
			loaded: async () => ({ view: loaded, loads: 0 }),
			nextLoad: async () => {
				loaded = now
				return ends.shift() ?? null
			},
		}
		const paths = await checkedPaths(allowList, LABELS)
		expect([paths.length, check.mock.calls.length, ends]).toEqual([2, 4, []])
	})

	test("a refusal of either label refuses them all, and ends the round at the first", async () => {
		for (const [which, checks] of [
			[6n, 2],
			[5n, 1],
		] as const) {
			const check = vi.fn(
				async (v: AllowListView, label: bigint): Promise<LabelCheck> => (label === which ? { state: "ABSENT" } : pathIn(v, label)),
			)
			await expect(checkedPaths(caughtUp({ current: async () => view(1n), check }), LABELS)).rejects.toMatchObject({
				code: "LABEL_ABSENT",
			})
			expect(check).toHaveBeenCalledTimes(checks)
		}
	})

	const batchRig = (notes: TokenSendDeps["notes"] = ENOUGH, order: string[] = []) => {
		const r = rig()
		const sends = sendsOf({
			aztec: r.aztec,
			allowList: {
				current: async () => view(1n),
				check: async (v, label) => {
					order.push(`check ${label}`)
					return pathIn(v, label)
				},
			},
			sponsoredFpc: FPC,
			notes: async (owner, label) => {
				order.push(`notes ${label}`)
				return notes(owner, label)
			},
			publicBalance: async () => {
				order.push("public")
				return PUBLIC()
			},
		})
		return { ...r, sends }
	}

	test("sends one transfer_private_labels call paid by the SponsoredFPC, each part in its slot on its own path, with every check and read before the handoff", async () => {
		const order: string[] = []
		const parts = [3n, 4n, 5n].map((amount, i) => ({ label: BigInt(5 + i), amount }))
		// A row carrying a recipient of its own, and a caller that changes a row once the send has started.
		const rows = [{ ...parts[0], to: at("3e") }, parts[1], parts[2]] as typeof parts
		const r = batchRig(async (_, label) => {
			if (label === 5n) (rows[1] as (typeof parts)[number]).amount = 999n
			return [1000n]
		}, order)
		const sent = r.sends.transferBatch(
			ME,
			{ to: YOU, sends: rows },
			on(() => order.push("handoff")),
		)
		await expect(sent).resolves.toMatchObject({ status: "success" })
		expect(order).toEqual(["check 5", "check 6", "check 7", "notes 5", "notes 6", "notes 7", "handoff"])
		const payload = r.wallet.sendTx.mock.calls[0]?.[0] as ExecutionPayload
		expect(payload.calls.map((c) => [c.to.toString(), c.name])).toEqual([
			[FPC, "sponsor_unconditionally"],
			[TOKEN, "transfer_private_labels"],
		])
		// (to, amounts[8], labels[8], paths[8]), a path as index, depth and 19 siblings: unused slots are all zero.
		const args = (payload.calls[1]?.args ?? []).map((a) => a.toBigInt())
		const PATH = 21
		const paths = Array.from({ length: 8 }, (_, i) => args.slice(17 + PATH * i, 17 + PATH * (i + 1)))
		expect([args[0], args.slice(1, 9), args.slice(9, 17), args.length]).toEqual([
			BigInt(YOU),
			[3n, 4n, 5n, 0n, 0n, 0n, 0n, 0n],
			[5n, 6n, 7n, 0n, 0n, 0n, 0n, 0n],
			17 + 8 * PATH,
		])
		// pathIn names the label by its index and the record by its first sibling.
		expect(paths.map((p) => [p[0], p[1], p[2]])).toEqual([[5n, 1n, 1n], [6n, 1n, 1n], [7n, 1n, 1n], ...Array(5).fill([0n, 0n, 0n])])
		expect(paths.slice(3).every((p) => p.every((f) => f === 0n))).toBe(true)
		expect(r.wallet.sendTx).toHaveBeenCalledTimes(1)
	})

	const part = (label: bigint, amount = 1n) => ({ label, amount })

	test("sends two parts in one transfer_private_pair while their labels hold at most 12 notes, each counted to 8, and through transfer_private_labels past that", async () => {
		const tens = (n: number) => Array.from({ length: n }, () => 10n)
		const sentAs = async (held: Record<string, bigint[]>) => {
			const r = batchRig(async (_, label) => held[String(label)] ?? [])
			await expect(r.sends.transferBatch(ME, { to: YOU, sends: [part(5n, 3n), part(6n, 4n)] }, on())).resolves.toMatchObject({
				status: "success",
			})
			const payload = r.wallet.sendTx.mock.calls[0]?.[0] as ExecutionPayload
			return { name: payload.calls[1]?.name, args: (payload.calls[1]?.args ?? []).map((a) => a.toBigInt()) }
		}
		// Each part takes one note, but a label's other notes are what a spend elsewhere can push it onto.
		const pair = await sentAs({ 5: tens(6), 6: tens(6) })
		// (to, parts[2]), a part as amount, label and its path: index, depth and 19 siblings.
		expect([pair.name, pair.args[0], pair.args.slice(1, 6), pair.args.slice(24, 29), pair.args.length]).toEqual([
			"transfer_private_pair",
			BigInt(YOU),
			[3n, 5n, 5n, 1n, 1n],
			[4n, 6n, 6n, 1n, 1n],
			47,
		])
		expect((await sentAs({ 5: tens(20), 6: tens(4) })).name).toBe("transfer_private_pair")
		expect((await sentAs({ 5: tens(7), 6: tens(6) })).name).toBe("transfer_private_labels")
	})

	test.each([
		["no label", []],
		["a label twice", [part(5n), part(5n)]],
		["a zero amount", [part(5n), part(6n, 0n)]],
		["a ninth label", [5n, 6n, 7n, 8n, 9n, 10n, 11n, 12n, 13n].map((l) => part(l))],
	])("refuses %s before it checks or reads anything", async (_, parts) => {
		const order: string[] = []
		const r = batchRig(ENOUGH, order)
		const handoff = vi.fn()
		await expect(r.sends.transferBatch(ME, { to: YOU, sends: parts }, on(handoff))).rejects.toBeInstanceOf(RangeError)
		expect([order, handoff.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([[], 0, 0])
	})

	test("refuses, before it checks or reads anything, a recipient the token would refuse only in the wallet", async () => {
		const order: string[] = []
		const r = batchRig(ENOUGH, order)
		const handoff = vi.fn()
		const offCurve = `0x${"0".repeat(63)}3` as AztecAddress
		await expect(r.sends.transferBatch(ME, { to: offCurve, sends: [part(5n)] }, on(handoff))).rejects.toMatchObject({
			code: "RECIPIENT_INVALID",
		})
		await expect(r.sends.transferPrivate(ME, { to: offCurve, ...part(5n) }, on(handoff))).rejects.toMatchObject({
			code: "RECIPIENT_INVALID",
		})
		await expect(r.sends.shield(ME, { to: offCurve, amount: 5n }, on(handoff))).rejects.toMatchObject({ code: "RECIPIENT_INVALID" })
		expect([order, handoff.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([[], 0, 0])
	})

	test("refuses before the handoff a part whose notes, read after the checks, take one more note past the nullifier rule, and an unpayable part first", async () => {
		const eight = Array.from({ length: 8 }, () => 10n)
		const seven = [...[5n, 6n, 7n, 8n, 9n, 10n].map((l) => part(l, 65n)), part(11n, 28n)]
		const handoff = vi.fn()
		// Six parts of 7 notes and one of 3, each with change, count 62; with a 10 of the last label spent elsewhere
		// it takes 4, 63.
		const spent = batchRig(async (_, label) => (label === 11n ? [10n, 10n, 5n, 5n, 5n] : eight))
		await expect(spent.sends.transferBatch(ME, { to: YOU, sends: seven }, on(handoff))).rejects.toMatchObject({ code: "OVER_TX_LIMIT" })
		// Seven parts of 8 notes count 73 on their own; an eighth its notes cannot pay is refused first.
		const short = batchRig(async (_, label) => (label === 12n ? [79n] : eight))
		const eightParts = [...[5n, 6n, 7n, 8n, 9n, 10n, 11n].map((l) => part(l, 75n)), part(12n, 80n)]
		await expect(short.sends.transferBatch(ME, { to: YOU, sends: eightParts }, on(handoff))).rejects.toMatchObject({
			code: "OVER_NOTE_CAP",
		})
		expect([handoff.mock.calls.length, spent.wallet.sendTx.mock.calls.length, short.wallet.sendTx.mock.calls.length]).toEqual([0, 0, 0])
		const whole = batchRig(async () => eight)
		await expect(whole.sends.transferBatch(ME, { to: YOU, sends: seven }, on())).resolves.toMatchObject({ status: "success" })
	})

	test("refuses before the handoff a label whose notes, read after the checks, cannot pay its part", async () => {
		const r = batchRig(async (_, label) => (label === 6n ? [2n] : [1000n]))
		const handoff = vi.fn()
		await expect(r.sends.transferBatch(ME, { to: YOU, sends: [part(5n), part(6n, 3n)] }, on(handoff))).rejects.toMatchObject({
			code: "OVER_NOTE_CAP",
		})
		expect([handoff.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([0, 0])
		await expect(r.sends.unshieldBatch(ME, { sends: [part(5n), part(6n, 3n)] }, on(handoff))).rejects.toMatchObject({
			code: "OVER_NOTE_CAP",
		})
		expect([handoff.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([0, 0])
	})

	test("an unshield across labels is the sponsor, then two labels to each unshield_pair and a lone last one to unshield, each on its own path, every check and read before the handoff", async () => {
		const order: string[] = []
		const r = batchRig(ENOUGH, order)
		const parts = [part(5n, 3n), part(6n, 4n), part(7n, 5n)]
		await expect(
			r.sends.unshieldBatch(
				ME,
				{ sends: parts },
				on(() => order.push("handoff")),
			),
		).resolves.toMatchObject({
			status: "success",
		})
		expect(order).toEqual(["check 5", "check 6", "check 7", "notes 5", "notes 6", "notes 7", "handoff"])
		const payload = r.wallet.sendTx.mock.calls[0]?.[0] as ExecutionPayload
		expect(payload.feePayer?.toString()).toBe(FPC)
		expect(payload.calls.map((c) => [c.to.toString(), c.name])).toEqual([
			[FPC, "sponsor_unconditionally"],
			[TOKEN, "unshield_pair"],
			[TOKEN, "unshield"],
		])
		// A part as (amount, label, path), the path as index (pathIn: the label), depth and the record's sequence first;
		// the pair's two parts each as wide as the lone call's arguments.
		const [pair, lone] = payload.calls.slice(1).map((c) => c.args.map((a) => a.toBigInt())) as [bigint[], bigint[]]
		expect([pair.slice(0, 5), pair.slice(lone.length, lone.length + 5), lone.slice(0, 5), pair.length]).toEqual([
			...parts.map((p) => [p.amount, p.label, p.label, 1n, 1n]),
			2 * lone.length,
		])
	})

	test("each spend's transaction carries one output seed for the token, fresh per transaction, however many calls it batches", async () => {
		const r = batchRig()
		await r.sends.transferPrivate(ME, { to: YOU, amount: 1n, label: 5n }, on())
		await r.sends.unshield(ME, { amount: 1n, label: 5n }, on())
		await r.sends.transferBatch(ME, { to: YOU, sends: [part(5n), part(6n)] }, on())
		await r.sends.transferBatch(ME, { to: YOU, sends: [part(5n), part(6n), part(7n)] }, on())
		await r.sends.unshieldBatch(ME, { sends: [part(5n), part(6n), part(7n)] }, on())
		const payloads = r.wallet.sendTx.mock.calls.map(([p]) => p)
		expect(payloads.map((p) => p.calls.slice(1).map((c) => c.name))).toEqual([
			["transfer_private"],
			["unshield"],
			["transfer_private_pair"],
			["transfer_private_labels"],
			["unshield_pair", "unshield"],
		])
		const seeds = payloads.map((p) => p.capsules.map((c) => [c.contractAddress.toString(), c.storageSlot.toString(), c.data.length]))
		expect(seeds).toEqual(payloads.map(() => [[TOKEN, OUTPUT_SEED_SLOT.toString(), 1]]))
		expect(new Set(payloads.map((p) => p.capsules[0]?.data[0]?.toString())).size).toBe(payloads.length)
	})

	test("an unshield pair whose total would pass a u128 goes as two single calls", async () => {
		const half = 1n << 127n
		const r = batchRig(async () => [half])
		await expect(r.sends.unshieldBatch(ME, { sends: [part(5n, half), part(6n, half)] }, on())).resolves.toMatchObject({
			status: "success",
		})
		const payload = r.wallet.sendTx.mock.calls[0]?.[0] as ExecutionPayload
		expect(payload.calls.map((c) => c.name)).toEqual(["sponsor_unconditionally", "unshield", "unshield"])
	})

	test.each([
		["a label twice", [part(5n), part(5n)]],
		["a fifth label", [5n, 6n, 7n, 8n, 9n].map((l) => part(l))],
	])("refuses an unshield across labels with %s before it checks or reads anything", async (_, parts) => {
		const order: string[] = []
		const r = batchRig(ENOUGH, order)
		const handoff = vi.fn()
		await expect(r.sends.unshieldBatch(ME, { sends: parts }, on(handoff))).rejects.toBeInstanceOf(RangeError)
		expect([order, handoff.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([[], 0, 0])
	})
})

describe("a checked spend the allow list moves under", () => {
	const view = (sequence: bigint): AllowListView => ({
		record: withRoot({ sequence, poolRoot: 8n + sequence, birthRoot: 0n, l1Block: 1n, rootTime: 1n, poolSize: 1n, birthSize: 0n }),
		nowSec: 2n,
	})
	/** A record that moves to the next on `move`; each path names the record it was checked against in its first sibling. */
	function moving(notes: TokenSendDeps["notes"] = ENOUGH, kind: WalletKind = "web") {
		const r = rig("2b", kind)
		let sequence = 1n
		const check = vi.fn(
			async (v: AllowListView, label: bigint): Promise<LabelCheck> => ({
				state: "ACTIVE",
				path: { index: Number(label), depth: 1, siblings: [v.record.sequence, ...Array(18).fill(0n)] },
			}),
		)
		const current = vi.fn(async () => view(sequence))
		const sends = sendsOf({ aztec: r.aztec, allowList: { current, check }, sponsoredFpc: FPC, notes, publicBalance: PUBLIC })
		const move = () => {
			sequence++
		}
		return { wallet: r.wallet, sends, check, current, move, reconnect: r.reconnect }
	}
	type Sends = ReturnType<typeof moving>["sends"]
	const SENDS = [3n, 4n, 5n].map((amount, i) => ({ label: BigInt(5 + i), amount }))
	/** Each flow, and where its sent call carries the first sibling of its (first) path. */
	const FLOWS: [string, (s: Sends, hooks: IntentHooks) => Promise<unknown>, number][] = [
		["a private send", (s, hooks) => s.transferPrivate(ME, { to: YOU, amount: 5n, label: 77n }, hooks), 5],
		["a two-label send", (s, hooks) => s.transferBatch(ME, { to: YOU, sends: SENDS.slice(0, 2) }, hooks), 5],
		["a three-label send", (s, hooks) => s.transferBatch(ME, { to: YOU, sends: SENDS }, hooks), 19],
		["an unshield", (s, hooks) => s.unshield(ME, { amount: 5n, label: 77n }, hooks), 4],
	]
	const siblings = (m: ReturnType<typeof moving>, at: number) =>
		m.wallet.sendTx.mock.calls.map(([p]) => (p as ExecutionPayload).calls[1]?.args[at]?.toBigInt())
	/** The first proof meets the next record, as a wallet that syncs past the page's read does, and fails its label check. */
	const failsOnce = (m: ReturnType<typeof moving>) =>
		m.wallet.sendTx.mockImplementationOnce(async () => {
			m.move()
			throw kitNotMember()
		})
	const unshieldOn = (m: ReturnType<typeof moving>, hooks = on()) => m.sends.unshield(ME, { amount: 5n, label: 77n }, hooks)

	test.each(FLOWS)(
		"%s whose proof fails the label check goes out once more, on a path from the moved record, and lands",
		async (_, send, at) => {
			const m = moving()
			failsOnce(m)
			const hooks = { epoch: 3, handoff: vi.fn(), sent: vi.fn(), live: () => true }
			await expect(send(m.sends, hooks)).resolves.toMatchObject({ status: "success" })
			expect(siblings(m, at)).toEqual([1n, 2n])
			expect([hooks.handoff.mock.calls.length, hooks.sent.mock.calls.length]).toEqual([2, 1])
		},
	)

	test("a second failed check, or a second try refused before its handoff, sent nothing; any other failure is no proof", async () => {
		const twice = moving()
		twice.wallet.sendTx.mockImplementation(async () => {
			twice.move()
			throw kitNotMember()
		})
		const again = await unshieldOn(twice).catch((e: unknown) => e)
		expect([again instanceof NothingSent && codeOf(again.failure), twice.wallet.sendTx.mock.calls.length]).toEqual(["LIST_MOVED", 2])

		const absent = moving()
		failsOnce(absent)
		absent.check.mockResolvedValueOnce(ACTIVE).mockResolvedValue({ state: "ABSENT" })
		const refused = await unshieldOn(absent).catch((e: unknown) => e)
		expect([refused instanceof NothingSent && codeOf(refused.failure), absent.wallet.sendTx.mock.calls.length]).toEqual([
			"LABEL_ABSENT",
			1,
		])

		// A connection replaced between the tries stops the second before its handoff.
		const replaced = moving()
		replaced.wallet.sendTx.mockImplementationOnce(async () => {
			replaced.move()
			replaced.reconnect()
			throw kitNotMember()
		})
		const stopped = await unshieldOn(replaced).catch((e: unknown) => e)
		expect([stopped instanceof NothingSent && codeOf(stopped.failure), replaced.wallet.sendTx.mock.calls.length]).toEqual([
			"CONTEXT_CHANGED",
			1,
		])

		// Past the second handoff, the wallet's no is a no, and a failure in no proven shape may follow a broadcast.
		const declined = moving()
		failsOnce(declined).mockRejectedValueOnce(new ProviderError(4001, "User rejected the request."))
		await expect(unshieldOn(declined)).rejects.toMatchObject({ code: 4001 })
		const lost = moving()
		failsOnce(lost).mockRejectedValueOnce(new Error("the wallet's socket closed"))
		await expect(unshieldOn(lost)).resolves.toEqual({ status: "unconfirmed" })
		expect(lost.wallet.sendTx).toHaveBeenCalledTimes(2)

		// The shape is measured on the in-page wallet: from an extension wallet the same text proves nothing.
		const extension = moving(ENOUGH, "extension")
		failsOnce(extension)
		await expect(unshieldOn(extension)).resolves.toEqual({ status: "unconfirmed" })
		expect(extension.wallet.sendTx).toHaveBeenCalledTimes(1)

		// The check's words bare, as no tested wallet throws them, prove nothing: no second try.
		const bare = moving()
		bare.wallet.sendTx.mockRejectedValueOnce(new Error(NOT_MEMBER_MESSAGE))
		await expect(unshieldOn(bare)).resolves.toEqual({ status: "unconfirmed" })
		expect(bare.wallet.sendTx).toHaveBeenCalledTimes(1)
	})

	test("a record that moves before the handoff twice, or then refuses the label, sends nothing under its own code; a re-read that fails, or of any age, leaves it to the wallet", async () => {
		const always = moving(async () => {
			always.move()
			return [1000n]
		})
		const twice = await unshieldOn(always).catch((e: unknown) => e)
		expect([twice instanceof NothingSent, codeOf(twice), always.wallet.sendTx.mock.calls.length]).toEqual([false, "LIST_MOVED", 0])

		let first = true
		const absent = moving(async () => {
			if (first) absent.move()
			first = false
			return [1000n]
		})
		absent.check.mockResolvedValueOnce(ACTIVE).mockResolvedValue({ state: "ABSENT" })
		const refused = await unshieldOn(absent).catch((e: unknown) => e)
		expect([refused instanceof NothingSent, codeOf(refused), absent.wallet.sendTx.mock.calls.length]).toEqual([
			false,
			"LABEL_ABSENT",
			0,
		])

		// The check reads the record twice; the third read is the one before the handoff.
		const unread = moving()
		unread.current.mockResolvedValueOnce(view(1n)).mockResolvedValueOnce(view(1n)).mockRejectedValueOnce(new Error("node down"))
		await expect(unshieldOn(unread)).resolves.toMatchObject({ status: "success" })
		const aged = moving()
		aged.current
			.mockResolvedValueOnce(view(1n))
			.mockResolvedValueOnce(view(1n))
			.mockResolvedValueOnce({ ...view(1n), nowSec: 1n << 40n })
		await expect(unshieldOn(aged)).resolves.toMatchObject({ status: "success" })
	})

	test("a post before the handoff that only adds keeps the checked path; a second post is refused before the wallet is asked", async () => {
		const added = moving()
		const B = { ...view(2n), record: withRoot({ ...view(2n).record, priorRoot: view(1n).record.root }) }
		added.current.mockResolvedValueOnce(view(1n)).mockResolvedValueOnce(view(1n)).mockResolvedValueOnce(B)
		await expect(unshieldOn(added)).resolves.toMatchObject({ status: "success" })
		expect([added.check.mock.calls.length, siblings(added, 4)]).toEqual([1, [1n]])

		const twice = moving()
		twice.move()
		twice.move()
		const C = { ...view(3n), record: withRoot({ ...view(3n).record, priorRoot: B.record.root }) }
		twice.current.mockResolvedValueOnce(view(1n)).mockResolvedValueOnce(view(1n)).mockResolvedValueOnce(C)
		const handoff = vi.fn()
		await expect(unshieldOn(twice, on(handoff))).resolves.toMatchObject({ status: "success" })
		expect([siblings(twice, 4), handoff.mock.calls.length]).toEqual([[3n], 1])
	})

	test("a removal between the check and the handoff is refused before the wallet is asked, and the one send carries the moved record's path", async () => {
		let reads = 0
		const m = moving(async () => {
			if (reads++ === 0) m.move()
			return [1000n]
		})
		const handoff = vi.fn()
		await expect(unshieldOn(m, on(handoff))).resolves.toMatchObject({ status: "success" })
		expect(siblings(m, 4)).toEqual([2n])
		expect(handoff).toHaveBeenCalledOnce()
	})
})
