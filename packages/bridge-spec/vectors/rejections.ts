import type { SpecErrorCode } from "../src/fields"
import { BN254_P, U128_MAX, U160_LIMIT } from "../src/fields"
import { circomPoseidon2 } from "../src/hash"
import { encodeValidityPayloadV1 } from "../src/aztec/da"
import { combineRoots, MAX_DEPTH } from "../src/lean-imt"

/** Which implementations can even hold the input: Solidity's `address` and Noir's `Field`/`u128` cannot hold some. */
export type Lang = "ts" | "sol" | "nr"

export type Rejection = {
	/** snake_case; the Noir test is `v1_rejection_<index>_<name>`. */
	name: string
	fn:
		| "bridgeData"
		| "bridgeContent"
		| "exitContent"
		| "ragequitContent"
		| "leanImtRoot"
		| "assertLeanImtMember"
		| "birthLabel"
		| "combineRoots"
		| "combinedPath"
		| "decodeValidityPayload"
	langs: readonly Lang[]
	/** Every number a 32-byte hex word (a payee too, since one case is ≥ 2^160); `index` and `depth` integers. */
	args: Readonly<Record<string, string | number | readonly string[]>>
	error: SpecErrorCode
}

const w = (v: bigint): `0x${string}` => `0x${v.toString(16).padStart(64, "0")}`
const P = BN254_P
const ALL: readonly Lang[] = ["ts", "sol", "nr"]
const TS_SOL: readonly Lang[] = ["ts", "sol"]
const TS_NR: readonly Lang[] = ["ts", "nr"]

const ONE = w(1n)
const WORD_MAX = w(2n ** 256n - 1n)
const PAYEE = w(0x44a4n)
const siblings = (...head: bigint[]) => [...head, ...Array<bigint>(MAX_DEPTH - head.length).fill(0n)].map(w)

const content = { nullifier: ONE, changeCommitment: ONE, amount: ONE }
const exit = { payee: PAYEE, amount: ONE }
const rq = { payee: PAYEE, amount: ONE, label: ONE }
const leaf = w(0x1234n)

// A label one level deep in the pool subtree, beside a nonempty birth subtree.
const POOL_SIBLING = 0x5678n
const POOL_SUB_ROOT = circomPoseidon2(0x1234n, POOL_SIBLING)
const BIRTH_ROOT = 0xb127n
const COMBINED = w(combineRoots(POOL_SUB_ROOT, BIRTH_ROOT))

// A well-formed S1 payload; each validity rejection breaks one of its fields. The decoder checks shape, not the
// signature, so the key need not be on the curve.
const S1_PAYLOAD = encodeValidityPayloadV1({
	kind: "screened",
	linkHash: w(0x1111n),
	anchorBlockHash: w(0x2222n),
	signerKey: `0x${"33".repeat(64)}` as const,
	registrationLeafIndex: 5n,
	signature: `0x${"44".repeat(64)}1b` as const,
	requiredNullifiers: [w(1n)],
	siloedNoteHashes: [w(2n)],
	exitMessageHashes: [],
})
/** The payload with field `at` set to `value`, every field a 32-byte hex word. */
const s1Payload = (edits: Record<number, bigint> = {}, tail: readonly bigint[] = []) => ({
	payload: [...S1_PAYLOAD.map((v, i) => edits[i] ?? v), ...tail].map(w),
})
const H128 = 1n << 128n

export const REJECTIONS: readonly Rejection[] = [
	{ name: "data_secret_hash_zero", fn: "bridgeData", langs: TS_SOL, args: { secretHash: w(0n) }, error: "SecretHashOutOfRange" },
	{ name: "data_secret_hash_p", fn: "bridgeData", langs: TS_SOL, args: { secretHash: w(P) }, error: "SecretHashOutOfRange" },
	{ name: "in_nullifier_p", fn: "bridgeContent", langs: TS_SOL, args: { ...content, nullifier: w(P) }, error: "FieldOutOfRange" },
	{ name: "in_change_p", fn: "bridgeContent", langs: TS_SOL, args: { ...content, changeCommitment: w(P) }, error: "FieldOutOfRange" },
	{ name: "in_amount_zero", fn: "bridgeContent", langs: ALL, args: { ...content, amount: w(0n) }, error: "AmountOutOfRange" },
	{
		name: "in_amount_2_128",
		fn: "bridgeContent",
		langs: TS_SOL,
		args: { ...content, amount: w(U128_MAX + 1n) },
		error: "AmountOutOfRange",
	},
	{ name: "out_payee_zero", fn: "exitContent", langs: ALL, args: { ...exit, payee: w(0n) }, error: "ZeroPayee" },
	{ name: "out_payee_2_160", fn: "exitContent", langs: TS_NR, args: { ...exit, payee: w(U160_LIMIT) }, error: "PayeeOutOfRange" },
	{ name: "out_amount_zero", fn: "exitContent", langs: ALL, args: { ...exit, amount: w(0n) }, error: "AmountOutOfRange" },
	{ name: "out_amount_2_128", fn: "exitContent", langs: TS_SOL, args: { ...exit, amount: w(U128_MAX + 1n) }, error: "AmountOutOfRange" },
	{ name: "rq_payee_zero", fn: "ragequitContent", langs: ALL, args: { ...rq, payee: w(0n) }, error: "ZeroPayee" },
	{ name: "rq_payee_2_160", fn: "ragequitContent", langs: TS_NR, args: { ...rq, payee: w(U160_LIMIT) }, error: "PayeeOutOfRange" },
	{ name: "rq_amount_zero", fn: "ragequitContent", langs: ALL, args: { ...rq, amount: w(0n) }, error: "AmountOutOfRange" },
	{ name: "rq_amount_2_128", fn: "ragequitContent", langs: TS_SOL, args: { ...rq, amount: w(U128_MAX + 1n) }, error: "AmountOutOfRange" },
	{ name: "rq_label_zero", fn: "ragequitContent", langs: ALL, args: { ...rq, label: w(0n) }, error: "LabelOutOfRange" },
	{ name: "rq_label_p", fn: "ragequitContent", langs: TS_SOL, args: { ...rq, label: w(P) }, error: "LabelOutOfRange" },
	{
		name: "path_depth_20",
		fn: "leanImtRoot",
		langs: TS_NR,
		args: { leaf, index: 0, depth: 20, siblings: siblings() },
		error: "DepthOutOfRange",
	},
	{
		name: "path_index_bit_at_depth",
		fn: "leanImtRoot",
		langs: TS_NR,
		args: { leaf, index: 4, depth: 2, siblings: siblings(5n, 6n) },
		error: "IndexOutOfRange",
	},
	{
		name: "path_sibling_past_depth",
		fn: "leanImtRoot",
		langs: TS_NR,
		args: { leaf, index: 0, depth: 1, siblings: siblings(5n, 1n) },
		error: "SiblingOutOfRange",
	},
	{
		name: "path_sibling_p",
		fn: "leanImtRoot",
		langs: ["ts"],
		args: { leaf, index: 0, depth: 1, siblings: siblings(P) },
		error: "FieldOutOfRange",
	},
	{
		name: "member_root_zero",
		fn: "assertLeanImtMember",
		langs: TS_NR,
		args: { leaf, root: w(0n), index: 0, depth: 0, siblings: siblings() },
		error: "ZeroRoot",
	},
	{
		name: "member_wrong_root",
		fn: "assertLeanImtMember",
		langs: TS_NR,
		args: { leaf, root: w(0x1235n), index: 0, depth: 0, siblings: siblings() },
		error: "NotMember",
	},
	{
		name: "birth_amount_2_128",
		fn: "birthLabel",
		langs: ["ts"],
		args: { token: ONE, owner: ONE, amount: w(U128_MAX + 1n), birthSecret: ONE },
		error: "AmountOutOfRange",
	},
	// The 32-byte word's maximum, which Solidity's uint256 and bytes32 can hold; appended so no Noir test is renumbered.
	{ name: "data_secret_hash_max", fn: "bridgeData", langs: TS_SOL, args: { secretHash: WORD_MAX }, error: "SecretHashOutOfRange" },
	{ name: "in_nullifier_max", fn: "bridgeContent", langs: TS_SOL, args: { ...content, nullifier: WORD_MAX }, error: "FieldOutOfRange" },
	{
		name: "in_change_max",
		fn: "bridgeContent",
		langs: TS_SOL,
		args: { ...content, changeCommitment: WORD_MAX },
		error: "FieldOutOfRange",
	},
	{ name: "in_amount_max", fn: "bridgeContent", langs: TS_SOL, args: { ...content, amount: WORD_MAX }, error: "AmountOutOfRange" },
	{ name: "out_amount_max", fn: "exitContent", langs: TS_SOL, args: { ...exit, amount: WORD_MAX }, error: "AmountOutOfRange" },
	{ name: "rq_amount_max", fn: "ragequitContent", langs: TS_SOL, args: { ...rq, amount: WORD_MAX }, error: "AmountOutOfRange" },
	{ name: "rq_label_max", fn: "ragequitContent", langs: TS_SOL, args: { ...rq, label: WORD_MAX }, error: "LabelOutOfRange" },
	// The combined root: a birth-side path where the birth list is empty proves nothing.
	{
		name: "combined_empty_birth_side",
		fn: "assertLeanImtMember",
		langs: TS_NR,
		args: { leaf, root: w(combineRoots(POOL_SUB_ROOT, 0n)), index: 1, depth: 1, siblings: siblings(POOL_SUB_ROOT) },
		error: "NotMember",
	},
	{
		name: "combined_wrong_side",
		fn: "assertLeanImtMember",
		langs: TS_NR,
		args: { leaf, root: COMBINED, index: 2, depth: 2, siblings: siblings(POOL_SIBLING, BIRTH_ROOT) },
		error: "NotMember",
	},
	{
		name: "combined_subtree_only",
		fn: "assertLeanImtMember",
		langs: TS_NR,
		args: { leaf, root: COMBINED, index: 0, depth: 1, siblings: siblings(POOL_SIBLING) },
		error: "NotMember",
	},
	{ name: "combine_pool_zero", fn: "combineRoots", langs: ["ts"], args: { pool: w(0n), birth: w(BIRTH_ROOT) }, error: "ZeroRoot" },
	{
		name: "combined_path_depth_20",
		fn: "combinedPath",
		langs: ["ts"],
		args: { index: 0, depth: 19, siblings: siblings(...Array<bigint>(19).fill(1n)), side: 0, other: w(BIRTH_ROOT) },
		error: "DepthOutOfRange",
	},
	{
		name: "combined_path_side_2",
		fn: "combinedPath",
		langs: ["ts"],
		args: { index: 0, depth: 1, siblings: siblings(POOL_SIBLING), side: 2, other: w(BIRTH_ROOT) },
		error: "SideOutOfRange",
	},
	{
		name: "combined_path_birth_side_pool_zero",
		fn: "combinedPath",
		langs: ["ts"],
		args: { index: 0, depth: 1, siblings: siblings(POOL_SIBLING), side: 1, other: w(0n) },
		error: "ZeroRoot",
	},
	...(
		[
			["s1_short", { payload: S1_PAYLOAD.slice(0, 16).map(w) }],
			["s1_link_half_2_128", s1Payload({ 0: H128 })],
			["s1_kind_zero", s1Payload({ 3: 0n })],
			["s1_kind_four", s1Payload({ 3: 4n })],
			["s1_key_zero", s1Payload({ 4: 0n, 5: 0n, 6: 0n, 7: 0n })],
			["s1_key_half_2_128", s1Payload({ 6: H128 })],
			["s1_index_2_64", s1Payload({ 8: 1n << 64n })],
			["s1_r_half_2_128", s1Payload({ 9: H128 })],
			["s1_v_256", s1Payload({ 13: 256n })],
			["s1_no_required_nullifier", { payload: [...S1_PAYLOAD.slice(0, 14), 0n, 1n, 2n, 0n].map(w) }],
			["s1_nullifiers_65", s1Payload({ 14: 65n })],
			["s1_trailing_field", s1Payload({}, [0n])],
			["s1_nullifiers_u32_max", s1Payload({ 14: (1n << 32n) - 1n })],
		] as const
	).map(([name, args]): Rejection => ({ name, fn: "decodeValidityPayload", langs: TS_NR, args, error: "DaMalformed" })),
]
