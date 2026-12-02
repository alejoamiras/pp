// A deposit whose calldata, signals, noteData and context agree, under anvil account 13's real keys and
// the same note opener the client uses. Proof points are dummies: checkDeposit never verifies them.
import { type Address, decodeFunctionData, encodeFunctionData, getAddress, type Hex, toHex } from "viem"
import { beforeAll, describe, expect, it } from "vitest"
import { ENTRYPOINT_ABI, ERC20_ABI } from "../../src/abi.ts"
import { prepareDeposit, spendKeys } from "../../src/client.ts"
import {
	checkDeposit,
	type DepositExpected,
	depositContext,
	depositFee,
	exactApprovals,
	planDeposit,
	type SdkTx,
} from "../../src/deposit.ts"
import { deriveKeys } from "../../src/keys.ts"
import { NoteComputationService, PoseidonHashService } from "../../src/sdk.ts"
import type { NoteData } from "../../src/types.ts"
import { anvilAccount, derivationSignature } from "../support/users.ts"

const ASSET = getAddress("0x5fbdb2315678afecb367f032d93f642f64180aa3")
const ENTRYPOINT = getAddress("0xe7f1725e7734ce288f8367e1bb143e90bb3f0512")
const OTHER = getAddress("0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0")
const VALUE = 100n
const word = (n: bigint) => toHex(n, { size: 32 })

type Note = { noteData: NoteData; commitment: bigint }
type Parts = {
	approvals: SdkTx[]
	to: string
	value: string
	signals: [bigint, bigint, bigint, bigint]
	noteData: NoteData
	ciphertext: Hex
}

let expected: DepositExpected
let keys: ReturnType<typeof spendKeys>
let mine: Note
let theirs: Note

async function noteFor(index: number, value: bigint): Promise<Note> {
	const owner = anvilAccount(index).address
	const { keystore, crypto } = deriveKeys(owner, await derivationSignature(index))
	const notes = new NoteComputationService({ hashService: await PoseidonHashService.create(), cryptoService: crypto })
	const secret = word(0x5151n)
	const label = word(0xabcn)
	const noteAddressHash = notes.computeNoteAddressHash(owner, secret)
	const commitment = notes.computeFullCommitment({ noteAddressHash, tokenId: ASSET, value: toHex(value), label })
	const noteData = notes.generateNoteData(
		{ noteSecret: secret, value: toHex(value), tokenId: ASSET, label },
		keystore.getViewingKeyPair().publicKey,
	)
	return { noteData, commitment: BigInt(commitment) }
}

const approve = (spender: Address, amount: bigint, to: string = ASSET): SdkTx => ({
	to,
	data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [spender, amount] }),
	value: "0x0",
})

function parts(): Parts {
	return {
		approvals: [approve(ENTRYPOINT, VALUE + 1n)],
		to: ENTRYPOINT,
		value: "0x0",
		signals: [mine.commitment, BigInt(ASSET), VALUE, depositContext(mine.noteData)],
		noteData: mine.noteData,
		ciphertext: "0xc1",
	}
}

function build(p: Parts) {
	const proof = {
		pA: [1n, 2n],
		pB: [
			[3n, 4n],
			[5n, 6n],
		],
		pC: [7n, 8n],
		pubSignals: p.signals,
	} as const
	const data = encodeFunctionData({ abi: ENTRYPOINT_ABI, functionName: "deposit", args: [proof, p.noteData, p.ciphertext] })
	return { approvalTxs: p.approvals, depositTx: { to: p.to, data, value: p.value } }
}

beforeAll(async () => {
	const owner = anvilAccount(13).address
	const signature = await derivationSignature(13)
	const { crypto } = deriveKeys(owner, signature)
	keys = spendKeys(
		owner,
		signature,
		new NoteComputationService({ hashService: await PoseidonHashService.create(), cryptoService: crypto }),
	)
	mine = await noteFor(13, VALUE)
	theirs = await noteFor(12, VALUE)
	expected = { owner, asset: ASSET, entrypoint: ENTRYPOINT, value: VALUE, approvals: [VALUE + 1n] }
})

describe("checkDeposit", () => {
	it("returns the approvals then the deposit, all from the owner, with the opened note", () => {
		const out = checkDeposit(build(parts()), expected, keys)
		expect(out).toMatchObject({ commitment: mine.commitment, label: 0xabcn })
		expect(out.calls.map((c) => [c.kind, c.to, c.from, c.value])).toEqual([
			["approve", ASSET, expected.owner, 0n],
			["deposit", ENTRYPOINT, expected.owner, 0n],
		])
	})

	it("encodes each approval itself, on the pool's asset for its entrypoint, whatever approvals the SDK planned", () => {
		const p = parts()
		p.approvals = [approve(OTHER, 2n ** 255n, OTHER)]
		const out = checkDeposit(build(p), { ...expected, approvals: [0n, VALUE + 1n] }, keys)
		const approvals = out.calls.filter((c) => c.kind === "approve")
		expect(approvals.map((c) => [c.to, c.from, c.value])).toEqual([
			[ASSET, expected.owner, 0n],
			[ASSET, expected.owner, 0n],
		])
		expect(approvals.map((c) => decodeFunctionData({ abi: ERC20_ABI, data: c.data }))).toEqual([
			{ functionName: "approve", args: [ENTRYPOINT, 0n] },
			{ functionName: "approve", args: [ENTRYPOINT, VALUE + 1n] },
		])
		expect(out.calls.map((c) => c.kind)).toEqual(["approve", "approve", "deposit"])
	})

	it.each<[string, (p: Parts) => void, string]>([
		[
			"a deposit to another contract",
			(p) => {
				p.to = OTHER
			},
			"target",
		],
		[
			"a deposit carrying ether",
			(p) => {
				p.value = "0x1"
			},
			"target",
		],
		[
			"a deposit to a malformed address",
			(p) => {
				p.to = "0x05"
			},
			"target",
		],
		[
			"a deposit whose value is no number",
			(p) => {
				p.value = "one"
			},
			"target",
		],
		[
			"a proof of another value",
			(p) => {
				p.signals[2] = VALUE + 1n
			},
			"public",
		],
		[
			"a proof in another asset",
			(p) => {
				p.signals[1] = BigInt(OTHER)
			},
			"public",
		],
		[
			"a note for another owner",
			(p) => {
				Object.assign(p, {
					noteData: theirs.noteData,
					signals: [theirs.commitment, BigInt(ASSET), VALUE, depositContext(theirs.noteData)],
				})
			},
			"note",
		],
		[
			"a proof whose output is not the note",
			(p) => {
				p.signals[0] = mine.commitment + 1n
			},
			"note",
		],
		[
			"a context that does not bind noteData",
			(p) => {
				p.signals[3] += 1n
			},
			"context",
		],
		[
			"no label for the ASP",
			(p) => {
				p.ciphertext = "0x"
			},
			"ciphertext",
		],
	])("refuses %s", (_name, tamper, check) => {
		const p = parts()
		tamper(p)
		expect(() => checkDeposit(build(p), expected, keys)).toThrow(expect.objectContaining({ code: "DEPOSIT_CHECK_FAILED", check }))
	})

	it.each<[string, Hex]>([
		["calldata that does not decode", "0xdeadbeef"],
		["another entrypoint function", encodeFunctionData({ abi: ENTRYPOINT_ABI, functionName: "assets", args: [ASSET] })],
	])("refuses a deposit whose calldata is %s", (_name, data) => {
		const r = build(parts())
		expect(() => checkDeposit({ depositTx: { ...r.depositTx, data } }, expected, keys)).toThrow(
			expect.objectContaining({ code: "DEPOSIT_CHECK_FAILED", check: "target" }),
		)
	})

	it("hands back the calldata it checked, whatever a later read of the SDK's would give", () => {
		const good = build(parts()).depositTx
		const bad = build({ ...parts(), signals: [mine.commitment, BigInt(ASSET), VALUE + 1n, depositContext(mine.noteData)] }).depositTx
		let reads = 0
		const shifty = { ...good }
		Object.defineProperty(shifty, "data", { get: () => (reads++ === 0 ? good.data : bad.data) })
		expect(checkDeposit({ depositTx: shifty }, expected, keys).calls.at(-1)?.data).toBe(good.data)
	})

	it("checks the calldata it hands back, not a second read of the SDK's", () => {
		const good = build(parts()).depositTx
		const bad = build({ ...parts(), signals: [mine.commitment, BigInt(ASSET), VALUE + 1n, depositContext(mine.noteData)] }).depositTx
		let reads = 0
		const shifty = { ...good }
		Object.defineProperty(shifty, "data", { get: () => (reads++ === 0 ? bad.data : good.data) })
		expect(() => checkDeposit({ depositTx: shifty }, expected, keys)).toThrow(
			expect.objectContaining({ code: "DEPOSIT_CHECK_FAILED", check: "public" }),
		)
	})
})

it("plans approvals that leave exactly the debit, whatever allowance stands", () => {
	expect([exactApprovals(0n, 101n), exactApprovals(5n, 101n), exactApprovals(101n, 101n), exactApprovals(500n, 101n)]).toEqual([
		[101n],
		[0n, 101n],
		[],
		[0n, 101n],
	])
	expect([depositFee(100n, 50n), depositFee(199n, 50n)]).toEqual([0n, 0n])
	expect(depositFee(1_000_000n, 50n)).toBe(5_000n)
})

it("plans from the fee and the allowance as they read after proving, which can move while it proves, both at one fresh head it returns", async () => {
	let proved = false
	const pinned: (bigint | undefined)[] = []
	const publicClient = {
		request: async ({ method }: { method: string }) => (method === "eth_blockNumber" ? toHex(proved ? 12n : 3n) : null),
		readContract: async ({ functionName, blockNumber }: { functionName: string; blockNumber?: bigint }) => {
			if (proved) pinned.push(blockNumber)
			if (functionName === "assets") return { enabled: true, minAmount: 1n, vettingFeeBPS: proved ? 100n : 0n, maxRelayFee: 0n }
			return proved ? 7n : 0n
		},
	}
	const session = {
		prepareDeposit: async () => {
			proved = true
			return build(parts())
		},
	}
	const out = await prepareDeposit(VALUE, {
		pool: { asset: ASSET, entrypoint: ENTRYPOINT } as never,
		owner: expected.owner,
		sdk: { session } as never,
		publicClient: publicClient as never,
		artifacts: { ensure: async () => {} } as never,
		keys,
	})
	const steps = out.calls.map((c) => (c.kind === "approve" ? decodeFunctionData({ abi: ERC20_ABI, data: c.data }).args[1] : c.kind))
	expect([out.fee, out.debit, steps]).toEqual([1n, VALUE + 1n, [0n, VALUE + 1n, "deposit"]])
	expect([out.readAt, pinned]).toEqual([12n, [12n, 12n]])
})

it("plans the debit with its fee: an allowance of the bare value is reset, one of the debit is kept", () => {
	expect(planDeposit(1_000_000n, 50n, 1_000_000n)).toEqual({ fee: 5_000n, debit: 1_005_000n, approvals: [0n, 1_005_000n] })
	expect(planDeposit(1_000_000n, 50n, 1_005_000n)).toEqual({ fee: 5_000n, debit: 1_005_000n, approvals: [] })
})

// Every class the rule tells apart (none, below, equal, above), at each edge of a uint256 allowance.
it("over every standing allowance, the plan ends at the debit and never moves one non-zero allowance to another", () => {
	const MAX = 2n ** 256n - 1n
	for (const debit of [1n, 101n, 2n ** 128n, MAX])
		for (const standing of [0n, 1n, debit - 1n, debit, debit + 1n, 2n * debit, MAX]) {
			if (standing < 0n || standing > MAX) continue
			let allowance = standing
			for (const amount of exactApprovals(standing, debit)) {
				expect(allowance !== 0n && amount !== 0n, `${standing} → ${amount} for ${debit}`).toBe(false)
				allowance = amount
			}
			expect(allowance, `from ${standing} for ${debit}`).toBe(debit)
		}
})
