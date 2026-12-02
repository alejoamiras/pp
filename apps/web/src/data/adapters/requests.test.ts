import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { noteCommitment } from "@pp/bridge-spec/note-commitment"
import { BIRTH_INTAKE_SLOT } from "@pp/label-paths"
import { describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { stageManifest } from "../capabilities"
import { BN254_P } from "../parse"
import type { Stage } from "../ports"
import type { AztecAddress } from "../stack-types"
import type { HeldWallet } from "../wallet/connector"
import { parseGrant } from "../wallet/grant"
import type { AztecDeps } from "./aztec"
import { stackRequests } from "./requests"

const pages = vi.hoisted(() => ({ paid: [] as { commitment: unknown }[][] }))
vi.mock("@aztec-labs/aztec.js/events", async (actual) => ({
	...(await actual<object>()),
	// One page per call, `nextCursor` while another follows; the cursor's shape is the node's business.
	getPublicEvents: vi.fn(async (_node: unknown, _meta: unknown, filter: { afterEvent?: number }) => {
		const i = filter.afterEvent ?? 0
		return { events: (pages.paid[i] ?? []).map((event) => ({ event })), ...(i + 1 < pages.paid.length ? { nextCursor: i + 1 } : {}) }
	}),
}))

const at = (n: string) => `0x${n.repeat(32)}` as AztecAddress
const [HUB, TOKEN, FPC, ME, REGISTRY, OTHER] = [at("08"), at("09"), at("0c"), at("1c"), at("0e"), at("2b")]
const T = { hub: HUB, token: TOKEN, sponsoredFpc: FPC }
const HASH = at("ab")
const CODE = { commitment: 0xc0n, key: 0x4e7n }

/** A `RequestOpened` event's commitment and opening for a note that pays `owner`. */
const openedFor = async (owner: AztecAddress, label: bigint, randomness: bigint) => ({
	commitment: await noteCommitment({ owner: BigInt(owner), label, randomness }),
	label,
	randomness,
})

function grantAt(stage: Stage, edit: (caps: Record<string, unknown>[]) => Record<string, unknown>[] = (c) => c) {
	const manifest = stageManifest(stage, T)
	const caps = manifest.capabilities.map((c) => (c.type === "accounts" ? { ...c, accounts: [{ item: ME }] } : c))
	return parseGrant(manifest, { granted: edit(caps as Record<string, unknown>[]) })
}

function rig(o: { grant?: HeldWallet["grant"]; publicBalance?: bigint } = {}) {
	const wallet = {
		getAccounts: vi.fn(async () => [{ alias: "me", item: SdkAddress.fromStringUnsafe(ME) }]),
		getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337n), version: new Fr(5n) })),
		registerContract: vi.fn(async () => {}),
		simulateTx: vi.fn(async (_p: ExecutionPayload, _o: unknown): Promise<unknown> => ({})),
		sendTx: vi.fn(async (_p: ExecutionPayload) => ({ txHash: { toString: () => HASH } })),
		getPrivateEvents: vi.fn(async (_meta: unknown, _filter: unknown): Promise<unknown> => []),
	}
	const held: HeldWallet = { epoch: 3, wallet: wallet as unknown as Wallet, grant: o.grant ?? grantAt("2e") }
	const node = {
		getContract: vi.fn(async (a: { toString(): string }) => ({ address: a })),
		getTxReceipt: vi.fn(async () => ({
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
	const aztec: AztecDeps = { deployment: { hub: HUB, token: TOKEN, chainId: 31337 }, node: node as never, current: () => held }
	const requests = stackRequests({
		aztec,
		sponsoredFpc: FPC,
		publicBalance: async () => o.publicBalance ?? 100n,
		registry: REGISTRY,
	})
	const handoff = vi.fn()
	return { wallet, node, requests, handoff, on: () => ({ epoch: 3, handoff }) }
}
const calledFns = (p: ExecutionPayload) => p.calls.map((c) => c.name)

describe("payment requests through the wallet", () => {
	test("request codes are read only under the events grant, parsed as untrusted, and matched by their own tx hash", async () => {
		const refused = rig({ grant: grantAt("2e", (caps) => caps.filter((c) => c.type !== "data")) })
		await expect(refused.requests.requestCodes(ME)).rejects.toMatchObject({ code: "NOT_GRANTED" })
		expect(refused.wallet.getPrivateEvents).not.toHaveBeenCalled()

		const r = rig()
		const own = await openedFor(ME, 0x7an, 0x2an)
		r.wallet.getPrivateEvents.mockResolvedValue([
			{
				event: { ...own, commitment: new Fr(own.commitment), key: CODE.key },
				metadata: { txHash: { toString: () => HASH.toUpperCase().replace("0X", "0x") } },
			},
			{ event: { ...own, key: 1n }, metadata: { txHash: at("cd") } },
			{ event: { ...own, commitment: 0xc1n, key: "" }, metadata: { txHash: at("cd") } },
			{ event: { ...own, commitment: 0xc2n, key: 2n }, metadata: {} },
			null,
		])
		await expect(r.requests.requestCodes(ME)).resolves.toEqual([{ commitment: own.commitment, key: CODE.key, txHash: HASH }])
		expect(r.wallet.getPrivateEvents.mock.calls[0]?.[1]).toMatchObject({ scopes: [SdkAddress.fromStringUnsafe(ME)] })
	})

	test("a request event that does not open for this account is not listed; this account's own request is", async () => {
		const r = rig()
		const [own, elsewhere] = [await openedFor(ME, 0x11n, 0x22n), await openedFor(OTHER, 0x33n, 0x44n)]
		r.wallet.getPrivateEvents.mockResolvedValue([
			{ event: { ...elsewhere, key: 0x55n }, metadata: { txHash: at("cd") } },
			{ event: { ...own, key: 0x66n }, metadata: { txHash: HASH } },
		])
		await expect(r.requests.requestCodes(ME)).resolves.toStrictEqual([{ commitment: own.commitment, key: 0x66n, txHash: HASH }])
	})

	test("a wallet whose answer aztec.js's schema refuses reads EVENTS_UNREADABLE; any other failure stays its own", async () => {
		const r = rig()
		const zod = z
			.object({ event: z.object({}) })
			.array()
			.safeParse([{ packedEvent: "0x01" }]).error
		r.wallet.getPrivateEvents.mockRejectedValueOnce(zod).mockRejectedValueOnce(new Error("socket closed"))
		await expect(r.requests.requestCodes(ME)).rejects.toMatchObject({ code: "EVENTS_UNREADABLE" })
		await expect(r.requests.requestCodes(ME)).rejects.toThrow("socket closed")
	})

	test("a payment over the balance, of a paid request, or one the dry run cannot meet sends nothing and never hands off", async () => {
		pages.paid = [[{ commitment: 1n }], [{ commitment: CODE.commitment }]]
		const pay = (r: ReturnType<typeof rig>) => r.requests.payRequest(ME, { code: CODE, amount: 5n }, r.on())
		const paid = rig()
		await expect(pay(paid)).rejects.toMatchObject({ code: "REQUEST_PAID" })
		pages.paid = [[{ commitment: 1n }]]
		const poor = rig({ publicBalance: 4n })
		await expect(pay(poor)).rejects.toMatchObject({ code: "OVER_PUBLIC_BALANCE" })
		const unknown = rig()
		unknown.wallet.simulateTx.mockRejectedValue(new Error("Assertion failed: reading an unknown nullifier 'validity'"))
		await expect(pay(unknown)).rejects.toMatchObject({ code: "REQUEST_UNKNOWN" })
		const other = rig()
		other.wallet.simulateTx.mockRejectedValue(new Error("node timeout"))
		await expect(pay(other)).rejects.toThrow("node timeout")
		for (const r of [paid, poor, unknown, other]) expect([r.wallet.sendTx.mock.calls, r.handoff.mock.calls]).toEqual([[], []])
	})

	test("a zero intake, read first or met in the dry run, and an amount pay_request cannot take refuse before the handoff", async () => {
		pages.paid = []
		const pay = (r: ReturnType<typeof rig>, amount = 5n) => r.requests.payRequest(ME, { code: CODE, amount }, r.on())
		const paused = rig()
		paused.node.getPublicStorageAt.mockResolvedValue(Fr.ZERO)
		await expect(pay(paused)).rejects.toMatchObject({ code: "INTAKE_PAUSED" })
		await expect(paused.requests.openRequest(ME, paused.on())).rejects.toMatchObject({ code: "INTAKE_PAUSED" })
		const read = ["latest", SdkAddress.fromStringUnsafe(REGISTRY), new Fr(BIRTH_INTAKE_SLOT)]
		expect(paused.node.getPublicStorageAt.mock.calls).toEqual([read, read])
		// Paused after that read: the token's own refusal in the dry run.
		const racing = rig()
		racing.wallet.simulateTx.mockRejectedValue(new Error("Assertion failed: birth intake unset 'intake'"))
		await expect(pay(racing)).rejects.toMatchObject({ code: "INTAKE_PAUSED" })
		// Paused after the anchor: the public step's "intake changed" is a pause only while the intake reads zero.
		const changed = new Error("Assertion failed: intake changed")
		const late = rig()
		late.wallet.simulateTx.mockRejectedValue(changed)
		late.node.getPublicStorageAt.mockResolvedValueOnce(new Fr(0x1eaen)).mockResolvedValueOnce(Fr.ZERO)
		await expect(pay(late)).rejects.toMatchObject({ code: "INTAKE_PAUSED" })
		const moved = rig()
		moved.wallet.simulateTx.mockRejectedValue(changed)
		moved.node.getPublicStorageAt.mockResolvedValueOnce(new Fr(0x1eaen)).mockResolvedValueOnce(new Fr(0x1ebn))
		await expect(pay(moved)).rejects.toMatchObject({ code: "REQUEST_UNKNOWN" })
		const unread = rig()
		unread.wallet.simulateTx.mockRejectedValue(changed)
		unread.node.getPublicStorageAt.mockResolvedValueOnce(new Fr(0x1eaen)).mockRejectedValueOnce(new Error("node down"))
		await expect(pay(unread)).rejects.toMatchObject({ code: "REQUEST_UNKNOWN" })
		const amounts = rig()
		for (const amount of [0n, -1n, 1n << 128n])
			await expect(pay(amounts, amount)).rejects.toMatchObject({ code: "PAYMENT_AMOUNT_INVALID" })
		for (const code of [
			{ ...CODE, commitment: BN254_P },
			{ ...CODE, key: BN254_P },
		])
			await expect(amounts.requests.payRequest(ME, { code, amount: 0n }, amounts.on())).rejects.toThrow(RangeError)
		for (const r of [paused, racing, late, moved, unread, amounts])
			expect([r.wallet.sendTx.mock.calls, r.handoff.mock.calls]).toEqual([[], []])
	})

	test("a payment the dry run meets is sent as dry-run, sponsored, and the opening goes out the same way", async () => {
		pages.paid = []
		const r = rig()
		await expect(r.requests.payRequest(ME, { code: CODE, amount: 5n }, r.on())).resolves.toEqual({ txHash: HASH, status: "success" })
		const [simulated] = r.wallet.simulateTx.mock.calls[0] ?? []
		const [sent] = r.wallet.sendTx.mock.calls[0] ?? []
		expect(sent).toBe(simulated)
		expect(calledFns(sent as ExecutionPayload)).toEqual(["sponsor_unconditionally", "pay_request"])
		await r.requests.openRequest(ME, r.on())
		expect(calledFns(r.wallet.sendTx.mock.calls[1]?.[0] as ExecutionPayload)).toEqual(["sponsor_unconditionally", "open_request"])
		expect(r.handoff).toHaveBeenCalledTimes(2)
	})

	test("a request reads paid only once a payment of its own commitment is on a page", async () => {
		const { requests } = rig()
		pages.paid = [[{ commitment: 1n }], [{ commitment: "0xc0" }]]
		await expect(requests.requestStatus(CODE.commitment)).resolves.toBe("paid")
		pages.paid = [[{ commitment: 1n }], [{ commitment: 2n }]]
		await expect(requests.requestStatus(CODE.commitment)).resolves.toBe("waiting")
	})
})
