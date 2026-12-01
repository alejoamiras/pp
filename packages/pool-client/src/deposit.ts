import { type Address, decodeFunctionData, encodeAbiParameters, type Hex, isAddressEqual, keccak256, size } from "viem"
import { ENTRYPOINT_ABI, ERC20_ABI } from "./abi.ts"
import { type DepositCheck, PoolClientError } from "./errors.ts"
import { BN254_SCALAR_MODULUS } from "./sdk.ts"
import type { ChangeOpening, DepositCall, NoteData } from "./types.ts"

/** `FeeCalculator.MAX_FEE_BPS`. */
const MAX_FEE_BPS = 10_000n

/** `FeeCalculator.calcFee`: rounded down. */
export const depositFee = (value: bigint, feeBps: bigint): bigint => (value * feeBps) / MAX_FEE_BPS

/** Nothing when the allowance covers the debit; else a zero reset on a residual allowance, then exactly the debit. */
export function expectedApprovals(allowance: bigint, debit: bigint): bigint[] {
	if (allowance >= debit) return []
	return allowance === 0n ? [debit] : [0n, debit]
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
	if (typeof tx.to !== "string" || !isAddressEqual(tx.to as Address, to)) throw fail(check, `${kind} targets ${String(tx.to)}, not ${to}`)
	if (BigInt(tx.value) !== 0n) throw fail(check, `${kind} carries value ${tx.value}`)
	return { kind, from: owner, to, data: tx.data, value: 0n }
}

function approvals(txs: readonly SdkTx[], e: DepositExpected): DepositCall[] {
	if (txs.length !== e.approvals.length) throw fail("approvals", `expected ${e.approvals.length} approvals, got ${txs.length}`)
	return txs.map((tx, i) => {
		const c = call("approve", tx, e.asset, e.owner, "approvals")
		const { functionName, args } = decodeFunctionData({ abi: ERC20_ABI, data: tx.data })
		if (functionName !== "approve") throw fail("approvals", `call ${i} is ${functionName}, not approve`)
		const [spender, amount] = args
		if (!isAddressEqual(spender, e.entrypoint)) throw fail("approvals", `approval ${i} names spender ${spender}`)
		if (amount !== e.approvals[i]) throw fail("approvals", `approval ${i} is for ${amount}, expected ${e.approvals[i]}`)
		return c
	})
}

/**
 * Proves the SDK's deposit is the one requested and that its note is this owner's, or throws
 * `DEPOSIT_CHECK_FAILED` naming the first failed check. The note check opens `noteData` with the owner's
 * keys and rebuilds the commitment from that opening, so the proof's output is a note the owner can spend.
 */
export function checkDeposit(
	r: { approvalTxs: readonly SdkTx[]; depositTx: SdkTx },
	e: DepositExpected,
	k: DepositKeys,
): { commitment: bigint; label: bigint; calls: DepositCall[] } {
	const approves = approvals(r.approvalTxs, e)
	const deposit = call("deposit", r.depositTx, e.entrypoint, e.owner, "target")
	const decoded = decodeFunctionData({ abi: ENTRYPOINT_ABI, data: r.depositTx.data })
	if (decoded.functionName !== "deposit") throw fail("target", `the entrypoint call is ${decoded.functionName}, not deposit`)
	const [proof, noteData, aspCiphertext] = decoded.args
	const [commitment, tokenId, value, context] = proof.pubSignals
	if (tokenId !== BigInt(e.asset) || value !== e.value) throw fail("public", "the proof's asset or value differs from the request")
	const opened = k.open(noteData)
	if (opened === null) throw fail("note", "noteData does not decrypt to this owner's keys")
	const { opening, asset } = opened
	if (opening.commitment !== commitment) throw fail("note", "the decrypted note's commitment differs from the proof's output")
	if (opening.value !== e.value || !isAddressEqual(asset, e.asset)) throw fail("note", "the decrypted note's value or asset differs")
	if (context !== depositContext(noteData)) throw fail("context", "the proof's context does not bind noteData")
	if (size(aspCiphertext) === 0) throw fail("ciphertext", "the deposit registers no label for the ASP to review")
	return { commitment, label: opening.label, calls: [...approves, deposit] }
}
