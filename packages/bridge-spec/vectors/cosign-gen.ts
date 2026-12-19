/**
 * Writes `vectors/cosign-v2.json`, the exit co-signature vectors, or with `--check` exits 1 unless the
 * file already equals what it would write. Row `i` of a section draws from `sha256(seed ‖ be32(j))`,
 * `seed = sha256("pp.bridge.vectors.cosign.v2." ‖ section ‖ be32(i))`; signatures are viem's RFC 6979, low-s.
 * The signing keys stay out of the file: a reader checks each signature by recovering its signer.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { sha256 } from "@noble/hashes/sha2"
import type { Address, Hex } from "viem"
import { privateKeyToAddress, sign } from "viem/accounts"
import {
	COSIGN_EXIT_V2,
	COSIGN_EXIT_V2_ASCII,
	cosignExitDigestV2,
	cosignExitPreimageV2,
	exitIdOf,
	l2ToL1MessageHash,
	MAX_L2_TO_L1_MSGS_PER_TX,
} from "../src/cosign"
import { exitContentV1, ragequitContentV1 } from "../src/encode"
import { BN254_P, bytesToBigInt, concat, toHex, U128_MAX, U160_LIMIT, word } from "../src/fields"

const JSON_PATH = fileURLToPath(new URL("./cosign-v2.json", import.meta.url))
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const SEEDED = { exitIds: 10, cases: 12 }

const h32 = (v: bigint): Hex => `0x${v.toString(16).padStart(64, "0")}`
const h20 = (v: bigint): Address => `0x${v.toString(16).padStart(40, "0")}`

function draws(section: keyof typeof SEEDED, i: number) {
	const prefix = new TextEncoder().encode(`pp.bridge.vectors.cosign.v2.${section}`)
	const seed = sha256(concat([prefix, word(BigInt(i))]))
	let j = 0
	const next = () => bytesToBigInt(sha256(concat([seed, word(BigInt(j++))])))
	return {
		below: (limit: bigint) => next() % limit,
		nonZeroBelow: (limit: bigint) => (next() % (limit - 1n)) + 1n,
	}
}

type Row = {
	kind: "exit" | "ragequit"
	payee: Address
	amount: bigint
	label: bigint
	hub: bigint
	rollupVersion: bigint
	portal: bigint
	chainId: bigint
	teeRegistry: bigint
	archiveRoot: bigint
	l2TxHash: bigint
	indexInTx: number
	privateKey: bigint
}

/**
 * Edge rows: the smallest words, then large ones: words the SDK reads as fields at p − 1, the archive root
 * at 2²⁵⁶ − 1, the tx hash at p − 1 and the last message index of a tx.
 */
const EDGES: Row[] = [
	{
		kind: "exit",
		payee: h20(1n),
		amount: 1n,
		label: 0n,
		hub: 1n,
		rollupVersion: 0n,
		portal: 1n,
		chainId: 31337n,
		teeRegistry: 1n,
		archiveRoot: 1n,
		l2TxHash: 0n,
		indexInTx: 0,
		privateKey: 1n,
	},
	{
		kind: "ragequit",
		payee: h20(U160_LIMIT - 1n),
		amount: U128_MAX,
		label: BN254_P - 1n,
		hub: BN254_P - 1n,
		rollupVersion: BN254_P - 1n,
		portal: U160_LIMIT - 1n,
		chainId: 1n,
		teeRegistry: U160_LIMIT - 1n,
		archiveRoot: (1n << 256n) - 1n,
		l2TxHash: BN254_P - 1n,
		indexInTx: MAX_L2_TO_L1_MSGS_PER_TX - 1,
		privateKey: SECP256K1_N - 1n,
	},
]

function seededRow(i: number): Row {
	const d = draws("cases", i)
	return {
		kind: i % 2 === 0 ? "exit" : "ragequit",
		payee: h20(d.nonZeroBelow(U160_LIMIT)),
		amount: d.nonZeroBelow(U128_MAX + 1n),
		label: i % 2 === 0 ? 0n : d.nonZeroBelow(BN254_P),
		hub: d.below(BN254_P),
		rollupVersion: d.below(1n << 32n),
		portal: d.nonZeroBelow(U160_LIMIT),
		chainId: [1n, 11155111n, 31337n][i % 3] as bigint,
		teeRegistry: d.nonZeroBelow(U160_LIMIT),
		archiveRoot: d.nonZeroBelow(BN254_P),
		l2TxHash: d.below(BN254_P),
		indexInTx: Number(d.below(BigInt(MAX_L2_TO_L1_MSGS_PER_TX))),
		privateKey: d.nonZeroBelow(SECP256K1_N),
	}
}

async function render(r: Row) {
	const content =
		r.kind === "exit"
			? exitContentV1({ payee: r.payee, amount: r.amount })
			: ragequitContentV1({ payee: r.payee, amount: r.amount, label: r.label })
	const message = { hub: h32(r.hub), rollupVersion: r.rollupVersion, portal: h20(r.portal), chainId: r.chainId, content }
	const messageHash = l2ToL1MessageHash(message)
	const exitId = exitIdOf(h32(r.l2TxHash), r.indexInTx)
	const cosign = { teeRegistry: h20(r.teeRegistry), archiveRoot: h32(r.archiveRoot), messageHash, exitId }
	const digest = cosignExitDigestV2(cosign)
	const privateKey = h32(r.privateKey)
	return {
		kind: r.kind,
		payee: r.payee,
		amount: h32(r.amount),
		label: h32(r.label),
		content: h32(content),
		hub: message.hub,
		rollupVersion: h32(r.rollupVersion),
		portal: message.portal,
		chainId: h32(r.chainId),
		messageHash,
		teeRegistry: cosign.teeRegistry,
		archiveRoot: cosign.archiveRoot,
		l2TxHash: h32(r.l2TxHash),
		indexInTx: r.indexInTx,
		exitId,
		preimage: toHex(cosignExitPreimageV2(cosign)),
		digest,
		signer: privateKeyToAddress(privateKey),
		signature: await sign({ hash: digest, privateKey, to: "hex" }),
	}
}

/** The tx hash at 0 and at p − 1, each message index, then seeded rows. */
function exitIdRows() {
	const edges: [bigint, number][] = [
		[0n, 0],
		[BN254_P - 1n, MAX_L2_TO_L1_MSGS_PER_TX - 1],
		...Array.from({ length: MAX_L2_TO_L1_MSGS_PER_TX }, (_, i): [bigint, number] => [1n, i]),
	]
	const seeded = Array.from({ length: SEEDED.exitIds }, (_, i): [bigint, number] => {
		const d = draws("exitIds", i)
		return [d.below(BN254_P), Number(d.below(BigInt(MAX_L2_TO_L1_MSGS_PER_TX)))]
	})
	return [...edges, ...seeded].map(([hash, indexInTx]) => ({ l2TxHash: h32(hash), indexInTx, exitId: exitIdOf(h32(hash), indexInTx) }))
}

const VALID = { teeRegistry: h20(1n), archiveRoot: h32(1n), messageHash: h32(2n), exitId: h32(3n) }

/** Inputs every implementation must refuse, each with the error code the reference throws. */
const REJECTIONS = [
	{ fn: "exitIdOf", input: { l2TxHash: h32(BN254_P), indexInTx: 0 }, error: "FieldOutOfRange" },
	{ fn: "exitIdOf", input: { l2TxHash: h32(1n), indexInTx: MAX_L2_TO_L1_MSGS_PER_TX }, error: "IndexOutOfRange" },
	{ fn: "exitIdOf", input: { l2TxHash: h32(1n), indexInTx: -1 }, error: "IndexOutOfRange" },
	{ fn: "exitIdOf", input: { l2TxHash: "0x01", indexInTx: 0 }, error: "FieldOutOfRange" },
	{ fn: "cosignExitDigestV2", input: { ...VALID, archiveRoot: h32(0n) }, error: "ZeroRoot" },
	{ fn: "cosignExitDigestV2", input: { ...VALID, teeRegistry: h20(0n) }, error: "InvalidAddress" },
	{ fn: "cosignExitDigestV2", input: { ...VALID, exitId: "0x03" }, error: "FieldOutOfRange" },
]

async function build(): Promise<string> {
	const rows = [...EDGES, ...Array.from({ length: SEEDED.cases }, (_, i) => seededRow(i))]
	const cases = await Promise.all(rows.map(render))
	const exitIds = exitIdRows()
	const body = {
		version: 2,
		tag: { ascii: COSIGN_EXIT_V2_ASCII, value: COSIGN_EXIT_V2 },
		exitIds,
		cases,
		rejections: REJECTIONS,
		counts: { exitIds: exitIds.length, cases: cases.length, rejections: REJECTIONS.length },
	}
	return `${JSON.stringify(body, null, "\t")}\n`
}

const text = await build()
if (!process.argv.includes("--check")) {
	writeFileSync(JSON_PATH, text)
} else if (readFileSync(JSON_PATH, "utf8") !== text) {
	console.error(`stale: ${JSON_PATH} (run \`bun run --cwd packages/bridge-spec vectors:cosign\`)`)
	process.exit(1)
}
