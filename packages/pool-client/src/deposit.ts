import {
	type Abi,
	type Address,
	decodeFunctionData,
	encodeAbiParameters,
	encodeFunctionData,
	type Hex,
	isAddress,
	isAddressEqual,
	keccak256,
	size,
} from "viem"
import { ENTRYPOINT_ABI, ERC20_ABI } from "./abi.ts"
import { type DepositCheck, PoolClientError } from "./errors.ts"
import { BN254_SCALAR_MODULUS } from "./sdk.ts"
import type { ChangeOpening, DepositCall, NoteData } from "./types.ts"

/** `FeeCalculator.MAX_FEE_BPS`. */
const MAX_FEE_BPS = 10_000n

/** `FeeCalculator.calcFee`: rounded down. */
export const depositFee = (value: bigint, feeBps: bigint): bigint => (value * feeBps) / MAX_FEE_BPS

/**
 * The approvals that leave the allowance at exactly the debit: none when it already is, else the debit, after a zero
 * reset when any other allowance stands, so a token that refuses to move one non-zero allowance to another takes it.
 * An allowance above the debit is never reused: the entrypoint pulls the fee in force when the deposit mines, so a
 * fee raised before then makes the deposit revert instead of pulling more than the debit.
 */
export function exactApprovals(allowance: bigint, debit: bigint): bigint[] {
	if (allowance === debit) return []
	return allowance === 0n ? [debit] : [0n, debit]
}

/** What depositing `value` costs at `feeBps`, and the approvals that leave `allowance` at exactly that debit. */
export function planDeposit(value: bigint, feeBps: bigint, allowance: bigint): { fee: bigint; debit: bigint; approvals: bigint[] } {
	const fee = depositFee(value, feeBps)
	return { fee, debit: value + fee, approvals: exactApprovals(allowance, value + fee) }
}

/** `ProofLibV2.context`'s binding: `uint256(keccak256(abi.encode(noteData))) % SNARK_SCALAR_FIELD`. */
export function depositContext(noteData: NoteData): bigint {
	const encoded = encodeAbiParameters(
		[
			{
				type: "tuple",
				components: [
					{ name: "hint", type: "bytes32" },
					{ name: "data", type: "bytes" },
				],
			},
		],
		[noteData],
	)
	return BigInt(keccak256(encoded)) % BN254_SCALAR_MODULUS
}

/** The SDK's prepared transaction, as its EVM shape declares it. */
export type SdkTx = { to: string; data: Hex; value: string | bigint }

export type DepositExpected = { owner: Address; asset: Address; entrypoint: Address; value: bigint; approvals: readonly bigint[] }

export type DepositKeys = { open(noteData: NoteData): { opening: ChangeOpening; asset: Address } | null }

const fail = (check: DepositCheck, why: string) => new PoolClientError("DEPOSIT_CHECK_FAILED", `${check}: ${why}`, { check })

function call(kind: DepositCall["kind"], tx: SdkTx, to: Address, owner: Address, check: DepositCheck): DepositCall {
	const target = typeof tx.to === "string" && isAddress(tx.to, { strict: false }) ? tx.to : undefined
	if (target === undefined || !isAddressEqual(target, to)) throw fail(check, `${kind} targets ${String(tx.to)}, not ${to}`)
	if (!zeroValue(tx.value)) throw fail(check, `${kind} carries value ${String(tx.value)}`)
	return { kind, from: owner, to, data: tx.data, value: 0n }
}

function zeroValue(v: unknown): boolean {
	try {
		return BigInt(v as bigint | string) === 0n
	} catch {
		return false
	}
}

/** The SDK's calldata decoded, or the check named failed: an unknown selector or a bad encoding is no call this checks. */
function decoded<const A extends Abi>(abi: A, data: Hex, check: DepositCheck) {
	try {
		return decodeFunctionData({ abi, data })
	} catch {
		throw fail(check, "the call does not decode")
	}
}

/** The owner's approvals of the entrypoint on the asset, encoded here, so the SDK's own approval plan is never sent. */
function approvals(e: DepositExpected): DepositCall[] {
	return e.approvals.map((amount) => ({
		kind: "approve",
		from: e.owner,
		to: e.asset,
		data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [e.entrypoint, amount] }),
		value: 0n,
	}))
}

/**
 * Proves the SDK's deposit is the one requested and that its note is this owner's, or throws
 * `DEPOSIT_CHECK_FAILED` naming the first failed check, then puts `e.approvals` before it as calls encoded
 * here. The note check opens `noteData` with the owner's keys and rebuilds the commitment from that opening,
 * so the proof's output is a note the owner can spend.
 */
export function checkDeposit(
	r: { depositTx: SdkTx },
	e: DepositExpected,
	k: DepositKeys,
): { commitment: bigint; label: bigint; calls: DepositCall[] } {
	const deposit = call("deposit", r.depositTx, e.entrypoint, e.owner, "target")
	const entry = decoded(ENTRYPOINT_ABI, deposit.data, "target")
	if (entry.functionName !== "deposit") throw fail("target", `the entrypoint call is ${entry.functionName}, not deposit`)
	const [proof, noteData, aspCiphertext] = entry.args
	const [commitment, tokenId, value, context] = proof.pubSignals
	if (tokenId !== BigInt(e.asset) || value !== e.value) throw fail("public", "the proof's asset or value differs from the request")
	const opened = k.open(noteData)
	if (opened === null) throw fail("note", "noteData does not decrypt to this owner's keys")
	const { opening, asset } = opened
	if (opening.commitment !== commitment) throw fail("note", "the decrypted note's commitment differs from the proof's output")
	if (opening.value !== e.value || !isAddressEqual(asset, e.asset)) throw fail("note", "the decrypted note's value or asset differs")
	if (context !== depositContext(noteData)) throw fail("context", "the proof's context does not bind noteData")
	if (size(aspCiphertext) === 0) throw fail("ciphertext", "the deposit registers no label for the ASP to review")
	return { commitment, label: opening.label, calls: [...approvals(e), deposit] }
}
