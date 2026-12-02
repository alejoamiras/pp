// A deposit whose calldata, signals, noteData and context agree, under anvil account 13's real keys and
// the same note opener the client uses. Proof points are dummies: checkDeposit never verifies them.
import { type Address, encodeFunctionData, getAddress, type Hex, toHex } from "viem"
import { beforeAll, describe, expect, it } from "vitest"
import { ENTRYPOINT_ABI, ERC20_ABI } from "../../src/abi.ts"
import { spendKeys } from "../../src/client.ts"
import { checkDeposit, type DepositExpected, depositContext, depositFee, expectedApprovals, type SdkTx } from "../../src/deposit.ts"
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

	it.each<[string, (p: Parts) => void, string]>([
		[
			"an approval for another amount",
			(p) => {
				p.approvals = [approve(ENTRYPOINT, VALUE + 2n)]
			},
			"approvals",
		],
		[
			"an approval to another spender",
			(p) => {
				p.approvals = [approve(OTHER, VALUE + 1n)]
			},
			"approvals",
		],
		[
			"an approval on another token",
			(p) => {
				p.approvals = [approve(ENTRYPOINT, VALUE + 1n, OTHER)]
			},
			"approvals",
		],
		[
			"an extra zero reset",
			(p) => {
				p.approvals.unshift(approve(ENTRYPOINT, 0n))
			},
			"approvals",
		],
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
			"an approval with another selector",
			(p) => {
				p.approvals = [{ ...approve(ENTRYPOINT, VALUE + 1n), data: "0xdeadbeef" }]
			},
			"approvals",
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

	it("checks the calldata it hands back, not a second read of the SDK's", () => {
		const p = parts()
		const [sent, shown] = [approve(OTHER, VALUE + 1n).data, approve(ENTRYPOINT, VALUE + 1n).data]
		let reads = 0
		const shifty = { ...approve(ENTRYPOINT, VALUE + 1n) }
		Object.defineProperty(shifty, "data", { get: () => (reads++ === 0 ? sent : shown) })
		p.approvals = [shifty]
		expect(() => checkDeposit(build(p), expected, keys)).toThrow(
			expect.objectContaining({ code: "DEPOSIT_CHECK_FAILED", check: "approvals" }),
		)
	})
})

it("plans approvals as the SDK does, from the allowance alone", () => {
	expect([
		expectedApprovals(0n, 101n),
		expectedApprovals(5n, 101n),
		expectedApprovals(101n, 101n),
		expectedApprovals(500n, 101n),
	]).toEqual([[101n], [0n, 101n], [], []])
	expect([depositFee(100n, 50n), depositFee(199n, 50n)]).toEqual([0n, 0n])
	expect(depositFee(1_000_000n, 50n)).toBe(5_000n)
})
