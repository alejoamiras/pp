import { decodeFunctionData, encodeErrorResult, type Hex } from "viem"
import { describe, expect, it } from "vitest"
import { assertRejectionThenSettle, type Exit, parseExit } from "./cosign-settle"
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
			if (answer) throw Object.assign(new Error("execution reverted"), { cause: { data: answer } })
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
