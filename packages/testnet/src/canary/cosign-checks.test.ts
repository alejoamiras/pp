import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeL2ToL1MessageHash } from "@aztec-labs/stdlib/hash"
import { type Cosign, type ExitTicket, PROCESSOR_PORTAL_ABI, ticketExitId } from "@pp/bridge-core"
import { cosignExitDigestV2, exitContentV1, ragequitContentV1 } from "@pp/bridge-spec"
import {
	type Address,
	decodeFunctionData,
	encodeAbiParameters,
	encodeErrorResult,
	encodeEventTopics,
	encodeFunctionData,
	ExecutionRevertedError,
	getAddress,
	type Hex,
	type PublicClient,
	type Log,
	parseAbi,
	RpcRequestError,
	recoverAddress,
	type TransactionReceipt,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { PORTAL_ABI } from "../tee-targets"
import {
	type CosignSeen,
	checkAfterSettle,
	checkBeforeSettle,
	checkingSender,
	NOTHING_LEFT,
	type SettleCall,
	type SettleTarget,
} from "./cosign-checks"

const a = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`)
const w = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`
const COSIGNER = privateKeyToAccount(`0x${"c1".repeat(32)}`)
const IMPOSTOR = privateKeyToAccount(`0x${"c2".repeat(32)}`)
const [FROM, PAYEE, OTHER_KEY, STRANGER] = [a(0xf0), a(0x77), a(0x0e), a(0x5e)]
const ARCHIVE = `0x${"a1".repeat(32)}` as Hex
const CHECKPOINT = 14n
const EXIT_ID = `0x${"AB".repeat(32)}` as Hex

const t: SettleTarget = {
	portal: a(0x99),
	asset: a(0xab),
	hub: w(0x20),
	rollup: a(0x30),
	teeRegistry: a(0x40),
	rollupVersion: 7n,
	chainId: 11155111,
	cosigner: COSIGNER.address,
}

/** The digest the portal checks a co-signature over: the Outbox message `name`'s exit consumes, at `CHECKPOINT`'s archive. */
function digestOf(name: SettleCall["functionName"], exitId: Hex): Hex {
	const content =
		name === "settleRagequit"
			? ragequitContentV1({ payee: PAYEE, amount: 50n, label: 11n })
			: exitContentV1({ payee: PAYEE, amount: 50n })
	const messageHash = computeL2ToL1MessageHash({
		l2Sender: AztecAddress.fromStringUnsafe(t.hub),
		l1Recipient: EthAddress.fromString(t.portal),
		content: new Fr(content),
		rollupVersion: new Fr(t.rollupVersion),
		chainId: new Fr(t.chainId),
	}).toString() as Hex
	return cosignExitDigestV2({ teeRegistry: t.teeRegistry, archiveRoot: ARCHIVE, messageHash, exitId })
}

/** A settle as the client hands it to its wallet, co-signed by `by` over the real digest. */
async function settleCall(
	name: SettleCall["functionName"] = "settleRagequit",
	o: { by?: typeof COSIGNER; exitId?: Hex; checkpoint?: bigint } = {},
): Promise<SettleCall> {
	const exitId = o.exitId ?? EXIT_ID
	const cosign: Cosign = {
		checkpointNumber: o.checkpoint ?? CHECKPOINT,
		exitId,
		signature: await (o.by ?? COSIGNER).sign({ hash: digestOf(name, exitId) }),
	}
	const rest = [3n, 2n, 0n, [w(0x11)], cosign] as const
	return { functionName: name, args: name === "settleRagequit" ? [PAYEE, 50n, 11n, ...rest] : [PAYEE, 50n, ...rest] }
}

const OUTBOX_ERRORS = parseAbi(["error Outbox__AlreadyNullified(uint256 checkpoint, uint256 leafIndex)"])

/** A portal revert, or the Outbox's `Outbox__AlreadyNullified`, as viem nests an endpoint's JSON-RPC answer. */
function reverted(
	errorName: "UnregisteredSigner" | "CosignRejected" | "ExitAlreadyPaid" | "ExceedsReserve" | "Outbox__AlreadyNullified",
	args?: readonly unknown[],
): Error {
	const abi = errorName === "Outbox__AlreadyNullified" ? OUTBOX_ERRORS : PORTAL_ABI
	const data = encodeErrorResult({ abi, errorName, args } as Parameters<typeof encodeErrorResult>[0])
	const raw = new RpcRequestError({ body: {}, error: { code: 3, message: "execution reverted", data }, url: "http://127.0.0.1" })
	return new ExecutionRevertedError({ cause: raw })
}

type Chain = {
	paid?: boolean
	held?: boolean
	/** The other checkpoint's answer; by default, UnregisteredSigner naming `OTHER_KEY`. */
	other?: Error | null
	/** The key the throwaway's call names; by default, the key its signature recovers to. */
	forgedNames?: Address
	real?: Error
}

/** L1 before a settle: reads by function name, and each `eth_call` answered by which of the three calls it is. */
function before(o: Chain = {}) {
	const throwaways: Address[] = []
	const reads = {
		exitPaid: o.paid ?? false,
		archiveAt: ARCHIVE,
		isTeeRegistered: o.held ?? false,
	}
	const answer = async (data: Hex): Promise<Error | null> => {
		const { functionName, args } = decodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, data })
		const cosign = args?.at(-1) as Cosign
		if (cosign.checkpointNumber !== CHECKPOINT) return o.other === undefined ? reverted("UnregisteredSigner", [OTHER_KEY]) : o.other
		const signer = await recoverAddress({
			hash: digestOf(functionName as SettleCall["functionName"], cosign.exitId),
			signature: cosign.signature,
		})
		if (signer === COSIGNER.address || signer === IMPOSTOR.address) return o.real ?? null
		throwaways.push(signer)
		return reverted("UnregisteredSigner", [o.forgedNames ?? signer])
	}
	const l1 = {
		readContract: vi.fn(async ({ functionName }: { functionName: keyof typeof reads }) => reads[functionName]),
		call: vi.fn(async ({ data }: { data: Hex; account?: Address }) => {
			const e = await answer(data)
			if (e) throw e
			return { data: "0x" as Hex }
		}),
	}
	return { l1: l1 as never, spies: l1, throwaways }
}

describe("the checks before a co-signed settle", () => {
	it.each(["settleRagequit", "settlePublicExit"] as const)("pass for %s when every call answers as the portal must", async (name) => {
		const c = await settleCall(name)
		const chain = before()
		const seen = await checkBeforeSettle(chain.l1, FROM, t, c)
		const data = encodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, functionName: name, args: c.args } as never)
		expect(seen).toEqual({
			exitId: EXIT_ID,
			checkpoint: CHECKPOINT,
			cosigner: COSIGNER.address,
			otherCheckpoint: OTHER_KEY,
			unregistered: chain.throwaways[0],
			data,
		})
		expect([chain.throwaways.length, chain.spies.call.mock.calls.every(([q]) => q.account === FROM)]).toEqual([1, true])
	})

	it.each<[string, Chain, Parameters<typeof settleCall>[1], RegExp]>([
		["an exit already paid", { paid: true }, {}, /is paid before its settle/],
		[
			"a signature by another key than the one asked",
			{},
			{ by: IMPOSTOR },
			new RegExp(`co-signed by ${IMPOSTOR.address}, not the signer asked`),
		],
		["a co-signature at checkpoint 0", {}, { checkpoint: 0n }, /at checkpoint 0, before any exit/],
		["another checkpoint's call that does not revert", { other: null }, {}, /checkpoint 13 gives no revert, not UnregisteredSigner/],
		[
			"another checkpoint's call naming a key the registry holds",
			{ held: true },
			{},
			new RegExp(`names ${OTHER_KEY}, which the registry holds`),
		],
		[
			"a throwaway key's call naming another key",
			{ forgedNames: STRANGER },
			{},
			new RegExp(`co-signature names ${STRANGER}, not that key`),
		],
		["a real settle that would revert", { real: reverted("CosignRejected") }, {}, /would revert CosignRejected/],
	])("fail COSIGN_CHECK on %s", async (_, chain, call, why) => {
		const run = async () => checkBeforeSettle(before(chain).l1, FROM, t, await settleCall("settleRagequit", call))
		await expect(run()).rejects.toMatchObject({ errorClass: "COSIGN_CHECK", message: expect.stringMatching(why) })
	})
})

const TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"])
const TICKET: ExitTicket = { kind: "ragequit", token: w(9), payee: PAYEE, amount: 50n, label: 11n, l2TxHash: w(0x55), messageIndexInTx: 0 }
const BLOCK = w(0xb1)

const settled = (o: { exitId?: Hex; amount?: bigint; payee?: Address } = {}): Log =>
	({
		address: t.portal,
		topics: encodeEventTopics({
			abi: PROCESSOR_PORTAL_ABI,
			eventName: "ExitSettled",
			args: { payee: o.payee ?? PAYEE, label: 11n, exitId: o.exitId ?? ticketExitId(TICKET) },
		}),
		data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [o.amount ?? 50n, 3n, 4n]),
	}) as unknown as Log

const transfer = (o: { to?: Address; value?: bigint } = {}): Log =>
	({
		address: t.asset,
		topics: encodeEventTopics({ abi: TRANSFER, eventName: "Transfer", args: { from: t.portal, to: o.to ?? PAYEE } }),
		data: encodeAbiParameters([{ type: "uint256" }], [o.value ?? 50n]),
	}) as unknown as Log

type Replay = "ExitAlreadyPaid" | "Outbox__AlreadyNullified" | "ExceedsReserve" | "CosignRejected" | "none" | "rpc"

/** L1 after a settle mined in `BLOCK`: `exitPaid` and the portal's reserve there, and the replay's answer there. */
function after(o: { paid?: boolean; replay?: Replay; reserve?: bigint; lagging?: string[] } = {}) {
	const reads: Record<string, unknown> = { exitPaid: o.paid ?? true, grossAccepted: 1000n, totalPaid: 1000n - (o.reserve ?? 0n) }
	/** Reads a backend that has not seen the settle's block yet answers first, once each. */
	const lagging = new Set(o.lagging)
	const replay = o.replay ?? "ExitAlreadyPaid"
	const answers: Record<Exclude<Replay, "none" | "rpc">, readonly unknown[]> = {
		ExitAlreadyPaid: [ticketExitId(TICKET)],
		Outbox__AlreadyNullified: [3n, 4n],
		ExceedsReserve: [o.reserve ?? 0n, 50n],
		CosignRejected: [],
	}
	return {
		readContract: async ({ functionName, blockHash }: { functionName: string; blockHash?: Hex }) => {
			if (blockHash !== BLOCK) throw new Error(`${functionName} must read the settle's block`)
			if (lagging.delete(functionName)) throw new Error(`block not found: ${BLOCK}`)
			return reads[functionName]
		},
		call: async ({ blockHash }: { blockHash?: Hex }) => {
			if (blockHash !== BLOCK) throw new Error("the replay must read the settle's block")
			if (replay === "none") return { data: "0x" as Hex }
			if (replay === "rpc") throw new Error("socket hang up")
			throw reverted(replay, answers[replay])
		},
	} as never
}

describe("the checks after a co-signed settle", () => {
	const seen = { exitId: ticketExitId(TICKET), data: "0x1234" } as unknown as CosignSeen
	const receipt = (logs: Log[]) => ({ logs, blockHash: BLOCK }) as unknown as TransactionReceipt

	const check = (chain: Parameters<typeof after>[0]) =>
		checkAfterSettle(after(chain), FROM, t, TICKET, seen, receipt([settled(), transfer()]))

	it("pass when the receipt pays the ticket exactly, exitPaid holds and the replay is refused as a second payment", async () => {
		await expect(check({ replay: "ExitAlreadyPaid" })).resolves.toEqual({ replay: "ExitAlreadyPaid" })
		await expect(check({ replay: "Outbox__AlreadyNullified" })).resolves.toEqual({ replay: "Outbox__AlreadyNullified" })
	})

	it("read exitPaid and the reserve again while a backend has not seen the settle's block", async () => {
		vi.useFakeTimers()
		onTestFinished(() => void vi.useRealTimers())
		const run = checkAfterSettle(
			after({ replay: "ExceedsReserve", reserve: 49n, lagging: ["exitPaid", "grossAccepted"] }),
			FROM,
			t,
			TICKET,
			seen,
			receipt([settled(), transfer()]),
		)
		await vi.advanceTimersByTimeAsync(10_000)
		await expect(run).resolves.toEqual({ replay: "ExceedsReserve", replayNote: NOTHING_LEFT })
	})

	it("pass on ExceedsReserve only while the reserve at the settle's block is below the exit's amount, saying so", async () => {
		await expect(check({ replay: "ExceedsReserve", reserve: 49n })).resolves.toEqual({
			replay: "ExceedsReserve",
			replayNote: NOTHING_LEFT,
		})
		await expect(check({ replay: "ExceedsReserve", reserve: 50n })).rejects.toMatchObject({
			errorClass: "COSIGN_CHECK",
			message: expect.stringMatching(/reverts ExceedsReserve while the reserve 50 at its block covers 50/),
		})
	})

	it.each<[string, Parameters<typeof after>[0], Log[], RegExp]>([
		["no ExitSettled for the exit", {}, [settled({ exitId: w(0x66) }), transfer()], /no single ExitSettled paying 50/],
		["an ExitSettled of another amount", {}, [settled({ amount: 49n }), transfer()], /no single ExitSettled paying 50/],
		["an ExitSettled to another payee", {}, [settled({ payee: STRANGER }), transfer()], /no single ExitSettled paying 50/],
		["a transfer of another amount", {}, [settled(), transfer({ value: 49n })], /no single transfer of 50 from the portal/],
		["a transfer to another address", {}, [settled(), transfer({ to: STRANGER })], /no single transfer of 50 from the portal/],
		["two transfers", {}, [settled(), transfer(), transfer()], /no single transfer of 50 from the portal/],
		["exitPaid false at the settle's block", { paid: false }, [settled(), transfer()], /is false at the settle's block/],
		["a replay that does not revert", { replay: "none" }, [settled(), transfer()], /does not revert/],
		[
			"a replay refused for another reason",
			{ replay: "CosignRejected" },
			[settled(), transfer()],
			/reverts CosignRejected, which refuses no second payment/,
		],
		["a replay the RPC does not answer", { replay: "rpc" }, [settled(), transfer()], /could not be read: .*socket hang up/],
	])("fail COSIGN_CHECK on %s", async (_, chain, logs, why) => {
		await expect(checkAfterSettle(after(chain), FROM, t, TICKET, seen, receipt(logs))).rejects.toMatchObject({
			errorClass: "COSIGN_CHECK",
			message: expect.stringMatching(why),
		})
	})
})

describe("the checking sender", () => {
	it("checks only settles, records each by lower-case exit id with every hash its sends returned, and never sends one whose checks fail", async () => {
		const sends = [w(0xf), w(0xe)]
		const inner = { writeContract: vi.fn(async (_: unknown) => sends.shift() ?? w(0xd)), account: { address: FROM } }
		const chain = before()
		const seen = new Map<string, CosignSeen>()
		const refused = new Map<string, unknown>()
		const sender = checkingSender(inner, chain.l1, t, seen, refused)
		await sender.writeContract({ functionName: "approve", args: [] } as never)
		expect([chain.spies.readContract.mock.calls.length, chain.spies.call.mock.calls.length, seen.size]).toEqual([0, 0, 0])
		await sender.writeContract((await settleCall("settleRagequit")) as never)
		await sender.writeContract((await settleCall("settleRagequit")) as never)
		expect([[...seen.keys()], seen.get(EXIT_ID.toLowerCase())?.sent]).toEqual([[EXIT_ID.toLowerCase()], [w(0xe), w(0xd)]])
		const paid = checkingSender(inner, before({ paid: true }).l1, t, seen, refused)
		await expect(paid.writeContract((await settleCall("settlePublicExit")) as never)).rejects.toMatchObject({
			errorClass: "COSIGN_CHECK",
		})
		expect(refused.get(EXIT_ID.toLowerCase())).toMatchObject({ errorClass: "COSIGN_CHECK" })
		expect(inner.writeContract.mock.calls.map(([q]) => (q as { functionName: string }).functionName)).toEqual([
			"approve",
			"settleRagequit",
			"settleRagequit",
		])
	})

	it("drops an exit's earlier refusal once a new check of it passes, so a later send error is not masked", async () => {
		const inner = {
			writeContract: vi.fn(async (_: unknown): Promise<Hex> => {
				throw new Error("nonce too low")
			}),
			account: { address: FROM },
		}
		const [paid, open] = [before({ paid: true }).l1, before().l1] as unknown as Pick<PublicClient, "call" | "readContract">[]
		let l1 = paid
		const switching = { call: (a: never) => l1.call(a), readContract: (a: never) => l1.readContract(a) } as never
		const refused = new Map<string, unknown>()
		const sender = checkingSender(inner, switching, t, new Map(), refused)
		await expect(sender.writeContract((await settleCall("settleRagequit")) as never)).rejects.toMatchObject({
			errorClass: "COSIGN_CHECK",
		})
		l1 = open
		await expect(sender.writeContract((await settleCall("settleRagequit")) as never)).rejects.toThrow("nonce too low")
		expect(refused.size).toBe(0)
	})

	it("records no settle whose send threw, so another transaction paying its exit counts as unchecked", async () => {
		const inner = {
			writeContract: vi.fn(async (_: unknown): Promise<Hex> => {
				throw new Error("nonce too low")
			}),
			account: { address: FROM },
		}
		const seen = new Map<string, CosignSeen>()
		const sender = checkingSender(inner, before().l1, t, seen, new Map())
		await expect(sender.writeContract((await settleCall("settleRagequit")) as never)).rejects.toThrow("nonce too low")
		expect(seen.size).toBe(0)
	})
})
