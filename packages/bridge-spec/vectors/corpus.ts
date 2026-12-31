/**
 * The v1 vector corpus, computed by the TS reference. `gen.ts` renders it twice (v1.json and the
 * keystone's vectors_v1.nr); the suites check Solidity and Noir against those files, never each other.
 */
import { MAX_NOTE_HASHES_PER_TX } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import { sha256 } from "@noble/hashes/sha2"
import {
	type Address,
	getAddress,
	type Hex,
	hashTypedData,
	hexToBytes,
	parseSignature,
	serializeCompactSignature,
	signatureToCompactSignature,
} from "viem"
import { privateKeyToAccount, sign as signHash } from "viem/accounts"
import {
	encodeValidityPayloadV1,
	VALIDITY_FIELDS_PER_LOG,
	validityLogsV1,
	validityPayloadHashV1,
	validitySiloedTagV1,
} from "../src/aztec/da"
import { type LinkCore, linkHashV1, linkPreimageV1 } from "../src/aztec/link"
import { registerSecretHash, registerSignerContent, registerSignerLeaf, registerSignerPreimage } from "../src/aztec/register-signer"
import { VALIDITY_V1, type ValidityBodyV1, validityDigestV1, validityPreimageV1 } from "../src/aztec/validity"
import {
	birthId,
	birthLabel,
	birthNullifier,
	requestCompletion,
	requestEphemeralNullifier,
	requestKeyHash,
	requestLabel,
	requestNullifier,
	requestSealedValidity,
	requestSecret,
	requestValidity,
	siloedBirthNullifier,
	siloedRequestCompletion,
	siloedRequestEphemeralNullifier,
	siloedRequestNullifier,
	siloedRequestSealedValidity,
	siloedRequestValidity,
} from "../src/birth"
import {
	completedNoteHash,
	messageNullifier,
	noteCompletionLogTag,
	noteHashNonce,
	noteNullifier,
	siloedNoteHash,
	siloedNullifier,
	siloedPrivateLogTag,
	uniqueNoteHash,
} from "../src/aztec/notes"
import { bridgeKeysTypedData } from "../src/bridge-keys"
import { deriveClaimKey, deriveClaimSalt } from "../src/claim"
import { SPEND_WINDOW } from "../src/spend-window"
import { deriveTokenClaimSecret, tokenClaimSecretHash } from "../src/claim-secret"
import { bridgeContentPreimageV1, bridgeDataV1, exitContentPreimageV1, ragequitContentPreimageV1, sha256ToField } from "../src/encode"
import { BN254_P, bytesToBigInt, concat, toHex, U128_MAX, U160_LIMIT, word } from "../src/fields"
import { aspLeaf, changeCommitment, circomPoseidon1, circomPoseidon2 } from "../src/hash"
import {
	BIRTH_SIDE,
	buildLeanImt,
	combinedPath,
	combineRoots,
	type LabelPath,
	leanImtRoot,
	MAX_DEPTH,
	MAX_SUBTREE_DEPTH,
	POOL_SIDE,
	type Side,
} from "../src/lean-imt"
import { noteCommitment as commit } from "../src/note-commitment"
import { TAG_STRINGS, TAGS } from "../src/tags"
import { REJECTIONS, type Rejection } from "./rejections"
import { SPIKE } from "./spike"

export const P = BN254_P
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

export const h32 = (v: bigint): Hex => `0x${v.toString(16).padStart(64, "0")}`
export const addr = (v: bigint): Hex => `0x${v.toString(16).padStart(40, "0")}`

const utf8 = (s: string) => new TextEncoder().encode(s)
const PREFIX = utf8("pp.bridge.vectors.v1")

/**
 * Case `i` of `section`: `seed = sha256("pp.bridge.vectors.v1" ‖ fresh ‖ section ‖ be32(i))`, then
 * `sha256(seed ‖ be32(j))` per draw. `fresh` is empty for the committed corpus, else a decimal seed,
 * which cannot run into a section name because those start with a letter.
 */
export function seeded(section: string, i: number, fresh = "") {
	const seed = sha256(concat([PREFIX, utf8(fresh), utf8(section), word(BigInt(i))]))
	let j = 0
	const bytes = () => sha256(concat([seed, word(BigInt(j++))]))
	const next = () => bytesToBigInt(bytes())
	return {
		bytes,
		field: () => next() % P,
		nonZeroField: () => (next() % (P - 1n)) + 1n,
		amount: () => (next() % U128_MAX) + 1n,
		payee: () => (next() % (U160_LIMIT - 1n)) + 1n,
		privateKey: () => h32((next() % (SECP256K1_N - 1n)) + 1n),
	}
}

const SEEDED = 64
const range = (n: number) => Array.from({ length: n }, (_, i) => i)

function tags() {
	return (Object.keys(TAGS) as (keyof typeof TAGS)[]).map((name) => ({ name, ascii: TAG_STRINGS[name], value: TAGS[name] }))
}

function data(fresh: string) {
	const inputs = [1n, P - 1n, ...range(SEEDED).map((i) => seeded("data", i, fresh).nonZeroField())]
	return inputs.map((s) => ({ secretHash: h32(s), data: bridgeDataV1(h32(s)) }))
}

function bridgeIn(fresh: string) {
	const b = seeded("in.base", 0, fresh)
	const base = { nullifier: b.field(), changeCommitment: b.field(), amount: b.amount() }
	const edges = [
		...[1n, 1n << 64n, U128_MAX].map((amount) => ({ ...base, amount })),
		...[0n, 1n, P - 1n].map((nullifier) => ({ ...base, nullifier })),
		...[0n, 1n, P - 1n].map((changeCommitment) => ({ ...base, changeCommitment })),
	]
	const cases = [
		...edges,
		...range(SEEDED).map((i) => {
			const s = seeded("in", i, fresh)
			return { nullifier: s.field(), changeCommitment: s.field(), amount: s.amount() }
		}),
	]
	return cases.map((c) => {
		const preimage = bridgeContentPreimageV1(c)
		const fields = { nullifier: h32(c.nullifier), changeCommitment: h32(c.changeCommitment), amount: h32(c.amount) }
		return { ...fields, preimage: toHex(preimage), content: h32(sha256ToField(preimage)) }
	})
}

function exitCases(section: "out" | "ragequit", fresh: string) {
	const b = seeded(`${section}.base`, 0, fresh)
	const base = { payee: b.payee(), amount: b.amount(), label: b.nonZeroField() }
	const edges = [
		...[1n, 1n << 64n, U128_MAX].map((amount) => ({ ...base, amount })),
		...[1n, U160_LIMIT - 1n].map((payee) => ({ ...base, payee })),
		...(section === "ragequit" ? [1n, P - 1n].map((label) => ({ ...base, label })) : []),
	]
	const seededCases = range(SEEDED).map((i) => {
		const s = seeded(section, i, fresh)
		return { payee: s.payee(), amount: s.amount(), label: s.nonZeroField() }
	})
	return [...edges, ...seededCases]
}

function out(fresh: string) {
	return exitCases("out", fresh).map(({ payee, amount }) => {
		const preimage = exitContentPreimageV1({ payee: addr(payee), amount })
		return { payee: addr(payee), amount: h32(amount), preimage: toHex(preimage), content: h32(sha256ToField(preimage)) }
	})
}

function ragequit(fresh: string) {
	return exitCases("ragequit", fresh).map(({ payee, amount, label }) => {
		const preimage = ragequitContentPreimageV1({ payee: addr(payee), amount, label })
		const fields = { payee: addr(payee), amount: h32(amount), label: h32(label) }
		return { ...fields, preimage: toHex(preimage), content: h32(sha256ToField(preimage)) }
	})
}

function poseidon(fresh: string) {
	const draws = (section: string, n: number) =>
		range(16).map((i) => {
			const s = seeded(section, i, fresh)
			return range(n).map(() => s.field())
		})
	const hash1 = [...SPIKE.hash1.map((e) => [BigInt(e.x)]), ...draws("hash1", 1)].map(([x]) => ({
		x: h32(x as bigint),
		out: h32(circomPoseidon1(x as bigint)),
	}))
	const hash2 = [...SPIKE.hash2.map((e) => [BigInt(e.a), BigInt(e.b)]), ...draws("hash2", 2)].map(([a, b]) => ({
		a: h32(a as bigint),
		b: h32(b as bigint),
		out: h32(circomPoseidon2(a as bigint, b as bigint)),
	}))
	const pool = [BigInt(SPIKE.pool.precommitment), BigInt(SPIKE.pool.label)]
	const commitment = [pool, ...draws("commitment", 2)].map(([pre, label]) => ({
		precommitment: h32(pre as bigint),
		label: h32(label as bigint),
		commitment: h32(changeCommitment(pre as bigint, label as bigint)),
	}))
	const aspLeafCases = [[BigInt(SPIKE.pool.label)], ...draws("aspLeaf", 1)].map(([label]) => ({
		label: h32(label as bigint),
		leaf: h32(aspLeaf(label as bigint)),
	}))
	return { hash1, hash2, commitment, aspLeaf: aspLeafCases }
}

type PathCase = { name: string; label: Hex; leaf: Hex; root: Hex; index: number; depth: number; siblings: Hex[] }

function treeCases(size: number, leafIndices: readonly number[], fresh: string): PathCase[] {
	const labels = range(size).map((i) => seeded(`leanImt.${size}`, i, fresh).nonZeroField())
	const tree = buildLeanImt(labels.map(aspLeaf))
	return leafIndices.map((i) => {
		const path = tree.path(i)
		const label = labels[i] as bigint
		const fields = { label: h32(label), leaf: h32(aspLeaf(label)), root: h32(tree.root) }
		return { name: `tree${size}_leaf${i}`, ...fields, index: path.index, depth: path.depth, siblings: path.siblings.map(h32) }
	})
}

function leanImt(fresh: string): PathCase[] {
	const spike = SPIKE.memberships.map((m) => {
		const siblings = [...m.siblings.map((s) => BigInt(s)), ...Array<bigint>(MAX_DEPTH - m.siblings.length).fill(0n)]
		const label = BigInt(m.label)
		const fields = { label: h32(label), leaf: h32(aspLeaf(label)), root: h32(BigInt(m.root)) }
		return { name: `spike_${m.name}`, ...fields, index: m.index, depth: m.depth, siblings: siblings.map(h32) }
	})
	const full = [1, 2, 3, 4, 5, 7].flatMap((size) => treeCases(size, range(size), fresh))
	return [...full, ...treeCases(11, [3, 10], fresh), ...spike]
}

type CombinedCase = PathCase & { poolRoot: Hex; birthRoot: Hex; side: Side }

/** A label in one subtree, proven against the registry's root over both. */
function combinedCase(name: string, label: bigint, sub: LabelPath, side: Side, poolRoot: bigint, birthRoot: bigint): CombinedCase {
	const path = combinedPath(sub, side, side === POOL_SIDE ? birthRoot : poolRoot)
	const fields = { label: h32(label), leaf: h32(aspLeaf(label)), root: h32(combineRoots(poolRoot, birthRoot)) }
	const roots = { poolRoot: h32(poolRoot), birthRoot: h32(birthRoot), side }
	return { name, ...fields, ...roots, index: path.index, depth: path.depth, siblings: path.siblings.map(h32) }
}

function combinedRoot(fresh: string): CombinedCase[] {
	const labels = (tree: string, n: number) => range(n).map((i) => seeded(`combinedRoot.${tree}`, i, fresh).nonZeroField())
	const [poolLabels, birthLabels, soloLabels] = [labels("pool", 5), labels("birth", 3), labels("solo", 1)]
	const [pool, birth, solo] = [poolLabels, birthLabels, soloLabels].map((l) => buildLeanImt(l.map(aspLeaf)))
	if (!pool || !birth || !solo) throw new Error("unreachable")
	const at = (l: bigint[], i: number) => l[i] as bigint
	// The deepest subtree path, synthetic: membership needs the path, not the 2^17 leaves behind it.
	const d = seeded("combinedRoot.deep", 0, fresh)
	const deepLabel = d.nonZeroField()
	const deepSub = { index: 0, depth: MAX_SUBTREE_DEPTH, siblings: [...range(MAX_SUBTREE_DEPTH).map(() => d.nonZeroField()), 0n] }
	const deepRoot = leanImtRoot(aspLeaf(deepLabel), deepSub)
	const fixed = [
		combinedCase("pool_side", at(poolLabels, 2), pool.path(2), POOL_SIDE, pool.root, birth.root),
		combinedCase("pool_side_promoted", at(poolLabels, 4), pool.path(4), POOL_SIDE, pool.root, birth.root),
		combinedCase("birth_side", at(birthLabels, 1), birth.path(1), BIRTH_SIDE, pool.root, birth.root),
		// Equal subtree roots: either top bit proves the same membership.
		combinedCase("equal_roots_pool_side", at(poolLabels, 0), pool.path(0), POOL_SIDE, pool.root, pool.root),
		combinedCase("equal_roots_birth_side", at(poolLabels, 0), pool.path(0), BIRTH_SIDE, pool.root, pool.root),
		// An empty birth list: the top level hashes a zero sibling.
		combinedCase("zero_top_sibling", at(poolLabels, 1), pool.path(1), POOL_SIDE, pool.root, 0n),
		combinedCase("one_leaf_pool", at(soloLabels, 0), solo.path(0), POOL_SIDE, solo.root, birth.root),
		combinedCase("depth_19", deepLabel, deepSub, POOL_SIDE, deepRoot, birth.root),
	]
	const drawn = range(8).map((i) => {
		const s = seeded("combinedRoot.drawn", i, fresh)
		const draw = (n: number) => Number(s.field() % BigInt(n))
		const poolSize = 1 + draw(9)
		const birthSize = draw(6)
		const p = range(poolSize).map(() => s.nonZeroField())
		const b = range(birthSize).map(() => s.nonZeroField())
		const [pt, bt] = [buildLeanImt(p.map(aspLeaf)), buildLeanImt(b.map(aspLeaf))]
		const side: Side = birthSize > 0 && draw(2) === 1 ? BIRTH_SIDE : POOL_SIDE
		const [list, tree] = side === POOL_SIDE ? [p, pt] : [b, bt]
		const leaf = draw(list.length)
		return combinedCase(`drawn_${i}`, at(list, leaf), tree.path(leaf), side, pt.root, bt.root)
	})
	return [...fixed, ...drawn]
}

/** A drawn deployment: a chain id below 2^32 and a nonzero portal. */
function drawnDeployment(s: ReturnType<typeof seeded>): { chainId: number; portal: Address } {
	return { chainId: Number(s.field() % 0xffffffffn) + 1, portal: getAddress(`0x${s.payee().toString(16).padStart(40, "0")}`) }
}

/** The bridge-keys payload's digest: chain ids 1 and 2^53 − 1, then drawn accounts and deployments. */
function bridgeKeys(fresh: string) {
	const s = seeded("bridgeKeys", 0, fresh)
	const edges = [1, Number.MAX_SAFE_INTEGER].map((chainId) => ({
		chainId,
		portal: getAddress(`0x${"ff".repeat(20)}`),
		account: privateKeyToAccount(s.privateKey()).address,
	}))
	const drawn = range(4).map((i) => {
		const d = seeded("bridgeKeys", i + 1, fresh)
		return { ...drawnDeployment(d), account: privateKeyToAccount(d.privateKey()).address }
	})
	return [...edges, ...drawn].map(({ chainId, portal, account }) => ({
		l1Address: account.toLowerCase() as Hex,
		chainId,
		portal: portal.toLowerCase() as Hex,
		digest: hashTypedData(bridgeKeysTypedData({ l1Address: account, chainId, portal })),
	}))
}

async function claimKey(fresh: string) {
	const sign = async (section: string, i: number) => {
		const s = seeded(section, i, fresh)
		const account = privateKeyToAccount(s.privateKey())
		const deployment = drawnDeployment(s)
		const signature = await account.signTypedData(bridgeKeysTypedData({ l1Address: account.address, ...deployment }))
		return { account, deployment, signature }
	}
	const first = await sign("claimKey", 0)
	const parsed = parseSignature(first.signature)
	const v01 = `${first.signature.slice(0, 130)}${(Number(parsed.v) - 27).toString(16).padStart(2, "0")}` as Hex
	const compact = serializeCompactSignature(signatureToCompactSignature(parsed))
	const forms = [first.signature, v01, compact].map((signature) => ({ ...first, signature }))
	const more = await Promise.all(range(4).map(async (i) => sign("claimKey", i + 1)))
	return [...forms, ...more].map(({ signature, account, deployment }) => ({
		signature,
		l1Address: account.address.toLowerCase() as Hex,
		chainId: deployment.chainId,
		portal: deployment.portal.toLowerCase() as Hex,
		key: toHex(deriveClaimKey(signature, account.address)),
	}))
}

function claimSalt(fresh: string) {
	const cases = range(8).map((i) => {
		const s = seeded("claimSalt", i, fresh)
		const spent = i === 0 ? 0n : i === 1 ? P - 1n : s.field()
		return { key: s.bytes(), spent }
	})
	return cases.map(({ key, spent }) => ({ key: toHex(key), spentCommitment: h32(spent), salt: h32(deriveClaimSalt(key, spent)) }))
}

async function claimSecretHash(fresh: string) {
	const keystone: [bigint, bigint][] = [
		[0n, 0n],
		[1n, 2n],
		[0x1234567890abcdefn, 0xdeadbeefn],
	]
	const more = range(5).map((i): [bigint, bigint] => {
		const s = seeded("claimSecretHash", i, fresh)
		return [s.field(), s.field()]
	})
	return Promise.all(
		[...keystone, ...more].map(async ([salt, recipient]) => {
			const r = AztecAddress.fromBigIntUnsafe(recipient)
			const secret = deriveTokenClaimSecret(new Fr(salt), r).toBigInt()
			const secretHash = (await tokenClaimSecretHash(new Fr(salt), r)).toBigInt()
			return { salt: h32(salt), recipient: h32(recipient), secret: h32(secret), secretHash: h32(secretHash) }
		}),
	)
}

async function birth(fresh: string) {
	const b = seeded("birth.base", 0, fresh)
	const base = { token: b.field(), owner: b.field(), amount: b.amount(), birthSecret: b.nonZeroField() }
	const edges = [
		{ ...base, amount: 1n },
		{ ...base, amount: U128_MAX },
		{ ...base, birthSecret: 1n },
		{ ...base, birthSecret: P - 1n },
	]
	const more = range(8).map((i) => {
		const s = seeded("birth", i, fresh)
		return { token: s.field(), owner: s.field(), amount: s.amount(), birthSecret: s.nonZeroField() }
	})
	return Promise.all(
		[...edges, ...more].map(async (c) => {
			const token = AztecAddress.fromBigIntUnsafe(c.token)
			const owner = AztecAddress.fromBigIntUnsafe(c.owner)
			const label = birthLabel({ token, owner, amount: c.amount, birthSecret: c.birthSecret })
			const nullifier = birthNullifier({ owner, birthSecret: c.birthSecret })
			const siloed = await siloedBirthNullifier({ token, owner, birthSecret: c.birthSecret })
			const id = birthId({ label, birthSecret: c.birthSecret })
			const inputs = { token: h32(c.token), owner: h32(c.owner), amount: h32(c.amount), birthSecret: h32(c.birthSecret) }
			return { ...inputs, label: h32(label), nullifier: h32(nullifier), siloedNullifier: h32(siloed), birthId: h32(id) }
		}),
	)
}

type RequestInputs = { token: bigint; birthSecret: bigint; key: bigint; commitment: bigint; intake: bigint }

async function requestRow(c: RequestInputs) {
	const [token, intake] = [AztecAddress.fromBigIntUnsafe(c.token), AztecAddress.fromBigIntUnsafe(c.intake)]
	const keyHash = requestKeyHash({ key: c.key })
	const at = { token, commitment: c.commitment }
	const inputs = {
		token: h32(c.token),
		birthSecret: h32(c.birthSecret),
		key: h32(c.key),
		commitment: h32(c.commitment),
		intake: h32(c.intake),
	}
	return {
		...inputs,
		label: h32(requestLabel({ token, birthSecret: c.birthSecret })),
		nullifier: h32(requestNullifier({ birthSecret: c.birthSecret })),
		siloedNullifier: h32(await siloedRequestNullifier({ token, birthSecret: c.birthSecret })),
		keyHash: h32(keyHash),
		validity: h32(requestValidity({ commitment: c.commitment, keyHash, intake })),
		siloedValidity: h32(await siloedRequestValidity({ ...at, keyHash, intake })),
		completion: h32(requestCompletion({ commitment: c.commitment })),
		siloedCompletion: h32(await siloedRequestCompletion(at)),
	}
}

async function request(fresh: string) {
	const draw = (s: ReturnType<typeof seeded>): RequestInputs => ({
		token: s.field(),
		birthSecret: s.nonZeroField(),
		key: s.nonZeroField(),
		commitment: s.field(),
		intake: s.field(),
	})
	const base = draw(seeded("request.base", 0, fresh))
	const edges = [
		{ ...base, birthSecret: 1n },
		{ ...base, birthSecret: P - 1n },
		{ ...base, key: 1n },
		{ ...base, key: P - 1n },
	]
	const more = range(8).map((i) => draw(seeded("request", i, fresh)))
	return Promise.all([...edges, ...more].map(requestRow))
}

type SealedInputs = { token: bigint; shared: bigint; key: bigint; commitment: bigint; intake: bigint; ephX: bigint }

async function sealedRequestRow(c: SealedInputs) {
	const [token, intake] = [AztecAddress.fromBigIntUnsafe(c.token), AztecAddress.fromBigIntUnsafe(c.intake)]
	const keyHash = requestKeyHash({ key: c.key })
	const secret = requestSecret({ shared: c.shared })
	const validity = { commitment: c.commitment, keyHash, intake, ephX: c.ephX }
	const inputs = {
		token: h32(c.token),
		shared: h32(c.shared),
		key: h32(c.key),
		commitment: h32(c.commitment),
		intake: h32(c.intake),
		ephX: h32(c.ephX),
	}
	return {
		...inputs,
		secret: h32(secret),
		label: h32(requestLabel({ token, birthSecret: secret })),
		keyHash: h32(keyHash),
		validity: h32(requestSealedValidity(validity)),
		siloedValidity: h32(await siloedRequestSealedValidity({ token, ...validity })),
		ephemeral: h32(requestEphemeralNullifier({ ephX: c.ephX })),
		siloedEphemeral: h32(await siloedRequestEphemeralNullifier({ token, ephX: c.ephX })),
	}
}

async function sealedRequest(fresh: string) {
	const draw = (s: ReturnType<typeof seeded>): SealedInputs => ({
		token: s.field(),
		shared: s.field(),
		key: s.nonZeroField(),
		commitment: s.field(),
		intake: s.field(),
		ephX: s.field(),
	})
	const base = draw(seeded("sealedRequest.base", 0, fresh))
	const edges = (["shared", "ephX"] as const).flatMap((k) => [0n, 1n, P - 1n].map((v) => ({ ...base, [k]: v })))
	const more = range(8).map((i) => draw(seeded("sealedRequest", i, fresh)))
	return Promise.all([...edges, ...more].map(sealedRequestRow))
}

type NoteInputs = { owner: bigint; label: bigint; randomness: bigint }

async function noteCommitment(fresh: string) {
	const draw = (s: ReturnType<typeof seeded>): NoteInputs => ({ owner: s.field(), label: s.field(), randomness: s.field() })
	const base = draw(seeded("noteCommitment.base", 0, fresh))
	const edges = (["owner", "label", "randomness"] as const).flatMap((k) => [0n, 1n, P - 1n].map((v) => ({ ...base, [k]: v })))
	const more = range(8).map((i) => draw(seeded("noteCommitment", i, fresh)))
	// Small fixed inputs, which the unit test pins as a known answer.
	const anchor = { owner: 50n, label: 7n, randomness: 42n }
	return Promise.all(
		[anchor, ...edges, ...more].map(async (c) => ({
			owner: h32(c.owner),
			label: h32(c.label),
			randomness: h32(c.randomness),
			commitment: h32(await commit(c)),
		})),
	)
}

type NoteHashInputs = NoteInputs & {
	storageSlot: bigint
	value: bigint
	contract: bigint
	firstNullifier: bigint
	noteIndex: number
	nhkApp: bigint
}

async function noteHashRow(c: NoteHashInputs) {
	const contract = AztecAddress.fromBigIntUnsafe(c.contract)
	const commitment = await commit(c)
	const noteHash = await completedNoteHash({ storageSlot: c.storageSlot, commitment, value: c.value })
	const siloed = await siloedNoteHash({ contract, noteHash })
	const nonce = await noteHashNonce({ firstNullifier: c.firstNullifier, noteIndex: c.noteIndex })
	const unique = await uniqueNoteHash({ noteNonce: nonce, siloedNoteHash: siloed })
	const nullifier = await noteNullifier({ uniqueNoteHash: unique, nhkApp: c.nhkApp })
	const inputs = {
		owner: h32(c.owner),
		label: h32(c.label),
		randomness: h32(c.randomness),
		storageSlot: h32(c.storageSlot),
		value: h32(c.value),
		contract: h32(c.contract),
		firstNullifier: h32(c.firstNullifier),
		noteIndex: c.noteIndex,
		nhkApp: h32(c.nhkApp),
	}
	return {
		...inputs,
		commitment: h32(commitment),
		noteHash: h32(noteHash),
		siloedNoteHash: h32(siloed),
		nonce: h32(nonce),
		uniqueNoteHash: h32(unique),
		nullifier: h32(nullifier),
		siloedNullifier: h32(await siloedNullifier({ contract, nullifier })),
		completionLogTag: h32(await noteCompletionLogTag({ commitment })),
	}
}

/** A labelled note from its commitment to its siloed nullifier; `noteCommitment` holds the first round's edges. */
async function noteHash(fresh: string) {
	const draw = (s: ReturnType<typeof seeded>): NoteHashInputs => ({
		owner: s.field(),
		label: s.field(),
		randomness: s.field(),
		storageSlot: s.field(),
		value: s.amount(),
		contract: s.field(),
		firstNullifier: s.field(),
		noteIndex: Number(s.field() % BigInt(MAX_NOTE_HASHES_PER_TX)),
		nhkApp: s.field(),
	})
	const base = draw(seeded("noteHash.base", 0, fresh))
	const edges = [
		...[0n, 1n, P - 1n].map((storageSlot) => ({ ...base, storageSlot })),
		...[0n, 1n, U128_MAX].map((value) => ({ ...base, value })),
		...[0, 1, MAX_NOTE_HASHES_PER_TX - 1].map((noteIndex) => ({ ...base, noteIndex })),
		...(["contract", "firstNullifier", "nhkApp"] as const).map((k) => ({ ...base, [k]: P - 1n })),
	]
	const more = range(5).map((i) => draw(seeded("noteHash", i, fresh)))
	// labelled_token's frozen note hash (owner 50, label 7, randomness 42, slot 13, value 17), which the unit test pins.
	const anchor = { owner: 50n, label: 7n, randomness: 42n, storageSlot: 13n, value: 17n, contract: 99n, firstNullifier: 5n }
	return Promise.all([{ ...anchor, noteIndex: 3, nhkApp: 11n }, ...edges, ...more].map(noteHashRow))
}

/** The nullifier consuming an L1→L2 message pushes, inner and siloed by the consuming contract. */
async function messageNullifierCases(fresh: string) {
	const draw = (s: ReturnType<typeof seeded>) => ({ messageHash: s.field(), secret: s.field(), contract: s.field() })
	const base = draw(seeded("messageNullifier.base", 0, fresh))
	const edges = [
		...(["messageHash", "secret"] as const).flatMap((k) => [0n, 1n, P - 1n].map((v) => ({ ...base, [k]: v }))),
		{ ...base, contract: P - 1n },
	]
	const more = range(6).map((i) => draw(seeded("messageNullifier", i, fresh)))
	// The registration message's public secret, 0.
	const anchor = { messageHash: 0x1234n, secret: 0n, contract: 99n }
	return Promise.all(
		[anchor, ...edges, ...more].map(async (c) => {
			const nullifier = await messageNullifier(c)
			const siloed = await siloedNullifier({ contract: AztecAddress.fromBigIntUnsafe(c.contract), nullifier })
			const inputs = { messageHash: h32(c.messageHash), secret: h32(c.secret), contract: h32(c.contract) }
			return { ...inputs, nullifier: h32(nullifier), siloedNullifier: h32(siloed) }
		}),
	)
}

/** A private log's first field: the tag the contract emitted, siloed by that contract. */
async function logTag(fresh: string) {
	const draw = (s: ReturnType<typeof seeded>) => ({ tag: s.field(), contract: s.field() })
	const base = draw(seeded("logTag.base", 0, fresh))
	const edges = (["tag", "contract"] as const).flatMap((k) => [0n, 1n, P - 1n].map((v) => ({ ...base, [k]: v })))
	const more = range(7).map((i) => draw(seeded("logTag", i, fresh)))
	return Promise.all(
		[{ tag: 7n, contract: 99n }, ...edges, ...more].map(async (c) => ({
			tag: h32(c.tag),
			contract: h32(c.contract),
			siloedTag: h32(await siloedPrivateLogTag({ contract: AztecAddress.fromBigIntUnsafe(c.contract), tag: c.tag })),
		})),
	)
}

const U256_MAX = (1n << 256n) - 1n
const ADDRESS_MAX = addr(U160_LIMIT - 1n)

const linkDraw = (s: ReturnType<typeof seeded>): LinkCore => ({
	chainId: s.nonZeroField(),
	rollupVersion: s.field(),
	teeRegistry: addr(s.payee()),
	teeL2Recipient: h32(s.nonZeroField()),
	hub: h32(s.nonZeroField()),
	token: h32(s.nonZeroField()),
	portal: addr(s.payee()),
})

const linkRow = (c: LinkCore) => ({
	chainId: h32(c.chainId),
	rollupVersion: h32(c.rollupVersion),
	teeRegistry: c.teeRegistry,
	teeL2Recipient: c.teeL2Recipient,
	hub: c.hub,
	token: c.token,
	portal: c.portal,
	preimage: toHex(linkPreimageV1(c)),
	linkHash: linkHashV1(c),
})

/** Links whose chain id and rollup version are field elements, as an Aztec reader holds them: Noir reads every row. */
function linkCases(fresh: string) {
	const base = linkDraw(seeded("linkHash.base", 0, fresh))
	const anchor: LinkCore = {
		chainId: 31337n,
		rollupVersion: 1n,
		teeRegistry: addr(1n),
		teeL2Recipient: h32(2n),
		hub: h32(3n),
		token: h32(4n),
		portal: addr(5n),
	}
	const edges: Partial<LinkCore>[] = [
		{ chainId: 1n },
		{ chainId: P - 1n },
		{ rollupVersion: 0n },
		{ rollupVersion: P - 1n },
		{ teeRegistry: ADDRESS_MAX },
		{ teeL2Recipient: h32(1n) },
		{ teeL2Recipient: h32(P - 1n) },
		{ hub: h32(P - 1n) },
		{ token: h32(P - 1n) },
		{ portal: ADDRESS_MAX },
	]
	const more = range(5).map((i) => linkDraw(seeded("linkHash", i, fresh)))
	return [anchor, ...edges.map((e) => ({ ...base, ...e })), ...more].map(linkRow)
}

/** Links with a chain id or rollup version past the field, which L1 allows and only TS reads. */
function linkWideCases(fresh: string) {
	const base = linkDraw(seeded("linkHashWide.base", 0, fresh))
	const edges: Partial<LinkCore>[] = [{ chainId: P }, { chainId: U256_MAX }, { rollupVersion: P }, { rollupVersion: U256_MAX }]
	return edges.map((e) => linkRow({ ...base, ...e }))
}

type ValidityDraw = ValidityBodyV1 & { key: Hex; registrationLeafIndex: bigint; token: Hex }

function validityDraw(s: ReturnType<typeof seeded>, n: readonly [number, number, number]): ValidityDraw {
	const list = (k: number) => range(k).map(() => h32(s.field()))
	return {
		kind: "screened",
		linkHash: h32(bytesToBigInt(s.bytes())),
		anchorBlockHash: h32(s.field()),
		requiredNullifiers: list(n[0]),
		siloedNoteHashes: list(n[1]),
		exitMessageHashes: list(n[2]),
		key: s.privateKey(),
		registrationLeafIndex: bytesToBigInt(s.bytes()) % (1n << 64n),
		token: h32(s.nonZeroField()),
	}
}

/**
 * A drawn S1, signed by its key, with its digest, the key's address and its 64 bytes as the record carries them, its
 * DA payload and header, and its token's siloed tag.
 */
async function validityRow(d: ValidityDraw) {
	const { key, token, registrationLeafIndex, ...body } = d
	const digest = validityDigestV1(body)
	const signature = await signHash({ hash: digest, privateKey: key, to: "hex" })
	const account = privateKeyToAccount(key)
	const signerKey = `0x${account.publicKey.slice(4)}` as Hex
	const record = { ...body, signerKey, registrationLeafIndex, signature }
	const [header] = await validityLogsV1(record)
	return {
		...body,
		preimage: toHex(validityPreimageV1(body)),
		digest,
		signer: account.address.toLowerCase() as Hex,
		signerKey,
		registrationLeafIndex: h32(registrationLeafIndex),
		signature,
		token,
		payload: encodeValidityPayloadV1(record).map(h32),
		header: (header ?? []).map(h32),
		siloedTag: h32(await validitySiloedTagV1(token)),
	}
}

/**
 * S1 shapes: the smallest and largest lists, payloads of exactly two chunks (30 fields), one field more and exactly
 * three chunks, every kind, extreme anchors, link hashes and registration indices, a field-maximum item, then drawn
 * sizes.
 */
async function validityCases(fresh: string) {
	const base = validityDraw(seeded("validity.base", 0, fresh), [2, 1, 1])
	const sized = (
		[
			[1, 0, 0],
			[64, 64, 8],
			[13, 0, 0],
			[14, 0, 0],
			[28, 0, 0],
		] as const
	).map((n, i) => validityDraw(seeded("validity.sized", i, fresh), n))
	const edges: Partial<ValidityDraw>[] = [
		{ kind: "ragequit" },
		{ kind: "claims" },
		{ anchorBlockHash: h32(0n) },
		{ anchorBlockHash: h32(P - 1n) },
		{ linkHash: h32(0n) },
		{ linkHash: h32(U256_MAX) },
		{ registrationLeafIndex: 0n },
		{ registrationLeafIndex: (1n << 64n) - 1n },
		{ requiredNullifiers: [h32(P - 1n), h32(0n)] },
	]
	const more = range(3).map((i) => {
		const s = seeded("validity", i, fresh)
		const n = [1 + Number(s.field() % 64n), Number(s.field() % 65n), Number(s.field() % 9n)] as const
		return validityDraw(s, n)
	})
	return Promise.all([base, ...sized, ...edges.map((e) => ({ ...base, ...e })), ...more].map(validityRow))
}

/**
 * One S1 under signatures every reader must agree on, each marked whether readers take it. Readers verify `r ‖ s`
 * under the published key and never recover, so the same `r ‖ s` with the other `v` is taken. Every reader refuses
 * the high-`s` twin, `v` 0 and 29, `r` or `s` zero, `r` at `n`, and a key other than the signer's. The middle row is
 * taken, so a flipped signature there fails every suite. The first row is a fixed key and body whose rebuilt point has
 * `x = r + n`: `R.x mod n` equals `r`, `R.x` does not, and readers refuse it.
 */
async function validitySignatureCases(fresh: string) {
	const { key, token: _, registrationLeafIndex, ...body } = validityDraw(seeded("validitySignature", 0, fresh), [2, 1, 1])
	const signature = await signHash({ hash: validityDigestV1(body), privateKey: key, to: "hex" })
	const signerKey = `0x${privateKeyToAccount(key).publicKey.slice(4)}` as Hex
	const stranger = `0x${privateKeyToAccount(seeded("validitySignature.stranger", 0, fresh).privateKey()).publicKey.slice(4)}` as Hex
	const r = BigInt(signature.slice(0, 66))
	const s = BigInt(`0x${signature.slice(66, 130)}`)
	const v = Number.parseInt(signature.slice(130), 16)
	const other = v === 27 ? 28 : 27
	const sig = (r: bigint, s: bigint, v: number) =>
		`0x${r.toString(16).padStart(64, "0")}${s.toString(16).padStart(64, "0")}${v.toString(16).padStart(2, "0")}` as Hex
	const rows: [Hex, Hex, boolean][] = [
		[sig(r, s, v), signerKey, true],
		[sig(r, SECP256K1_N - s, other), signerKey, false],
		[sig(r, s, 0), signerKey, false],
		[sig(r, s, 29), signerKey, false],
		[sig(r, s, other), signerKey, true],
		[sig(0n, s, v), signerKey, false],
		[sig(r, 0n, v), signerKey, false],
		[sig(SECP256K1_N, s, v), signerKey, false],
		[sig(r, s, v), stranger, false],
	]
	const wrapped = {
		kind: "screened" as const,
		linkHash: h32(0x11n),
		anchorBlockHash: h32(0x22n),
		requiredNullifiers: [h32(0x33n)],
		siloedNoteHashes: [h32(0x44n)],
		exitMessageHashes: [],
		signerKey: R_X_PAST_N_KEY,
		registrationLeafIndex: h32(0n),
		signature: sig(2n, 1n, 27),
		accepted: false,
	}
	return [
		wrapped,
		...rows.map(([signature, signerKey, accepted]) => ({
			...body,
			signerKey,
			registrationLeafIndex: h32(registrationLeafIndex),
			signature,
			accepted,
		})),
	]
}

/** A key under which `r = 2, s = 1` over `wrapped`'s digest rebuilds a point with `x = n + 2`. */
const R_X_PAST_N_KEY: Hex =
	"0x679b7d74a52c7a24ff88220647a822240cd2d315c49dfffd2eaf7b3c3dcec295bf9a85051194a3c2a7a416db0f692218efc5c62a0143f25d88cdfe0c8575e792"

/** `output_refusal`'s verdicts: taken, or the first check that refused. */
export const DISCOVERY_REFUSALS = {
	taken: 0,
	da: 1,
	link: 2,
	listing: 3,
	nullifiers: 4,
	registration: 6,
	signature: 7,
	held: 8,
	anchor: 9,
	expired: 10,
} as const

/**
 * Not a verdict: the read fails, and the sync with it, which the next sync retries. Only the reader's own node reaches
 * it, with a registration witness that names another index or does not fold; a sender reaches only a leaf the tree
 * does not hold, since the leaf commits to its index.
 */
export const DISCOVERY_READ_FAILS = 0xff

/** The L1→L2 tree's height: a registration index at or past `2^36` is in no tree. */
const L1_TO_L2_TREE_HEIGHT = 36n

/** The 64-byte `x ‖ y` public key of the secp256k1 private key `k`. */
const publicKey = (k: Hex) => `0x${privateKeyToAccount(k).publicKey.slice(4)}` as Hex

/**
 * One protected output under its transaction's S1, as a PXE pinned to a link and TEE registry reads it: the first
 * check it fails, in discovery's order, `taken`, or `DISCOVERY_READ_FAILS`. The S1 lists the output once and is
 * signed by a key the pinned registry registered at its index; the transaction holds the output once, at its own index under the nonce of its
 * first nullifier; the S1's anchor is in the reader's archive, and the transaction landed within its window. Each row
 * changes one thing. The index is a locator outside the digest, so an S1 moved to another index keeps its signature
 * and fails registration. Each row's `header` is the S1 header after its tag, the payload's own unless the row changes
 * it. The middle row is refused, so a flipped verdict there fails every suite.
 */
async function validityDiscoveryCases(fresh: string) {
	const s = seeded("validityDiscovery", 0, fresh)
	const { key, token: _, registrationLeafIndex: __, ...body } = validityDraw(s, [2, 2, 1])
	const index = bytesToBigInt(s.bytes()) % (1n << L1_TO_L2_TREE_HEIGHT)
	const core = {
		teeRegistry: addr(s.payee()),
		chainId: (bytesToBigInt(s.bytes()) % ACTOR_MAX) + 1n,
		teeL2Recipient: h32(s.nonZeroField()),
		rollupVersion: bytesToBigInt(s.bytes()) % (ACTOR_MAX + 1n),
	}
	const signerKey = publicKey(key)
	const strangerKey = publicKey(seeded("validityDiscovery.stranger", 0, fresh).privateKey())
	const leaf = async (k: Hex) => (await registerSignerLeaf(core, hexToBytes(k), index)).toString() as Hex
	const signature = await signHash({ hash: validityDigestV1(body), privateKey: key, to: "hex" })
	const r = signature.slice(0, 66)
	const sv = BigInt(`0x${signature.slice(66, 130)}`)
	const v = Number.parseInt(signature.slice(130), 16)
	const other = (v === 27 ? 28 : 27).toString(16)
	const record = { ...body, signerKey, registrationLeafIndex: index, signature }
	const { firstNullifier, held, noteHashes, underZero, anchorTime, chain } = await landing(s, BigInt(body.siloedNoteHashes[1] as Hex))
	const base = {
		payload: encodeValidityPayloadV1(record).map(h32),
		teeRegistry: core.teeRegistry,
		teeL2Recipient: core.teeL2Recipient,
		linkHash: body.linkHash,
		chainId: h32(core.chainId),
		rollupVersion: h32(core.rollupVersion),
		siloedNoteHash: body.siloedNoteHashes[1] as Hex,
		nullifiers: [h32(firstNullifier), ...body.requiredNullifiers, h32(s.field())],
		noteHashes,
		exits: [h32(s.field()), ...body.exitMessageHashes],
		registeredLeaf: await leaf(signerKey),
		registeredIndex: h32(index),
		witnessIndex: h32(index),
		rootMatches: true,
		...chain,
	}
	const payload = (change: Partial<typeof record>) => encodeValidityPayloadV1({ ...record, ...change }).map(h32)
	const resigned = (change: Partial<typeof body>) => signedPayload(key, { ...body, ...change }, signerKey, index)
	const pastWindow = h32(anchorTime + SPEND_WINDOW + 1n)
	const R = DISCOVERY_REFUSALS
	const own = await headerOf(base.payload)
	const U32_MAX = h32((1n << 32n) - 1n)
	const rows: [string, Partial<typeof base & { header: Hex[] }>, number][] = [
		["taken", {}, R.taken],
		["taken_other_v", { payload: payload({ signature: `${signature.slice(0, 130)}${other}` as Hex }) }, R.taken],
		["no_s1", { payload: [] }, R.da],
		["s1_trailing_field", { payload: [...base.payload, h32(1n)] }, R.da],
		["header_other_version", { header: [h32(BigInt(own[0]) + 1n), own[1], own[2], own[3]] as Hex[] }, R.da],
		["header_count_zero", { header: [own[0], h32(0n), own[2], own[3]] as Hex[] }, R.da],
		["header_count_past_chunks", { header: [own[0], h32(BigInt(own[1]) + 1n), own[2], own[3]] as Hex[] }, R.da],
		["header_length_other", { header: [own[0], own[1], h32(BigInt(own[2]) - 1n), own[3]] as Hex[] }, R.da],
		["header_hash_other", { header: [own[0], own[1], own[2], h32(BigInt(own[3]) ^ 1n)] as Hex[] }, R.da],
		["header_count_u32_max", { header: [own[0], U32_MAX, own[2], own[3]] as Hex[] }, R.da],
		["header_length_u32_max", { header: [own[0], own[1], U32_MAX, own[3]] as Hex[] }, R.da],
		["other_link", { linkHash: h32(BigInt(body.linkHash) ^ 1n) }, R.link],
		["unlisted", { siloedNoteHash: h32(s.field()) }, R.listing],
		["listed_twice", { payload: payload({ siloedNoteHashes: [base.siloedNoteHash, base.siloedNoteHash] }) }, R.listing],
		["held_twice", { noteHashes: [...noteHashes.slice(0, 2), await held(firstNullifier, 2)] }, R.held],
		["held_at_another_index", { noteHashes: [noteHashes[0], h32(s.field()), noteHashes[1]] as Hex[] }, R.held],
		["held_under_another_first_nullifier", { nullifiers: [h32(s.field()), ...base.nullifiers.slice(1)] }, R.held],
		["first_nullifier_zero", { nullifiers: [h32(0n), ...base.nullifiers.slice(1)], noteHashes: underZero }, R.held],
		["required_nullifier_missing", { nullifiers: base.nullifiers.filter((n) => n !== body.requiredNullifiers[0]) }, R.nullifiers],
		["required_nullifier_zero", { payload: payload({ requiredNullifiers: [...body.requiredNullifiers, h32(0n)] }) }, R.nullifiers],
		["exit_missing", { exits: base.exits.slice(0, 1) }, R.taken],
		["other_registry", { teeRegistry: addr(BigInt(core.teeRegistry) ^ 1n) }, R.registration],
		["other_recipient", { teeL2Recipient: h32(BigInt(core.teeL2Recipient) ^ 1n) }, R.registration],
		["other_chain", { chainId: h32(core.chainId + 1n) }, R.registration],
		["other_version", { rollupVersion: h32(core.rollupVersion + 1n) }, R.registration],
		["other_index", { payload: payload({ registrationLeafIndex: index ^ 1n }) }, R.registration],
		["index_past_tree", { payload: payload({ registrationLeafIndex: index + (1n << L1_TO_L2_TREE_HEIGHT) }) }, R.registration],
		["stale_root", { rootMatches: false }, DISCOVERY_READ_FAILS],
		["witness_names_another_index", { witnessIndex: h32(index ^ 1n) }, DISCOVERY_READ_FAILS],
		["high_s", { payload: payload({ signature: `${r}${h32(SECP256K1_N - sv).slice(2)}${other}` as Hex }) }, R.signature],
		["body_changed", { payload: payload({ anchorBlockHash: h32(BigInt(body.anchorBlockHash) ^ 1n) }) }, R.signature],
		["registered_stranger", { payload: payload({ signerKey: strangerKey }), registeredLeaf: await leaf(strangerKey) }, R.signature],
		["anchor_not_archived", { anchorArchived: false }, R.anchor],
		["landed_at_window_end", { landedTime: h32(anchorTime + SPEND_WINDOW) }, R.taken],
		["landed_past_window", { landedTime: pastWindow }, R.expired],
		["ragequit_landed_past_window", { payload: await resigned({ kind: "ragequit" }), landedTime: pastWindow }, R.taken],
		["claims_landed_past_window", { payload: await resigned({ kind: "claims" }), landedTime: pastWindow }, R.taken],
	]
	return discoveryRows(base, rows)
}

/**
 * A transaction effect that holds `output` once, at index 1 under the nonce of its first nullifier, and the chain as
 * its reader sees it: the S1's anchor block in the archive, and the transaction landed half a window after it. `held`
 * is `output`'s unique hash at another index or under another first nullifier; `underZero` holds it once under a zero
 * one.
 */
async function landing(s: ReturnType<typeof seeded>, output: bigint) {
	const firstNullifier = s.field()
	const held = async (first: bigint, at: number) =>
		h32(await uniqueNoteHash({ noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex: at }), siloedNoteHash: output }))
	const noteHashes = [h32(s.field()), await held(firstNullifier, 1), h32(s.field())]
	const anchorTime = bytesToBigInt(s.bytes()) % (1n << 40n)
	const chain = {
		anchorArchived: true,
		anchorNumber: h32(bytesToBigInt(s.bytes()) % (1n << 30n)),
		anchorTime: h32(anchorTime),
		landedHash: h32(s.field()),
		landedTime: h32(anchorTime + SPEND_WINDOW / 2n),
	}
	const underZero = [noteHashes[0], await held(0n, 1), noteHashes[2]] as Hex[]
	return { firstNullifier, held, noteHashes, underZero, anchorTime, chain }
}

/** The S1 payload of `body`, signed again under `key`: a change to the body moves its digest. */
async function signedPayload(key: Hex, body: Parameters<typeof validityDigestV1>[0], signerKey: Hex, index: bigint) {
	const signature = await signHash({ hash: validityDigestV1(body), privateKey: key, to: "hex" })
	return encodeValidityPayloadV1({ ...body, signerKey, registrationLeafIndex: index, signature }).map(h32)
}

/** Each row as `base` with its one change, its S1 header and its expected refusal as one byte. */
function discoveryRows<B extends { payload: Hex[] }>(base: B, rows: [string, Partial<B & { header: Hex[] }>, number][]) {
	return Promise.all(
		rows.map(async ([name, change, refusal]) => {
			const row = { ...base, ...change }
			return {
				name,
				...row,
				header: change.header ?? (await headerOf(row.payload)),
				refusal: `0x${refusal.toString(16).padStart(2, "0")}` as Hex,
			}
		}),
	)
}

/** The S1 header after its tag, as `validityLogsV1` writes it for `payload`. */
async function headerOf(payload: readonly Hex[]): Promise<Hex[]> {
	const p = payload.map(BigInt)
	const count = BigInt(Math.ceil(p.length / VALIDITY_FIELDS_PER_LOG))
	return [BigInt(VALIDITY_V1), count, BigInt(p.length), await validityPayloadHashV1(p)].map(h32)
}

/**
 * The key the real Nitro attestation in `contracts/bridge/evm/test/fixtures` binds. `NitroRealFixture` registers it
 * through `TeeRegistry` and checks the message `_recordTee` sends against `registerSigner[0]`.
 */
const NITRO_FIXTURE_KEY = {
	x: "0x838f44573f1131c7fd5bdf72394b0a15ba832bc1a16e44876a0bc3a3ae652624",
	y: "0x5e835f551453585fe477acdec3eabccc57ba43f6baa3a12994034d2639f60bba",
} as const
const ACTOR_MAX = BigInt(Number.MAX_SAFE_INTEGER)

type RegisterSignerDraw = Pick<LinkCore, "teeRegistry" | "chainId" | "teeL2Recipient" | "rollupVersion"> & {
	x: Hex
	y: Hex
	index: bigint
}

/**
 * Each `BlockHeader.toFields()` position narrower than a field, at the narrower of its TS and Noir types: the tree
 * snapshots' next leaf indices (TS: safe integers), the block and slot numbers (TS: u32), the timestamp (Noir: u64),
 * the coinbase (160 bits) and the two gas fees (Noir: u128). Every other position takes any field.
 */
const SAFE_LIMIT = BigInt(Number.MAX_SAFE_INTEGER) + 1n
const HEADER_LIMITS: Readonly<Record<number, bigint>> = {
	1: SAFE_LIMIT,
	3: SAFE_LIMIT,
	5: SAFE_LIMIT,
	7: SAFE_LIMIT,
	9: SAFE_LIMIT,
	14: 1n << 32n,
	15: 1n << 32n,
	16: 1n << 64n,
	17: U160_LIMIT,
	19: 1n << 128n,
	20: 1n << 128n,
}

/** A header's fields and `BlockHeader.hash()`: what an S1 carries as `anchorBlockHash` and an archive holds as a leaf. */
async function blockHeaderRow(fields: readonly bigint[]) {
	const header = BlockHeader.fromFields(fields.map((f) => new Fr(f)))
	const back = header.toFields().map((f) => f.toBigInt())
	if (back.some((f, i) => f !== fields[i])) throw new Error("a drawn block header does not round-trip through its fields")
	return { fields: fields.map(h32), hash: h32((await header.hash()).toBigInt()) }
}

/** The empty header, every position at its largest value, then drawn headers. */
async function blockHeaderCases(fresh: string) {
	const length = BlockHeader.empty().toFields().length
	const limit = (i: number) => HEADER_LIMITS[i] ?? P
	const drawn = range(3).map((k) => {
		const s = seeded("blockHeader", k, fresh)
		return range(length).map((i) => bytesToBigInt(s.bytes()) % limit(i))
	})
	return Promise.all([range(length).map(() => 0n), range(length).map((i) => limit(i) - 1n), ...drawn].map(blockHeaderRow))
}

/**
 * `register_signer` leaves: the Nitro fixture's key as `NitroRealFixture`'s registry sends it (recipient `0x4b`, rollup
 * version 4242), the largest chain id, rollup version, registry, recipient and index Aztec's actors hold, then drawn keys.
 */
async function registerSignerCases(fresh: string) {
	const draw = (s: ReturnType<typeof seeded>): RegisterSignerDraw => {
		const key = privateKeyToAccount(s.privateKey()).publicKey
		return {
			x: `0x${key.slice(4, 68)}`,
			y: `0x${key.slice(68)}`,
			teeRegistry: addr(s.payee()),
			chainId: (bytesToBigInt(s.bytes()) % ACTOR_MAX) + 1n,
			teeL2Recipient: h32(s.nonZeroField()),
			rollupVersion: bytesToBigInt(s.bytes()) % (ACTOR_MAX + 1n),
			index: bytesToBigInt(s.bytes()) % (1n << 64n),
		}
	}
	const base = draw(seeded("registerSigner.base", 0, fresh))
	const fixture: RegisterSignerDraw = {
		...NITRO_FIXTURE_KEY,
		teeRegistry: addr(1n),
		chainId: 31337n,
		teeL2Recipient: h32(0x4bn),
		rollupVersion: 4242n,
		index: 0n,
	}
	const edges: Partial<RegisterSignerDraw>[] = [
		{ chainId: ACTOR_MAX },
		{ rollupVersion: 0n },
		{ rollupVersion: ACTOR_MAX },
		{ teeRegistry: ADDRESS_MAX },
		{ teeL2Recipient: h32(P - 1n) },
		{ index: (1n << 64n) - 1n },
	]
	const more = range(4).map((i) => draw(seeded("registerSigner", i, fresh)))
	return Promise.all(
		[fixture, base, ...edges.map((e) => ({ ...base, ...e })), ...more].map(async ({ x, y, index, ...core }) => {
			const key = Buffer.from(`${x.slice(2)}${y.slice(2)}`, "hex")
			return {
				publicKeyX: x,
				publicKeyY: y,
				teeRegistry: core.teeRegistry,
				chainId: h32(core.chainId),
				teeL2Recipient: core.teeL2Recipient,
				rollupVersion: h32(core.rollupVersion),
				index: h32(index),
				preimage: toHex(registerSignerPreimage(key)),
				content: registerSignerContent(key).toString(),
				secretHash: (await registerSecretHash()).toString(),
				leaf: (await registerSignerLeaf(core, key, index)).toString(),
			}
		}),
	)
}

export type Corpus = Awaited<ReturnType<typeof buildSections>> & { counts: Record<string, number>; noirTests: string[] }

async function buildSections(fresh: string) {
	return {
		tags: tags(),
		data: data(fresh),
		in: bridgeIn(fresh),
		out: out(fresh),
		ragequit: ragequit(fresh),
		rejections: REJECTIONS as readonly Rejection[],
		...poseidon(fresh),
		leanImt: leanImt(fresh),
		combinedRoot: combinedRoot(fresh),
		bridgeKeys: bridgeKeys(fresh),
		claimKey: await claimKey(fresh),
		claimSalt: claimSalt(fresh),
		claimSecretHash: await claimSecretHash(fresh),
		birth: await birth(fresh),
		request: await request(fresh),
		sealedRequest: await sealedRequest(fresh),
		noteCommitment: await noteCommitment(fresh),
		noteHash: await noteHash(fresh),
		messageNullifier: await messageNullifierCases(fresh),
		logTag: await logTag(fresh),
		linkHash: linkCases(fresh),
		linkHashWide: linkWideCases(fresh),
		validity: await validityCases(fresh),
		validitySignature: await validitySignatureCases(fresh),
		registerSigner: await registerSignerCases(fresh),
		validityDiscovery: await validityDiscoveryCases(fresh),
		blockHeader: await blockHeaderCases(fresh),
	}
}

/**
 * The corpus `gen.ts` commits when `seed` is omitted. A seed (a non-negative safe integer) draws every
 * seeded case afresh and keeps every section's size, so the suites' hand-written counts still hold.
 *
 * @throws Error when `seed` is not a non-negative safe integer
 */
export async function buildCorpus(
	noirTests: (sections: Awaited<ReturnType<typeof buildSections>>) => string[],
	seed?: number,
): Promise<Corpus> {
	if (seed !== undefined && !(Number.isSafeInteger(seed) && seed >= 0))
		throw new Error(`corpus seed must be a non-negative integer, got ${seed}`)
	const sections = await buildSections(seed === undefined ? "" : String(seed))
	const counts = Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, v.length]))
	return { ...sections, counts, noirTests: noirTests(sections) }
}
