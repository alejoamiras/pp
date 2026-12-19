/**
 * Writes `vectors/asp-record-v1.json`, the ASP record signature vectors, or with `--check` exits 1 unless the file
 * already equals what it would write. Seeded row `i` draws from `sha256(seed ‖ be32(j))`,
 * `seed = sha256("pp.bridge.vectors.asp-record.v1." ‖ be32(i))`; signatures are viem's RFC 6979, low-s. The signing
 * keys stay out of the file: a reader checks each signature by recovering its signer.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { sha256 } from "@noble/hashes/sha2"
import type { Hex } from "viem"
import { privateKeyToAddress, sign } from "viem/accounts"
import {
	ASP_RECORD_V1,
	ASP_RECORD_V1_ASCII,
	type AspRecordBindingV1,
	type AspRecordV1,
	aspRecordDigestV1,
	aspRecordPreimageV1,
} from "../src/aztec/asp-record"
import { BN254_P, bytesToBigInt, concat, toHex, word } from "../src/fields"
import { aspLeaf } from "../src/hash"
import { buildLeanImt, combineRoots } from "../src/lean-imt"

const JSON_PATH = fileURLToPath(new URL("./asp-record-v1.json", import.meta.url))
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const U64_MAX = (1n << 64n) - 1n
const U256_MAX = (1n << 256n) - 1n
const SEEDED = 3

const h32 = (v: bigint): Hex => `0x${v.toString(16).padStart(64, "0")}`

type Row = { binding: AspRecordBindingV1; record: AspRecordV1; signedAt: bigint; privateKey: bigint }

function draws(i: number) {
	const seed = sha256(concat([new TextEncoder().encode("pp.bridge.vectors.asp-record.v1."), word(BigInt(i))]))
	let j = 0
	const next = () => bytesToBigInt(sha256(concat([seed, word(BigInt(j++))])))
	return { below: (limit: bigint) => next() % limit, nonZeroBelow: (limit: bigint) => (next() % (limit - 1n)) + 1n }
}

/** A record as a poster builds it: real trees, `root` their combined root, a live prior; times within the lag. */
function seeded(i: number): Row {
	const d = draws(i)
	const leaves = (n: number) => Array.from({ length: n }, () => aspLeaf(d.nonZeroBelow(BN254_P)))
	const poolRoot = buildLeanImt(leaves(1 + Number(d.below(5n)))).root
	const birthRoot = i === 0 ? 0n : buildLeanImt(leaves(1 + Number(d.below(3n)))).root
	const rootTime = 1_700_000_000n + d.below(100_000_000n)
	return {
		binding: { chainId: d.nonZeroBelow(1n << 53n), rollupVersion: d.below(1n << 32n), registry: h32(d.nonZeroBelow(BN254_P)) },
		record: {
			sequence: d.below(1n << 20n),
			poolRoot,
			birthRoot,
			l1Block: d.below(1n << 30n),
			rootTime,
			root: combineRoots(poolRoot, birthRoot),
			priorRoot: i === 1 ? 0n : combineRoots(buildLeanImt(leaves(1)).root, 0n),
		},
		signedAt: rootTime + d.below(1801n),
		privateKey: d.nonZeroBelow(SECP256K1_N),
	}
}

/** The smallest words, then the largest: the range ends each word takes. */
const EDGES: Row[] = [
	{
		binding: { chainId: 1n, rollupVersion: 0n, registry: h32(1n) },
		record: { sequence: 0n, poolRoot: 1n, birthRoot: 0n, l1Block: 0n, rootTime: 0n, root: 1n, priorRoot: 0n },
		signedAt: 0n,
		privateKey: 1n,
	},
	{
		binding: { chainId: U256_MAX, rollupVersion: U256_MAX, registry: h32(BN254_P - 1n) },
		record: {
			sequence: U64_MAX,
			poolRoot: BN254_P - 1n,
			birthRoot: BN254_P - 1n,
			l1Block: U64_MAX,
			rootTime: U64_MAX,
			root: BN254_P - 1n,
			priorRoot: BN254_P - 1n,
		},
		signedAt: U64_MAX,
		privateKey: SECP256K1_N - 1n,
	},
]

const words = (r: Pick<Row, "binding" | "record" | "signedAt">) => ({
	chainId: r.binding.chainId.toString(),
	rollupVersion: r.binding.rollupVersion.toString(),
	registry: r.binding.registry,
	...Object.fromEntries(Object.entries(r.record).map(([k, v]) => [k, v.toString()])),
	signedAt: r.signedAt.toString(),
})

async function caseOf(r: Row) {
	const digest = aspRecordDigestV1(r.binding, r.record, r.signedAt)
	const privateKey = h32(r.privateKey)
	return {
		...words(r),
		preimage: toHex(aspRecordPreimageV1(r.binding, r.record, r.signedAt)),
		digest,
		signer: privateKeyToAddress(privateKey).toLowerCase(),
		signature: await sign({ hash: digest, privateKey, to: "hex" }),
	}
}

/** One word past its range per row, from the smallest valid record: each bound of each word that has one. */
function rejections() {
	const base = EDGES[0] as Row
	const p = BN254_P
	const bad: [string, string, string, Partial<AspRecordBindingV1>, Partial<AspRecordV1>, bigint?][] = [
		["a zero chain id", "chainId", "FieldOutOfRange", { chainId: 0n }, {}],
		["a chain id past uint256", "chainId", "FieldOutOfRange", { chainId: U256_MAX + 1n }, {}],
		["a rollup version past uint256", "rollupVersion", "FieldOutOfRange", { rollupVersion: U256_MAX + 1n }, {}],
		["a zero registry", "registry", "InvalidAddress", { registry: h32(0n) }, {}],
		["a registry at p", "registry", "FieldOutOfRange", { registry: h32(p) }, {}],
		["a sequence past u64", "sequence", "FieldOutOfRange", {}, { sequence: U64_MAX + 1n }],
		["a zero pool root", "poolRoot", "ZeroRoot", {}, { poolRoot: 0n }],
		["a pool root at p", "poolRoot", "FieldOutOfRange", {}, { poolRoot: p }],
		["a birth root at p", "birthRoot", "FieldOutOfRange", {}, { birthRoot: p }],
		["an L1 block past u64", "l1Block", "FieldOutOfRange", {}, { l1Block: U64_MAX + 1n }],
		["a root time past u64", "rootTime", "FieldOutOfRange", {}, { rootTime: U64_MAX + 1n }],
		["a zero root", "root", "ZeroRoot", {}, { root: 0n }],
		["a root at p", "root", "FieldOutOfRange", {}, { root: p }],
		["a prior root at p", "priorRoot", "FieldOutOfRange", {}, { priorRoot: p }],
		["a signing time past u64", "signedAt", "FieldOutOfRange", {}, {}, U64_MAX + 1n],
	]
	return bad.map(([why, field, code, binding, record, signedAt]) => ({
		why,
		field,
		code,
		input: words({
			binding: { ...base.binding, ...binding },
			record: { ...base.record, ...record },
			signedAt: signedAt ?? base.signedAt,
		}),
	}))
}

const rows = [...EDGES, ...Array.from({ length: SEEDED + 1 }, (_, i) => seeded(i))]
const out = `${JSON.stringify({ tag: ASP_RECORD_V1, ascii: ASP_RECORD_V1_ASCII, cases: await Promise.all(rows.map(caseOf)), rejections: rejections() }, null, "\t")}\n`
if (process.argv.includes("--check")) {
	if (readFileSync(JSON_PATH, "utf8") !== out) {
		console.error("vectors/asp-record-v1.json is stale: run bun vectors/asp-record-gen.ts")
		process.exit(1)
	}
} else writeFileSync(JSON_PATH, out)
