import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import { getFeeJuiceBalance } from "@aztec-labs/aztec.js/utils"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { stageManifest } from "../capabilities"
import type { Hex } from "viem"
import { BridgeFailure, codeOf, NothingSent, ProviderError } from "../errors"
import { kitNotMember, LEAN_TOKEN_MESSAGES, NOT_MEMBER_MESSAGE, sdkFailure } from "../../test-utils/wallet-errors"
import { parseAztecAddress } from "../parse"
import { REGISTERED } from "../registered-artifacts"
import type { AztecAddress } from "../stack-types"
import type { HeldWallet } from "../wallet/connector"
import type { WalletKind } from "../wallet/types"
import { parseGrant } from "../wallet/grant"
import {
	type AztecDeps,
	aztecDeps,
	entries,
	grantedPayload,
	noteValues,
	readReceipt,
	registerScoped,
	SPONSOR_READ_MS,
	sendThroughWallet,
	sponsoredBatch,
	stackAztec,
} from "./aztec"

const at = (n: string) => `0x${n.repeat(32)}` as AztecAddress
const [HUB, TOKEN, FPC, ME, STRANGER] = [at("08"), at("09"), at("0c"), at("1c"), at("2d")]
const MANIFEST = stageManifest("2a", { hub: HUB, token: TOKEN, sponsoredFpc: FPC })

function grant(contracts = [HUB, TOKEN]) {
	return parseGrant(MANIFEST, {
		granted: MANIFEST.capabilities.map((c) =>
			c.type === "accounts" ? { ...c, accounts: [{ item: ME }] } : c.type === "contracts" ? { ...c, contracts } : c,
		),
	})
}

const receipt = (ok: boolean) => ({
	status: "proposed",
	isPending: () => false,
	isDropped: () => false,
	isMined: () => true,
	hasExecutionSucceeded: () => ok,
	blockNumber: 17,
})

function rig(o: { contracts?: AztecAddress[]; served?: (a: { toString(): string }) => unknown; ok?: boolean; kind?: WalletKind } = {}) {
	const wallet = {
		getAccounts: vi.fn(async () => [{ alias: "me", item: SdkAddress.fromStringUnsafe(ME) }]),
		getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337n), version: new Fr(5n) })),
		registerContract: vi.fn(async () => {}),
		sendTx: vi.fn(async () => ({ txHash: { toString: () => at("dd") } })),
	}
	const held: HeldWallet = { epoch: 3, wallet: wallet as unknown as Wallet, grant: grant(o.contracts), kind: o.kind ?? "extension" }
	let live: HeldWallet | null = held
	const node = {
		getContract: vi.fn(async (a: { toString(): string }) => (o.served ? o.served(a) : { address: a })),
		getTxReceipt: vi.fn(async () => receipt(o.ok ?? true)),
		getNodeInfo: vi.fn(async () => ({ l1ChainId: 31337, rollupVersion: 5 })),
		getPublicStorageAt: vi.fn(async (_b: unknown, _c: unknown, _s: Fr): Promise<Fr> => new Fr(10n ** 18n)),
	}
	const d: AztecDeps = { deployment: { hub: HUB, token: TOKEN, chainId: 31337 }, node: node as never, current: () => live }
	return { d, wallet, node, held, drop: () => (live = null) }
}

const payload = (...calls: [AztecAddress, string][]) =>
	({ calls: calls.map(([to, name]) => ({ to, name })) }) as unknown as ExecutionPayload
const CLAIM = payload([FPC, "sponsor_unconditionally"], [HUB, "claim_from_pool"])

/** The token as `Contract.at` hands it back, each view answering the next of its queued simulation results. */
function viewing(answers: Record<string, unknown[]>) {
	const view = (name: string) => () => ({ simulate: async () => answers[name]?.shift() })
	const names = ["private_balances_by_label", "private_notes_by_label", "balance_of_public"]
	const spy = vi.spyOn(Contract, "at").mockReturnValue({ methods: Object.fromEntries(names.map((n) => [n, view(n)])) } as never)
	onTestFinished(() => spy.mockRestore())
}

describe("the Aztec adapter", () => {
	test("keeps the wallet's hash as unconfirmed when the outcome cannot be read after the send", async () => {
		const r = rig()
		r.node.getTxReceipt.mockRejectedValue(new Error("node down"))
		const sent = sendThroughWallet(r.d, { epoch: 3, from: ME, payload: CLAIM, contracts: ["hub", "token"], handoff: () => {} })
		await expect(sent).resolves.toEqual({ txHash: at("dd"), status: "unconfirmed" })
		expect(r.wallet.sendTx).toHaveBeenCalledTimes(1)
	}, 10_000)

	test("a receipt poll the node never answers ends at the node's deadline, and the send is kept as unconfirmed, never failed", async () => {
		vi.useFakeTimers()
		onTestFinished(() => {
			vi.useRealTimers()
			vi.unstubAllGlobals()
		})
		const hung = (_url: string, init: { signal?: AbortSignal }) =>
			new Promise((_, fail) => init.signal?.addEventListener("abort", () => fail(init.signal?.reason)))
		vi.stubGlobal("fetch", vi.fn(hung))
		const r = rig()
		const { node } = aztecDeps("http://127.0.0.1:9", r.d.deployment, r.d.current)
		const d = { ...r.d, node: { ...r.node, getTxReceipt: node.getTxReceipt.bind(node) } } as unknown as AztecDeps
		let outcome: unknown = "pending"
		void sendThroughWallet(d, { epoch: 3, from: ME, payload: CLAIM, contracts: ["hub", "token"], handoff: () => {} }).then(
			(s) => (outcome = s),
		)
		// The wait's poll, then its fallback read: each ends after four 30 s attempts and 6 s of backoff.
		await vi.advanceTimersByTimeAsync(126_000)
		expect(outcome).toBe("pending")
		await vi.advanceTimersByTimeAsync(127_000)
		expect(outcome).toEqual({ txHash: at("dd"), status: "unconfirmed" })
		expect(r.wallet.sendTx).toHaveBeenCalledTimes(1)
	})

	test("reads a wallet send that throws past the handoff as unconfirmed with no hash, and the wallet's no as a refusal", async () => {
		const r = rig()
		const send = () => sendThroughWallet(r.d, { epoch: 3, from: ME, payload: CLAIM, contracts: ["hub", "token"], handoff: () => {} })
		r.wallet.sendTx.mockRejectedValueOnce(new Error("the wallet's socket closed"))
		await expect(send()).resolves.toEqual({ status: "unconfirmed" })
		r.wallet.sendTx.mockRejectedValueOnce(new ProviderError(4001, "User rejected the request."))
		await expect(send()).rejects.toMatchObject({ code: 4001 })
		const reject = { code: 4001, message: "User rejected", data: { walletErrorCode: "USER_REJECTED", walletTraceId: "1" } }
		r.wallet.sendTx.mockRejectedValueOnce(new Error(JSON.stringify(reject)))
		await expect(send()).rejects.toThrow(/USER_REJECTED/)
		// Wording is no proof past the handoff.
		r.wallet.sendTx.mockRejectedValueOnce(new Error("User rejected the request"))
		await expect(send()).resolves.toEqual({ status: "unconfirmed" })
	})

	test("reads a checked spend's failed label check past the handoff as nothing sent only in a tested wallet's measured shape", async () => {
		const r = rig({ kind: "web" })
		const unmoved = async () => {}
		const send = () =>
			sendThroughWallet(r.d, { epoch: 3, from: ME, payload: CLAIM, contracts: ["hub", "token"], unmoved, handoff: () => {} })
		r.wallet.sendTx.mockRejectedValueOnce(kitNotMember())
		const failed = await send().catch((e: unknown) => e)
		expect(failed instanceof NothingSent && codeOf(failed.failure)).toBe("LIST_MOVED")
		// A send that checks no label cannot fail one: the shape proves nothing there.
		r.wallet.sendTx.mockRejectedValueOnce(kitNotMember())
		const unchecked = sendThroughWallet(r.d, { epoch: 3, from: ME, payload: CLAIM, contracts: ["hub", "token"], handoff: () => {} })
		await expect(unchecked).resolves.toEqual({ status: "unconfirmed" })
		// The shape is measured on the in-page wallet only: an extension wallet's same text holds.
		const extension = rig({ kind: "extension" })
		extension.wallet.sendTx.mockRejectedValueOnce(kitNotMember())
		const fromExtension = sendThroughWallet(extension.d, {
			epoch: 3,
			from: ME,
			payload: CLAIM,
			contracts: ["hub", "token"],
			unmoved,
			handoff: () => {},
		})
		await expect(fromExtension).resolves.toEqual({ status: "unconfirmed" })
		// The words outside the transport's JSON, with the source line but not the PXE's context, with more on
		// the assertion's line, or in the released wallet's envelope, whose shape is not measured, may follow a
		// broadcast.
		const [assertion, ...context] = NOT_MEMBER_MESSAGE.split("\n")
		const envelope = { code: -32000, message: NOT_MEMBER_MESSAGE, data: { walletErrorCode: "SIMULATION_FAILED", walletTraceId: "1" } }
		for (const other of [
			new Error(NOT_MEMBER_MESSAGE),
			kitNotMember(assertion),
			kitNotMember([`${assertion} after the send`, ...context].join("\n")),
			new Error(JSON.stringify(envelope)),
		]) {
			r.wallet.sendTx.mockRejectedValueOnce(other)
			await expect(send(), other.message).resolves.toEqual({ status: "unconfirmed" })
		}
	})

	// Fails if the bare assertion a wallet holding the token without source lines fails with reads as nothing
	// sent: a node can answer a broadcast transaction with the same words, and a retry would then pay twice.
	test("holds the bare failed label check, which names no stage, like any other failure", async () => {
		const r = rig({ kind: "web" })
		r.wallet.sendTx.mockRejectedValueOnce(sdkFailure(LEAN_TOKEN_MESSAGES.notMember))
		const sent = sendThroughWallet(r.d, {
			epoch: 3,
			from: ME,
			payload: CLAIM,
			contracts: ["hub", "token"],
			unmoved: async () => {},
			handoff: () => {},
		})
		await expect(sent).resolves.toEqual({ status: "unconfirmed" })
	})

	test("reads what the payload proves against beside its last reads, and refuses before the handoff when it moved", async () => {
		const r = rig()
		const handoff = vi.fn()
		const unmoved = vi.fn(async () => {
			throw new BridgeFailure("LIST_MOVED")
		})
		const sent = sendThroughWallet(r.d, { epoch: 3, from: ME, payload: CLAIM, contracts: ["hub", "token"], unmoved, handoff })
		await expect(sent).rejects.toMatchObject({ code: "LIST_MOVED" })
		expect([unmoved.mock.calls.length, handoff.mock.calls.length, r.wallet.sendTx.mock.calls.length]).toEqual([1, 0, 0])
	})

	test("reads its own transaction's receipt as included, reverted at its block and final only on the node's word, or pending while not mined; another's is no answer", async () => {
		const r = rig()
		const hash = at("1d") as Hex
		const of = (ok: boolean, h: string = hash) => ({ ...receipt(ok), txHash: { toString: () => h } })
		r.node.getTxReceipt.mockResolvedValueOnce(of(true))
		await expect(readReceipt(r.d.node, hash)).resolves.toEqual({ status: "success" })
		r.node.getTxReceipt.mockResolvedValueOnce(of(false))
		await expect(readReceipt(r.d.node, hash)).resolves.toEqual({ status: "reverted", block: 17, final: false })
		for (const status of ["checkpointed", "proven"]) {
			r.node.getTxReceipt.mockResolvedValueOnce({ ...of(false), status })
			await expect(readReceipt(r.d.node, hash), status).resolves.toEqual({ status: "reverted", block: 17, final: false })
		}
		r.node.getTxReceipt.mockResolvedValueOnce({ ...of(false), status: "finalized" })
		await expect(readReceipt(r.d.node, hash)).resolves.toEqual({ status: "reverted", block: 17, final: true })
		r.node.getTxReceipt.mockResolvedValueOnce({ ...of(true), isMined: () => false, isPending: () => true })
		await expect(readReceipt(r.d.node, hash)).resolves.toEqual({ status: "pending" })
		r.node.getTxReceipt.mockResolvedValueOnce({ ...of(false), blockNumber: undefined } as never)
		await expect(readReceipt(r.d.node, hash)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		r.node.getTxReceipt.mockResolvedValueOnce(of(true, at("1e")))
		await expect(readReceipt(r.d.node, hash)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	test("keeps only the wallet's note values a ragequit can burn: positive u128s", () => {
		expect(noteValues([5n, 0n, 0, -1n, 1n << 128n, "7", 3])).toEqual([5n, 3n])
	})

	test("teaches a fresh wallet the app's granted contracts once each, and nothing it was not granted or the node does not serve", async () => {
		const r = rig()
		await registerScoped(r.d, r.held, ["hub", "token"])
		await registerScoped(r.d, r.held, ["token", "hub"])
		const taught = r.wallet.registerContract.mock.calls as unknown as [{ address: { toString(): string } }, unknown][]
		expect(taught.map(([i, artifact]) => [i.address.toString(), artifact])).toEqual([
			[HUB, tokenBridgeHubArtifact],
			[TOKEN, REGISTERED.extension.token],
		])
		expect(taught[1]?.[1]).not.toBe(labelledTokenArtifact)
		const web = rig({ kind: "web" })
		await registerScoped(web.d, web.held, ["hub", "token"])
		const asBuilt = web.wallet.registerContract.mock.calls.map((c: unknown[]) => c[1])
		expect(asBuilt[0] === tokenBridgeHubArtifact && asBuilt[1] === labelledTokenArtifact).toBe(true)

		const narrow = rig({ contracts: [HUB] })
		await expect(registerScoped(narrow.d, narrow.held, ["token"])).rejects.toMatchObject({ code: "NOT_GRANTED" })
		const forged = rig({ served: () => ({ address: STRANGER }) })
		await expect(registerScoped(forged.d, forged.held, ["hub"])).rejects.toMatchObject({ code: "DEPLOYMENT_MISMATCH" })
		const unserved = rig({ served: () => null })
		await expect(registerScoped(unserved.d, unserved.held, ["hub"])).rejects.toMatchObject({ code: "DEPLOYMENT_MISMATCH" })
		expect(narrow.wallet.registerContract).not.toHaveBeenCalled()
		expect(forged.wallet.registerContract).not.toHaveBeenCalled()

		const flaky = rig()
		flaky.wallet.registerContract.mockRejectedValueOnce(new Error("wallet busy"))
		await expect(registerScoped(flaky.d, flaky.held, ["hub"])).rejects.toThrow("wallet busy")
		await registerScoped(flaky.d, flaky.held, ["hub"])
		expect(flaky.wallet.registerContract).toHaveBeenCalledTimes(2)
	})

	test("refuses before the handoff a send whose connection is gone, whose account or call was not granted, or whose handoff throws", async () => {
		const send = (r: ReturnType<typeof rig>, over: Partial<Parameters<typeof sendThroughWallet>[1]> = {}) =>
			sendThroughWallet(r.d, { epoch: 3, from: ME, payload: CLAIM, contracts: ["hub", "token"], handoff: () => {}, ...over })
		const gone = rig()
		gone.drop()
		// The grant is the connect's snapshot: an account the wallet lists now but did not grant then sends nothing.
		const listsMore = rig()
		listsMore.wallet.getAccounts.mockResolvedValue([ME, STRANGER].map((a) => ({ alias: a, item: SdkAddress.fromStringUnsafe(a) })))
		const cases: [ReturnType<typeof rig>, Partial<Parameters<typeof sendThroughWallet>[1]>, string][] = [
			[rig(), { epoch: 4 }, "CONTEXT_CHANGED"],
			[gone, {}, "CONTEXT_CHANGED"],
			[listsMore, { from: STRANGER }, "RECIPIENT_NOT_IN_WALLET"],
			[rig(), { payload: payload([FPC, "sponsor_unconditionally"], [TOKEN, "transfer_public"]) }, "NOT_GRANTED"],
		]
		for (const [r, over, code] of cases) {
			const handoff = vi.fn()
			await expect(send(r, { handoff, ...over })).rejects.toMatchObject({ code })
			expect(handoff).not.toHaveBeenCalled()
			expect(r.wallet.sendTx).not.toHaveBeenCalled()
		}
		const held = rig()
		await expect(
			send(held, {
				handoff: () => {
					throw new Error("context changed")
				},
			}),
		).rejects.toThrow("context changed")
		expect(held.wallet.sendTx).not.toHaveBeenCalled()
	})

	test("refuses before the handoff a send whose fee payer reads empty; a funded one, a failed read or no fee payer sends", async () => {
		// The slot the fee payer's balance sits at, as aztec.js derives it.
		let slot = ""
		await getFeeJuiceBalance(SdkAddress.fromStringUnsafe(FPC), {
			getPublicStorageAt: async (_b: unknown, _c: unknown, s: Fr) => ((slot = s.toString()), new Fr(1n)),
		} as never)
		const paid = Object.assign(Object.create(CLAIM), {
			calls: CLAIM.calls,
			feePayer: SdkAddress.fromStringUnsafe(FPC),
		}) as ExecutionPayload
		const send = (r: ReturnType<typeof rig>, handoff: () => void, p = paid) =>
			sendThroughWallet(r.d, { epoch: 3, from: ME, payload: p, contracts: ["hub", "token"], handoff })
		const empty = rig()
		empty.node.getPublicStorageAt.mockImplementation(async (_b: unknown, _c: unknown, s: Fr) => new Fr(s.toString() === slot ? 0n : 1n))
		const handoff = vi.fn()
		await expect(send(empty, handoff)).rejects.toMatchObject({ code: "SPONSOR_EMPTY" })
		expect([handoff.mock.calls.length, empty.wallet.sendTx.mock.calls.length]).toEqual([0, 0])
		// A wallet that changed meanwhile outranks the empty sponsor.
		const moved = rig()
		moved.node.getPublicStorageAt.mockResolvedValue(new Fr(0n))
		moved.wallet.getAccounts.mockImplementationOnce(async () => {
			moved.drop()
			return [{ alias: "me", item: SdkAddress.fromStringUnsafe(ME) }]
		})
		await expect(send(moved, () => {})).rejects.toMatchObject({ code: "CONTEXT_CHANGED" })
		const cases: [string, (r: ReturnType<typeof rig>) => void, ExecutionPayload][] = [
			["funded", (r) => r.node.getPublicStorageAt.mockResolvedValue(new Fr(1n)), paid],
			["unread", (r) => r.node.getPublicStorageAt.mockRejectedValue(new Error("socket closed")), paid],
			["no fee payer", (r) => r.node.getPublicStorageAt.mockResolvedValue(new Fr(0n)), CLAIM],
		]
		for (const [name, arrange, p] of cases) {
			const r = rig()
			arrange(r)
			await expect(
				send(r, () => {}, p),
				name,
			).resolves.toMatchObject({ status: "success" })
			expect(r.wallet.sendTx, name).toHaveBeenCalledOnce()
			if (p === CLAIM) expect(r.node.getPublicStorageAt, name).not.toHaveBeenCalled()
		}
		// A read that never answers holds the handoff only until its deadline.
		vi.useFakeTimers()
		onTestFinished(() => void vi.useRealTimers())
		const slow = rig()
		slow.node.getPublicStorageAt.mockReturnValue(new Promise<Fr>(() => {}))
		const unmoved = vi.fn(async () => {})
		const sending = sendThroughWallet(slow.d, {
			epoch: 3,
			from: ME,
			payload: paid,
			contracts: ["hub", "token"],
			unmoved,
			handoff: () => {},
		})
		await vi.advanceTimersByTimeAsync(SPONSOR_READ_MS - 1)
		// The wallet's, the node's and a checked spend's reads, the last before the handoff, wait for it.
		const last = [slow.wallet.getChainInfo, slow.node.getNodeInfo, unmoved, slow.wallet.sendTx]
		expect(last.map((f) => f.mock.calls.length)).toEqual([0, 0, 0, 0])
		await vi.advanceTimersByTimeAsync(1)
		await expect(sending).resolves.toMatchObject({ status: "success" })
	})

	test("reads the wallet's accounts last, so a recipient it drops while the node answers reaches no sendTx", async () => {
		const r = rig()
		let asked = () => {}
		const nodeAsked = new Promise<void>((res) => (asked = res))
		let answer = () => {}
		r.node.getNodeInfo.mockImplementationOnce(
			() =>
				new Promise((res) => {
					answer = () => res({ l1ChainId: 31337, rollupVersion: 5 })
					asked()
				}),
		)
		const sending = sendThroughWallet(r.d, { epoch: 3, from: ME, payload: CLAIM, contracts: ["hub", "token"], handoff: () => {} })
		await nodeAsked
		r.wallet.getAccounts.mockResolvedValue([])
		answer()
		await expect(sending).rejects.toMatchObject({ code: "RECIPIENT_NOT_IN_WALLET" })
		expect(r.wallet.sendTx).not.toHaveBeenCalled()
	})

	test("refuses a send whose node and wallet both moved off the deployment's chain, or whose wallet lists a malformed account", async () => {
		const send = (r: ReturnType<typeof rig>) =>
			sendThroughWallet(r.d, { epoch: 3, from: ME, payload: CLAIM, contracts: ["hub", "token"], handoff: () => {} })
		const moved = rig()
		moved.node.getNodeInfo.mockResolvedValue({ l1ChainId: 1, rollupVersion: 5 })
		moved.wallet.getChainInfo.mockResolvedValue({ chainId: new Fr(1n), version: new Fr(5n) })
		await expect(send(moved)).rejects.toMatchObject({ code: "CONTEXT_CHANGED" })
		const nodeMoved = rig()
		nodeMoved.node.getNodeInfo.mockResolvedValue({ l1ChainId: 1, rollupVersion: 5 })
		await expect(send(nodeMoved)).rejects.toMatchObject({ code: "CONTEXT_CHANGED" })
		for (const chain of [{}, { chainId: {}, version: new Fr(5n) }, { chainId: { toBigInt: () => 31337 }, version: new Fr(5n) }, null]) {
			const garbled = rig()
			garbled.wallet.getChainInfo.mockResolvedValue(chain as never)
			await expect(send(garbled)).rejects.toMatchObject({ code: "CONTEXT_CHANGED" })
			expect(garbled.wallet.sendTx).not.toHaveBeenCalled()
		}
		const hostile = {
			toString() {
				throw new Error("no text")
			},
		}
		for (const listed of [
			[null],
			[undefined],
			[{}],
			[{ alias: "x", item: null }],
			[{ item: Object.create(null) }],
			[{ item: hostile }],
			null,
		]) {
			const odd = rig()
			odd.wallet.getAccounts.mockResolvedValue(listed as never)
			await expect(send(odd)).rejects.toMatchObject({ code: "RECIPIENT_NOT_IN_WALLET" })
			expect(odd.wallet.sendTx).not.toHaveBeenCalled()
		}
		expect(moved.wallet.sendTx).not.toHaveBeenCalled()
	})

	test("a payload with no calls is never granted, and a page that is no bounded vector or whose length is no count reads as empty", () => {
		expect(grantedPayload(rig().held, "transaction", payload())).toBe(false)
		expect(grantedPayload(rig().held, "transaction", CLAIM)).toBe(true)
		expect(entries({ storage: [1, 2, 3], len: -1n })).toEqual([])
		expect(entries({ storage: [1, 2, 3], len: 2n })).toEqual([1, 2])
		for (const page of [
			null,
			7n,
			{ len: 2n },
			{ storage: "abc", len: 2n },
			{ storage: [1, 2, 3], len: "2" },
			{ storage: [1, 2, 3], len: 2.5 },
		]) {
			expect(entries(page)).toEqual([])
		}
	})

	test("reads the token's views only for a granted account of the live connection, after teaching its wallet the token", async () => {
		const r = rig()
		viewing({ balance_of_public: [{ result: 7n }, 7n, { result: "7" }, null] })
		const views = stackAztec(r.d)
		await expect(views.publicBalance(ME)).resolves.toBe(7n)
		expect(r.node.getContract.mock.calls.map(([a]) => a.toString())).toEqual([TOKEN])
		await expect(views.publicBalance(ME)).resolves.toBe(7n)
		await expect(views.publicBalance(ME)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		await expect(views.publicBalance(ME)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		await expect(views.publicBalance(STRANGER)).rejects.toMatchObject({ code: "RECIPIENT_NOT_IN_WALLET" })
		await expect(stackAztec(rig({ contracts: [HUB] }).d).publicBalance(ME)).rejects.toMatchObject({ code: "NOT_GRANTED" })
		r.drop()
		await expect(views.publicBalance(ME)).rejects.toMatchObject({ code: "CONTEXT_CHANGED" })
	})

	test("keeps only the well-formed balance rows and positive note values of a page, bare or under result", async () => {
		const callable = Object.assign(() => {}, { label: 2n, balance: 9n })
		const rows = [{ label: 1n, balance: 5n }, null, { label: "x", balance: 1n }, callable, 3n]
		viewing({
			private_balances_by_label: [{ result: { storage: rows, len: rows.length } }],
			private_notes_by_label: [{ storage: [4n, 1n, 0n], len: 3n }],
		})
		const views = stackAztec(rig().d)
		await expect(views.balancesByLabel(ME)).resolves.toEqual({ rows: [{ label: 1n, balance: 5n }], complete: true })
		await expect(views.notesByLabel(ME, 1n)).resolves.toEqual([4n, 1n])
	})

	test("reads an account's labels up to the view's page bound and says whether any were left unread", async () => {
		const pagesOf = (n: number) => {
			const labels = Array.from({ length: n }, (_, i) => ({ label: BigInt(i + 1), balance: 1n }))
			return Array.from({ length: Math.ceil(n / 16) + 1 }, (_, p) => {
				const rows = labels.slice(p * 16, p * 16 + 16)
				return { storage: rows, len: rows.length }
			})
		}
		viewing({ private_balances_by_label: pagesOf(1100) })
		const cut = await stackAztec(rig().d).balancesByLabel(ME)
		expect([cut.rows.length, cut.rows.at(-1)?.label, cut.complete]).toEqual([1024, 1024n, false])
		viewing({ private_balances_by_label: pagesOf(1024) })
		const fit = await stackAztec(rig().d).balancesByLabel(ME)
		expect([fit.rows.length, fit.complete]).toEqual([1024, true])
	})

	test("answers a sent transaction's hash with its outcome, a revert with the block it landed in, and a drop as dropped", async () => {
		const send = (r: ReturnType<typeof rig>) =>
			sendThroughWallet(r.d, { epoch: 3, from: ME, payload: CLAIM, contracts: ["hub", "token"], handoff: () => {} })
		await expect(send(rig())).resolves.toEqual({ txHash: at("dd"), status: "success" })
		await expect(send(rig({ ok: false }))).resolves.toEqual({ txHash: at("dd"), status: "reverted", block: 17 })
		const dropped = rig()
		const gone = { ...receipt(false), isMined: () => false, isDropped: () => true }
		dropped.node.getTxReceipt.mockRejectedValueOnce(new Error("node down")).mockResolvedValueOnce(gone)
		await expect(send(dropped)).resolves.toEqual({ txHash: at("dd"), status: "dropped" })
	})
})

describe("a sponsored batch", () => {
	const call = (to: AztecAddress, name: string, n: number) => ({ to: SdkAddress.fromStringUnsafe(to), name, args: [new Fr(n)] })
	const part = (i: number, o: { feePayer?: AztecAddress; to?: AztecAddress } = {}) =>
		new ExecutionPayload(
			[call(o.to ?? TOKEN, "transfer_private", i) as never],
			[`witness ${i}` as never],
			[`capsule ${i}` as never],
			[`args ${i}` as never],
			o.feePayer ? SdkAddress.fromStringUnsafe(o.feePayer) : undefined,
		)
	const names = (p: ExecutionPayload) =>
		p.calls.map((c) => `${parseAztecAddress(c.to)}:${c.name}:${c.args.map((a) => a.toBigInt()).join(",")}`)

	test("runs the SponsoredFPC's payment once, first, then every part's calls in order, carrying what each part carries", async () => {
		const merged = await sponsoredBatch(FPC, [part(1), part(2), part(3), part(4)])
		expect(names(merged)).toEqual([`${FPC}:sponsor_unconditionally:`, ...[1, 2, 3, 4].map((i) => `${TOKEN}:transfer_private:${i}`)])
		expect(parseAztecAddress(merged.feePayer)).toBe(FPC)
		expect([merged.authWitnesses, merged.capsules, merged.extraHashedArgs]).toEqual(
			["witness", "capsule", "args"].map((k) => [1, 2, 3, 4].map((i) => `${k} ${i}`)),
		)
		const manifest = stageManifest("2b", { hub: HUB, token: TOKEN, sponsoredFpc: FPC })
		const held = {
			...rig().held,
			grant: parseGrant(manifest, {
				granted: manifest.capabilities.map((c) => (c.type === "accounts" ? { ...c, accounts: [{ item: ME }] } : c)),
			}),
		}
		expect(grantedPayload(held, "transaction", merged), "four transfers and one payment need no scope beyond one transfer's").toBe(true)
	})

	test("refuses, before any wallet call, a batch the entrypoint would refuse inside the wallet's send, or one that pays twice", async () => {
		const three = new ExecutionPayload(
			[1, 2, 3].map((n) => call(TOKEN, "transfer_private", n) as never),
			[],
			[],
			[],
			undefined,
		)
		const none = new ExecutionPayload([], [], [], [], undefined)
		const late = part(1)
		const growing = sponsoredBatch(FPC, [late, part(2), part(3), part(4)])
		;(late.calls as unknown[]).push(call(TOKEN, "transfer_private", 5))
		await expect(growing, "a call added while the payment is built").rejects.toBeInstanceOf(RangeError)
		for (const parts of [
			[],
			[none],
			[part(1), part(2), part(3), part(4), part(5)],
			[three, part(4), part(5)],
			[part(1, { feePayer: FPC })],
			[part(1), part(2, { to: FPC })],
		]) {
			await expect(sponsoredBatch(FPC, parts)).rejects.toBeInstanceOf(RangeError)
		}
	})
})
