import {
	decodeFunctionData,
	encodeAbiParameters,
	encodeErrorResult,
	encodeEventTopics,
	ExecutionRevertedError,
	type Hex,
	parseAbi,
	RpcRequestError,
	type TransactionReceipt,
} from "viem"
import { describe, expect, it } from "vitest"
import { assertRejectionThenSettle, assertSettled, type Exit, parseExit } from "./cosign-settle"
import { PORTAL_ABI, type TeeTargets } from "./tee-targets"

const PORTAL = "0x00000000000000000000000000000000000000a1"
const SIGNER = "0x00000000000000000000000000000000000000b2"
const exit: Exit = {
	portal: PORTAL,
	payee: "0x00000000000000000000000000000000000000c3",
	amount: "1000000",
	epoch: "7",
	numCheckpointsInEpoch: "2",
	leafIndex: "0",
	path: [`0x${"11".repeat(32)}`],
	cosign: { checkpointNumber: "14", exitId: `0x${"22".repeat(32)}`, signature: `0x${"33".repeat(65)}` },
	rejectionCheckpoint: "13",
}
const t = { portal: PORTAL, registry: "0x00000000000000000000000000000000000000d4" } as unknown as TeeTargets
/** An endpoint's JSON-RPC error as viem raises it: `code` 3 is a revert, which viem classifies; others it leaves raw. */
const rpcError = (data: Hex, code = 3) => {
	const raw = new RpcRequestError({ body: {}, error: { code, message: "execution reverted", data }, url: "http://127.0.0.1" })
	return code === 3 ? new ExecutionRevertedError({ cause: raw }) : raw
}

describe("cosign-settle's exit file", () => {
	it("takes the documented shape", () => {
		expect(parseExit(JSON.parse(JSON.stringify(exit)))).toEqual(exit)
	})

	it.each([
		["an unknown field", { ...exit, extra: "1" }, /file/],
		["a rejection checkpoint that is the co-signed one", { ...exit, rejectionCheckpoint: "14" }, /must differ/],
		["a 64-byte signature", { ...exit, cosign: { ...exit.cosign, signature: `0x${"33".repeat(64)}` } }, /cosign\.signature/],
		["a hex amount", { ...exit, amount: "0x10" }, /amount/],
	])("refuses %s", (_, json, why) => {
		expect(() => parseExit(json)).toThrow(expect.objectContaining({ guard: "exit", message: expect.stringMatching(why) }))
	})
})

type Answers = { rejection?: Hex | null; settle?: Hex | null; registered?: boolean }

/** `eth_call` answers by the call's checkpoint: `null` succeeds, revert data throws as viem nests it. */
function l1(o: Answers) {
	const revert = (errorName: "UnregisteredSigner" | "CosignRejected", args?: readonly [Hex]) =>
		encodeErrorResult({ abi: PORTAL_ABI, errorName, args } as Parameters<typeof encodeErrorResult>[0])
	const answers = {
		rejection: o.rejection === undefined ? revert("UnregisteredSigner", [SIGNER]) : o.rejection,
		settle: o.settle === undefined ? null : o.settle,
	}
	return {
		call: async ({ data }: { data: Hex }) => {
			const { args } = decodeFunctionData({ abi: PORTAL_ABI, data })
			const cosign = args?.[6] as { checkpointNumber: bigint }
			const answer = cosign.checkpointNumber === 13n ? answers.rejection : answers.settle
			if (answer) throw rpcError(answer)
			return { data: "0x" }
		},
		readContract: async () => o.registered ?? false,
		revert,
	}
}

describe("cosign-settle's checks before the key", () => {
	it("holds when the other checkpoint names an unregistered signer and the real settle goes through", async () => {
		expect(await assertRejectionThenSettle(l1({}) as never, t, PORTAL, exit)).toEqual({ rejectedSigner: SIGNER })
	})

	const other = l1({}).revert
	it.each([
		["another portal's exit", {}, { ...exit, portal: SIGNER }, /names portal/],
		["a rejection that is not UnregisteredSigner", { rejection: other("CosignRejected") }, exit, /not UnregisteredSigner/],
		["a rejection that does not revert", { rejection: null }, exit, /no revert/],
		["a rejected signer the registry holds", { registered: true }, exit, /which the registry holds/],
		["a real settle that would revert", { settle: other("CosignRejected") }, exit, /would revert CosignRejected/],
	] as const)("refuses %s", async (_, o, e, why) => {
		await expect(assertRejectionThenSettle(l1(o) as never, t, PORTAL, e)).rejects.toMatchObject({
			guard: "exit",
			message: expect.stringMatching(why),
		})
	})
})

describe("cosign-settle's checks on a failed request", () => {
	it("takes a request that fails without reverting for no answer, never for a rejection", async () => {
		const down = {
			call: async () => {
				throw Object.assign(new Error("HTTP request failed: 502"), { name: "HttpRequestError" })
			},
			readContract: async () => false,
		}
		await expect(assertRejectionThenSettle(down as never, t, PORTAL, exit)).rejects.toThrow(/HTTP request failed/)
	})

	it("takes an endpoint error carrying data that viem does not classify as a revert for no answer", async () => {
		const rejection = encodeErrorResult({ abi: PORTAL_ABI, errorName: "UnregisteredSigner", args: [SIGNER] })
		const odd = {
			call: async () => {
				throw rpcError(rejection, -32000)
			},
			readContract: async () => false,
		}
		await expect(assertRejectionThenSettle(odd as never, t, PORTAL, exit)).rejects.toBeInstanceOf(RpcRequestError)
	})
})

describe("cosign-settle's checks after the send", () => {
	const ASSET = "0x00000000000000000000000000000000000000e5"
	const events = parseAbi([
		"event ExitSettled(address indexed payee, uint256 amount, uint256 indexed label, bytes32 indexed exitId, uint256 epoch, uint256 leafId)",
		"event Transfer(address indexed from, address indexed to, uint256 value)",
	])
	const settledLog = (amount = BigInt(exit.amount)) => ({
		address: PORTAL,
		topics: encodeEventTopics({
			abi: events,
			eventName: "ExitSettled",
			args: { payee: exit.payee as Hex, label: 0n, exitId: exit.cosign.exitId as Hex },
		}),
		data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [amount, 7n, 3n]),
	})
	const transferLog = (amount = BigInt(exit.amount)) => ({
		address: ASSET,
		topics: encodeEventTopics({ abi: events, eventName: "Transfer", args: { from: PORTAL, to: exit.payee as Hex } }),
		data: encodeAbiParameters([{ type: "uint256" }], [amount]),
	})
	const receipt = (logs: object[]) => ({ blockNumber: 9n, logs }) as unknown as TransactionReceipt
	/** `paid` is exitPaid at the settle's block; the replay reverts ExitAlreadyPaid unless `replay` says otherwise. */
	const chain = (paid = true, replay: "reverts" | "succeeds" | "fails" = "reverts") => ({
		readContract: async () => paid,
		call: async () => {
			if (replay === "succeeds") return { data: "0x" }
			if (replay === "fails") throw Object.assign(new Error("timeout"), { name: "TimeoutError" })
			const data = encodeErrorResult({ abi: PORTAL_ABI, errorName: "ExitAlreadyPaid", args: [exit.cosign.exitId as Hex] })
			throw rpcError(data)
		},
	})
	const settle = (c: ReturnType<typeof chain>, logs: object[]) => assertSettled(c as never, PORTAL, ASSET, PORTAL, exit, receipt(logs))

	it("reads exitPaid and the replay at the receipt's canonical block hash, which a stale backend does not serve", async () => {
		const at: unknown[] = []
		const R: Hex = `0x${"9b".repeat(32)}`
		// A backend behind the payment answers by number or at latest: exitPaid false, and the replay passes.
		const stale = {
			readContract: async (q: { blockNumber?: bigint; blockHash?: Hex; requireCanonical?: boolean }) => {
				at.push(q.blockHash ?? q.blockNumber)
				return q.blockHash === R && q.requireCanonical === true
			},
			call: async (q: { blockHash?: Hex; requireCanonical?: boolean }) => {
				at.push(q.blockHash ?? "latest")
				if (q.blockHash !== R || q.requireCanonical !== true) return { data: "0x" }
				throw rpcError(encodeErrorResult({ abi: PORTAL_ABI, errorName: "ExitAlreadyPaid", args: [exit.cosign.exitId as Hex] }))
			},
		}
		const paid = { blockNumber: 9n, blockHash: R, logs: [settledLog(), transferLog()] } as unknown as TransactionReceipt
		const r = await assertSettled(stale as never, PORTAL, ASSET, PORTAL, exit, paid)
		expect([r.replay, at]).toEqual(["ExitAlreadyPaid", [R, R]])
	})

	it("re-reads exitPaid and the replay when a backend lacks the receipt's block, and never re-reads a revert", async () => {
		const R: Hex = `0x${"9b".repeat(32)}`
		const calls = { read: 0, call: 0 }
		const lagging = {
			readContract: async () => {
				if (calls.read++ === 0) throw new Error(`header for hash ${R} not found`)
				return true
			},
			call: async () => {
				if (calls.call++ === 0) throw new Error(`block not found: hash ${R}`)
				throw rpcError(encodeErrorResult({ abi: PORTAL_ABI, errorName: "ExitAlreadyPaid", args: [exit.cosign.exitId as Hex] }))
			},
		}
		const paid = { blockNumber: 9n, blockHash: R, logs: [settledLog(), transferLog()] } as unknown as TransactionReceipt
		expect(await assertSettled(lagging as never, PORTAL, ASSET, PORTAL, exit, paid, 0)).toEqual({ replay: "ExitAlreadyPaid" })
		expect(calls).toEqual({ read: 2, call: 2 })
	})

	it("holds when the receipt pays this exit, exitPaid holds and a replay reverts", async () => {
		expect(await settle(chain(), [settledLog(), transferLog()])).toEqual({ replay: "ExitAlreadyPaid" })
	})

	it("holds for an exit file that writes the exit id in upper case", async () => {
		const upper = parseExit({ ...exit, cosign: { ...exit.cosign, exitId: `0x${"AB".repeat(32)}` } })
		const log = {
			...settledLog(),
			topics: encodeEventTopics({
				abi: events,
				eventName: "ExitSettled",
				args: { payee: exit.payee as Hex, label: 0n, exitId: `0x${"ab".repeat(32)}` },
			}),
		}
		const r = await assertSettled(chain() as never, PORTAL, ASSET, PORTAL, upper, receipt([log, transferLog()]))
		expect([upper.cosign.exitId, r.replay]).toEqual([`0x${"ab".repeat(32)}`, "ExitAlreadyPaid"])
	})

	it.each([
		["no transfer to the payee", chain(), [settledLog()], /no single transfer/],
		["an event for another amount", chain(), [settledLog(1n), transferLog()], /no single ExitSettled/],
		["exitPaid false at the settle's block", chain(false), [settledLog(), transferLog()], /exitPaid/],
		["a replay that goes through", chain(true, "succeeds"), [settledLog(), transferLog()], /does not revert/],
		["a replay whose request fails", chain(true, "fails"), [settledLog(), transferLog()], /timeout/],
	] as const)("fails on %s", async (_, c, logs, why) => {
		await expect(settle(c, [...logs])).rejects.toThrow(why)
	})
})
