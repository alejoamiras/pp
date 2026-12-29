import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { type AbiType, FunctionType, getAllFunctionAbis } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { aspLeaf, buildLeanImt, type LabelPath, MAX_DEPTH, U128_MAX } from "@pp/bridge-spec"
import { describe, expect, it } from "vitest"
import { labelledTokenArtifact } from "../artifacts"
import { OUTPUT_SEED_SLOT, withOneOutputSeed } from "../output-seed"
import { MAX_SEND_LABELS, SpendIntentV1Schema } from "../wallet-schema"
import { sponsoredFpcAddress } from "./payload"
import {
	ascendingParts,
	labelPathsIn,
	screenedExitCalls,
	screenedLabelsCalls,
	screenedSpendCalls,
	screenedTransferCalls,
} from "./transfer-payload"

const TOKEN = AztecAddress.fromBigIntUnsafe(7n)
const TO = AztecAddress.fromBigIntUnsafe(9n)
const path = (n: number) => ({ index: 1, depth: 2, siblings: [3n, 4n, ...Array<bigint>(n - 2).fill(0n)] })

describe("screenedTransferCalls", () => {
	it("calls the token's transfer_private with the path whole, sponsored, with one output seed for the token", async () => {
		const p = await screenedTransferCalls({ token: TOKEN.toString() }, { to: TO, amount: 25n, label: 0xabe1n, path: path(MAX_DEPTH) })
		const call = p.calls.find((c) => c.name === "transfer_private")
		expect(call?.to.equals(TOKEN)).toBe(true)
		expect(call?.type).toBe(FunctionType.PRIVATE)
		const words = [9n, 25n, 0xabe1n, 1n, 2n, 3n, 4n, ...Array<bigint>(MAX_DEPTH - 2).fill(0n)]
		expect(call?.args.map((a) => a.toBigInt())).toEqual(words)
		expect(p.feePayer?.equals(await sponsoredFpcAddress())).toBe(true)
		const fresh = p.capsules.filter((c) => c.storageSlot.equals(OUTPUT_SEED_SLOT))
		expect(fresh.map((c) => [c.contractAddress.toString(), c.data.length, c.data[0]?.isZero()])).toEqual([[TOKEN.toString(), 1, false]])
		const seeded = withOneOutputSeed(p, TOKEN, new Fr(5n))
		const seeds = seeded.capsules.filter((c) => c.storageSlot.equals(OUTPUT_SEED_SLOT))
		expect(seeds.map((c) => [c.contractAddress.toString(), c.data.map((f) => f.toBigInt())])).toEqual([[TOKEN.toString(), [5n]]])
	})

	it("refuses a path that does not carry every sibling slot", async () => {
		const short = { to: TO, amount: 25n, label: 0xabe1n, path: path(MAX_DEPTH - 1) }
		await expect(screenedTransferCalls({ token: TOKEN.toString() }, short)).rejects.toThrow("path.siblings")
	})
})

const HUB = AztecAddress.fromBigIntUnsafe(5n)
const PORTAL = `0x${"0e".repeat(20)}` as const
const PAYEE = `0x${"bb".repeat(20)}` as const
const D = { hub: HUB.toString(), token: TOKEN.toString(), portal: PORTAL }
/** A distinct, full-length path per label: its siblings start with the label. */
const pathTo = (label: bigint): LabelPath => ({
	index: Number(label),
	depth: 3,
	siblings: [label, ...Array<bigint>(MAX_DEPTH - 1).fill(1n)],
})
const pathsOf = (labels: readonly bigint[]) => new Map(labels.map((l) => [l, pathTo(l)]))
const pathWords = (p: LabelPath) => [BigInt(p.index), BigInt(p.depth), ...p.siblings]
const words = (p: ExecutionPayload, name: string) => p.calls.find((c) => c.name === name)?.args.map((a) => a.toBigInt())

describe("the screened spends' shared builder", () => {
	it("orders parts by label, and refuses a label twice", () => {
		const parts = [
			{ label: 9n, amount: 1n },
			{ label: 2n, amount: 3n },
			{ label: 5n, amount: 2n },
		]
		expect(ascendingParts(parts).map((p) => p.label)).toEqual([2n, 5n, 9n])
		expect(parts.map((p) => p.label)).toEqual([9n, 2n, 5n])
		expect(() => ascendingParts([...parts, { label: 5n, amount: 7n }])).toThrow("repeated label")
	})

	it("pays slot i the i-th part by label along its own path, and zero-pads every slot past the parts", async () => {
		const unordered = [
			{ label: 0x30n, amount: 3n },
			{ label: 0x10n, amount: 1n },
			{ label: 0x20n, amount: 2n },
		]
		const p = await screenedLabelsCalls(D, { to: TO, parts: unordered, paths: pathsOf([0x10n, 0x20n, 0x30n]) })
		const pad = (xs: bigint[][], n: number, empty: bigint[]) => [...xs, ...Array.from({ length: n - xs.length }, () => empty)]
		const zeroPath = Array<bigint>(MAX_DEPTH + 2).fill(0n)
		expect(words(p, "transfer_private_labels")).toEqual([
			9n,
			...pad([[1n], [2n], [3n]], MAX_SEND_LABELS, [0n]).flat(),
			...pad([[0x10n], [0x20n], [0x30n]], MAX_SEND_LABELS, [0n]).flat(),
			...pad(
				[0x10n, 0x20n, 0x30n].map((l) => pathWords(pathTo(l))),
				MAX_SEND_LABELS,
				zeroPath,
			).flat(),
		])
		const sorted = await screenedLabelsCalls(D, { to: TO, parts: ascendingParts(unordered), paths: pathsOf([0x30n, 0x20n, 0x10n]) })
		expect(words(sorted, "transfer_private_labels")).toEqual(words(p, "transfer_private_labels"))
		expect(p.feePayer?.equals(await sponsoredFpcAddress())).toBe(true)
		expect(p.capsules.filter((c) => c.storageSlot.equals(OUTPUT_SEED_SLOT)).map((c) => c.contractAddress)).toEqual([TOKEN])
		const nine = Array.from({ length: MAX_SEND_LABELS + 1 }, (_, i) => ({ label: BigInt(i + 1), amount: 1n }))
		await expect(screenedLabelsCalls(D, { to: TO, parts: nine, paths: pathsOf(nine.map((x) => x.label)) })).rejects.toThrow("slots")
		await expect(screenedLabelsCalls(D, { to: TO, parts: unordered, paths: pathsOf([0x10n, 0x20n]) })).rejects.toThrow("no path")
	})

	it("has a slot for every label the schema takes in one send", () => {
		const fn = getAllFunctionAbis(labelledTokenArtifact).find((f) => f.name === "transfer_private_labels")!
		const lengths = fn.parameters.slice(1).map((p) => (p.type as Extract<AbiType, { kind: "array" }>).length)
		expect(lengths).toEqual([MAX_SEND_LABELS, MAX_SEND_LABELS, MAX_SEND_LABELS])
	})

	it("exits one part through exit_private and two, by label, through exit_private_pair, and refuses what the hub would", async () => {
		const one = await screenedExitCalls(D, { payee: PAYEE, parts: [{ label: 0x10n, amount: 4n }], paths: pathsOf([0x10n]) })
		const head = [TOKEN.toBigInt(), EthAddress.fromString(PAYEE).toField().toBigInt()]
		expect(one.calls.find((c) => c.name === "exit_private")?.to.equals(HUB)).toBe(true)
		expect(words(one, "exit_private")).toEqual([...head, 4n, 0x10n, ...pathWords(pathTo(0x10n))])
		const parts = [
			{ label: 0x20n, amount: 6n },
			{ label: 0x10n, amount: 4n },
		]
		const pair = await screenedExitCalls(D, { payee: PAYEE, parts, paths: pathsOf([0x10n, 0x20n]) })
		const part = (label: bigint, amount: bigint) => [amount, label, ...pathWords(pathTo(label))]
		expect(words(pair, "exit_private_pair")).toEqual([...head, ...part(0x10n, 4n), ...part(0x20n, 6n)])
		expect(pair.capsules.filter((c) => c.storageSlot.equals(OUTPUT_SEED_SLOT)).map((c) => c.contractAddress)).toEqual([TOKEN])
		const exit = (o: Partial<Parameters<typeof screenedExitCalls>[1]>) =>
			screenedExitCalls(D, { payee: PAYEE, parts, paths: pathsOf([0x10n, 0x20n, 0x30n]), ...o })
		const over = [
			{ label: 0x10n, amount: U128_MAX },
			{ label: 0x20n, amount: 1n },
		]
		await expect(exit({ parts: over })).rejects.toThrow()
		await expect(exit({ payee: PORTAL })).rejects.toThrow()
		await expect(exit({ parts: [] })).rejects.toThrow("one label or two")
		await expect(exit({ parts: [...parts, { label: 0x30n, amount: 1n }] })).rejects.toThrow("one label or two")
	})

	it("builds an intent's payload by its kind and part count, the same as each call's own builder", async () => {
		const base = { v: 1, from: `0x${"00".repeat(31)}01`, outputSeed: `0x${"00".repeat(31)}05`, record: "{}" }
		const label = (l: bigint) => `0x${l.toString(16).padStart(64, "0")}`
		const intents = [
			{ ...base, kind: "screened", to: TO.toString(), amount: "4", label: label(0x10n) },
			{ ...base, kind: "screened-labels", to: TO.toString(), parts: [0x10n, 0x20n].map((l) => ({ label: label(l), amount: "4" })) },
			{ ...base, kind: "screened-exit", payee: PAYEE, parts: [{ label: label(0x10n), amount: "4" }] },
		].map((i) => SpendIntentV1Schema.parse(i))
		const paths = pathsOf([0x10n, 0x20n])
		const four = (l: bigint) => ({ label: l, amount: 4n })
		const direct = [
			await screenedTransferCalls(D, { to: TO, ...four(0x10n), path: pathTo(0x10n) }),
			await screenedLabelsCalls(D, { to: TO, parts: [four(0x10n), four(0x20n)], paths }),
			await screenedExitCalls(D, { payee: PAYEE, parts: [four(0x10n)], paths }),
		]
		for (const [i, intent] of intents.entries()) {
			if (intent.kind === "ragequit") throw new Error("not a screened intent")
			const built = await screenedSpendCalls(D, intent, paths)
			expect(built.calls.map((c) => [c.name, c.args.map((a) => a.toBigInt())])).toEqual(
				direct[i]!.calls.map((c) => [c.name, c.args.map((a) => a.toBigInt())]),
			)
		}
	})

	it("finds every label's path in one snapshot, or none when one label is unlisted", () => {
		const pool = [3n, 0x10n, 0x20n].map(aspLeaf)
		const birth = [11n].map(aspLeaf)
		const s = {
			sequence: 1n,
			poolRoot: buildLeanImt(pool).root,
			birthRoot: buildLeanImt(birth).root,
			poolLeaves: pool,
			birthLeaves: birth,
		}
		const found = labelPathsIn(s, [0x20n, 0x10n])
		expect([...(found?.keys() ?? [])]).toEqual([0x20n, 0x10n])
		expect(found?.get(0x10n)?.depth).toBeGreaterThan(0)
		expect(labelPathsIn(s, [0x10n, 0x30n])).toBeUndefined()
	})
})
