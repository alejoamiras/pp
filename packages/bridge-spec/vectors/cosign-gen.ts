/**
 * Writes `vectors/cosign-v1.json`, the exit co-signature vectors, or with `--check` exits 1 unless the
 * file already equals what it would write. Case `i` draws from
 * `sha256(seed ‖ be32(j))`, `seed = sha256("pp.bridge.vectors.cosign.v1" ‖ be32(i))`; signatures are viem's RFC 6979, low-s.
 * The signing keys stay out of the file: a reader checks each signature by recovering its signer.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { sha256 } from "@noble/hashes/sha2"
import type { Address, Hex } from "viem"
import { privateKeyToAddress, sign } from "viem/accounts"
import {
	COSIGN_EXIT_V1,
	COSIGN_EXIT_V1_ASCII,
	cosignExitDigestV1,
	cosignExitPreimageV1,
	l2ToL1MessageHash,
	outboxLeafId,
} from "../src/cosign"
import { exitContentV1, ragequitContentV1 } from "../src/encode"
import { BN254_P, bytesToBigInt, concat, toHex, U128_MAX, U160_LIMIT, word } from "../src/fields"

const JSON_PATH = fileURLToPath(new URL("./cosign-v1.json", import.meta.url))
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const PREFIX = new TextEncoder().encode("pp.bridge.vectors.cosign.v1")
const SEEDED = 12

const h32 = (v: bigint): Hex => `0x${v.toString(16).padStart(64, "0")}`
const h20 = (v: bigint): Address => `0x${v.toString(16).padStart(40, "0")}`

function draws(i: number) {
	const seed = sha256(concat([PREFIX, word(BigInt(i))]))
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
	epoch: bigint
	pathLength: number
	leafIndex: bigint
	privateKey: bigint
}

/**
 * Edge rows: the smallest words, then large ones: words the SDK reads as fields at p − 1, the archive root
 * at 2²⁵⁶ − 1, the epoch at 2⁶⁴ − 1, the last leaf of a 39-deep path.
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
		epoch: 0n,
		pathLength: 0,
		leafIndex: 0n,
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
		epoch: (1n << 64n) - 1n,
		pathLength: 39,
		leafIndex: (1n << 39n) - 1n,
		privateKey: SECP256K1_N - 1n,
	},
]

function seededRow(i: number): Row {
	const d = draws(i)
	const pathLength = Number(d.below(40n))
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
		epoch: d.below(1n << 32n),
		pathLength,
		leafIndex: d.below(1n << BigInt(pathLength)),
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
	const leafId = outboxLeafId(r.pathLength, r.leafIndex)
	const cosign = { teeRegistry: h20(r.teeRegistry), archiveRoot: h32(r.archiveRoot), messageHash, epoch: r.epoch, leafId }
	const digest = cosignExitDigestV1(cosign)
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
		epoch: h32(r.epoch),
		pathLength: r.pathLength,
		leafIndex: h32(r.leafIndex),
		leafId: h32(leafId),
		preimage: toHex(cosignExitPreimageV1(cosign)),
		digest,
		signer: privateKeyToAddress(privateKey),
		signature: await sign({ hash: digest, privateKey, to: "hex" }),
	}
}

async function build(): Promise<string> {
	const rows = [...EDGES, ...Array.from({ length: SEEDED }, (_, i) => seededRow(i))]
	const cases = await Promise.all(rows.map(render))
	const body = { version: 1, tag: { ascii: COSIGN_EXIT_V1_ASCII, value: COSIGN_EXIT_V1 }, cases, counts: { cases: cases.length } }
	return `${JSON.stringify(body, null, "\t")}\n`
}

const text = await build()
if (!process.argv.includes("--check")) {
	writeFileSync(JSON_PATH, text)
} else if (readFileSync(JSON_PATH, "utf8") !== text) {
	console.error(`stale: ${JSON_PATH} (run \`bun run --cwd packages/bridge-spec vectors:cosign\`)`)
	process.exit(1)
}
