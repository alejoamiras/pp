import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from "@aztec-labs/constants"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import {
	compactSignatureToSignature,
	encodeFunctionData,
	type Hex,
	hashTypedData,
	hexToBigInt,
	hexToBytes,
	parseAbi,
	parseCompactSignature,
	parseSignature,
	recoverAddress,
	recoverPublicKey,
	recoverTypedDataAddress,
	serializeSignature,
} from "viem"
import { publicKeyToAddress } from "viem/accounts"
import { describe, expect, it } from "vitest"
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
} from "./birth"
import {
	completedNoteHash,
	labelledNoteHash,
	messageNullifier,
	noteCompletionLogTag,
	noteHashNonce,
	noteNullifier,
	siloedNoteHash,
	siloedNullifier,
	siloedPrivateLogTag,
	uniqueNoteHash,
} from "./aztec/notes"
import {
	decodeValidityLogsV1,
	decodeValidityPayloadV1,
	encodeValidityPayloadV1,
	VALIDITY_FIELDS_PER_LOG,
	validityLogsV1,
	validitySiloedTagV1,
} from "./aztec/da"
import { type LinkCore, linkHashV1, linkPreimageV1 } from "./aztec/link"
import { registerSecretHash, registerSignerContent, registerSignerLeaf, registerSignerPreimage } from "./aztec/register-signer"
import {
	canonicalSignatureV1,
	signatureVerifiesV1,
	type ValidityKind,
	type ValidityV1,
	validityDigestV1,
	validityExpiredV1,
	validityPreimageV1,
} from "./aztec/validity"
import { bridgeKeysTypedData } from "./bridge-keys"
import { deriveClaimKey, deriveClaimSalt } from "./claim"
import { deriveTokenClaimSecret, tokenClaimSecretHash } from "./claim-secret"
import {
	bridgeContentPreimageV1,
	bridgeContentV1,
	bridgeDataV1,
	exitContentPreimageV1,
	exitContentV1,
	ragequitContentPreimageV1,
	ragequitContentV1,
} from "./encode"
import { hexBytes, SpecRangeError, toHex, U160_LIMIT } from "./fields"
import { aspLeaf, changeCommitment, circomPoseidon1, circomPoseidon2 } from "./hash"
import { assertLeanImtMember, combinedPath, combineRoots, type LabelPath, leanImtRoot, POOL_SIDE, type Side } from "./lean-imt"
import { noteCommitment } from "./note-commitment"
import { TAGS, tagWord } from "./tags"

const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

/**
 * What the vectors must contain is written here by hand, never read from the generated file: a
 * generator that drops a section, a vector or a rejection name together with its count still fails.
 */
const FLOORS: Record<string, number> = {
	tags: 4,
	data: 66,
	in: 73,
	out: 69,
	ragequit: 71,
	rejections: 50,
	hash1: 20,
	hash2: 19,
	commitment: 17,
	aspLeaf: 17,
	leanImt: 31,
	combinedRoot: 16,
	bridgeKeys: 6,
	claimKey: 7,
	claimSalt: 8,
	claimSecretHash: 8,
	birth: 12,
	request: 12,
	sealedRequest: 14,
	noteCommitment: 18,
	noteHash: 18,
	messageNullifier: 14,
	logTag: 14,
	linkHash: 16,
	linkHashWide: 4,
	validity: 18,
	validitySignature: 10,
	registerSigner: 12,
	validityDiscovery: 37,
	blockHeader: 5,
}
const TS_REJECTION_CODES = [
	"SecretHashOutOfRange",
	"FieldOutOfRange",
	"AmountOutOfRange",
	"ZeroPayee",
	"PayeeOutOfRange",
	"LabelOutOfRange",
	"DepthOutOfRange",
	"IndexOutOfRange",
	"SiblingOutOfRange",
	"ZeroRoot",
	"NotMember",
	"SideOutOfRange",
	"DaMalformed",
]

type Row = Record<string, string | number | boolean | string[] | readonly string[]>
const VECTORS_PATH = process.env.BRIDGE_SPEC_VECTORS ?? resolve(__dirname, "../vectors/v1.json")
const V = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as Record<string, Row[]> & { counts: Record<string, number> }

const b = (v: unknown) => BigInt(v as string)
const s = (v: unknown) => v as Hex
const aztec = (v: unknown) => AztecAddress.fromBigIntUnsafe(b(v))
const pathOf = (r: Row): LabelPath => ({ index: r.index as number, depth: r.depth as number, siblings: (r.siblings as string[]).map(b) })
/** A payee word ≥ 2^160 becomes a 21-byte hex, which the encoder must refuse as it refuses the word. */
const payeeOf = (word: unknown): Hex => {
	const v = b(word)
	return `0x${v.toString(16).padStart(v < U160_LIMIT ? 40 : 42, "0")}`
}
const rows = (section: string) => V[section] ?? []

function forEachRow(section: string, check: (r: Row, at: string) => void): void {
	for (const [i, r] of rows(section).entries()) check(r, `${section}[${i}]`)
}

async function forEachRowAsync(section: string, check: (r: Row, at: string) => Promise<void>): Promise<void> {
	for (const [i, r] of rows(section).entries()) await check(r, `${section}[${i}]`)
}

const REJECT: Record<string, (a: Row) => unknown> = {
	bridgeData: (a) => bridgeDataV1(s(a.secretHash)),
	bridgeContent: (a) => bridgeContentV1({ nullifier: b(a.nullifier), changeCommitment: b(a.changeCommitment), amount: b(a.amount) }),
	exitContent: (a) => exitContentV1({ payee: payeeOf(a.payee), amount: b(a.amount) }),
	ragequitContent: (a) => ragequitContentV1({ payee: payeeOf(a.payee), amount: b(a.amount), label: b(a.label) }),
	leanImtRoot: (a) => leanImtRoot(b(a.leaf), pathOf(a)),
	assertLeanImtMember: (a) => assertLeanImtMember(b(a.leaf), pathOf(a), b(a.root)),
	combineRoots: (a) => combineRoots(b(a.pool), b(a.birth)),
	combinedPath: (a) => combinedPath(pathOf(a), a.side as Side, b(a.other)),
	birthLabel: (a) => birthLabel({ token: aztec(a.token), owner: aztec(a.owner), amount: b(a.amount), birthSecret: b(a.birthSecret) }),
	decodeValidityPayload: (a) => decodeValidityPayloadV1((a.payload as string[]).map(BigInt)),
}

function codeOf(f: () => unknown): string {
	try {
		f()
	} catch (e) {
		return e instanceof SpecRangeError ? e.code : `unexpected ${String(e)}`
	}
	return "no rejection"
}

describe(`v1 vectors (${VECTORS_PATH.endsWith("vectors/v1.json") ? "committed" : "override"})`, () => {
	it("counts: every required section is present, matches its count and meets its floor", () => {
		for (const [section, floor] of Object.entries(FLOORS)) {
			expect(rows(section).length, `${section} length`).toBe(V.counts[section])
			expect(rows(section).length, `${section} floor`).toBeGreaterThanOrEqual(floor)
		}
	})

	it("tags", () => {
		forEachRow("tags", (r, at) => {
			expect(TAGS[r.name as keyof typeof TAGS], at).toBe(r.value)
			expect(tagWord(r.ascii as string), at).toBe(b(r.value))
		})
	})

	it("data", () => {
		forEachRow("data", (r, at) => expect(bridgeDataV1(s(r.secretHash)), at).toBe(r.data))
	})

	it("in", () => {
		forEachRow("in", (r, at) => {
			const a = { nullifier: b(r.nullifier), changeCommitment: b(r.changeCommitment), amount: b(r.amount) }
			expect(toHex(bridgeContentPreimageV1(a)), at).toBe(r.preimage)
			expect(bridgeContentV1(a), at).toBe(b(r.content))
		})
	})

	it("out", () => {
		forEachRow("out", (r, at) => {
			const a = { payee: s(r.payee), amount: b(r.amount) }
			expect(toHex(exitContentPreimageV1(a)), at).toBe(r.preimage)
			expect(exitContentV1(a), at).toBe(b(r.content))
		})
	})

	it("ragequit", () => {
		forEachRow("ragequit", (r, at) => {
			const a = { payee: s(r.payee), amount: b(r.amount), label: b(r.label) }
			expect(toHex(ragequitContentPreimageV1(a)), at).toBe(r.preimage)
			expect(ragequitContentV1(a), at).toBe(b(r.content))
		})
	})

	it("rejections", () => {
		const ts = rows("rejections").filter((r) => (r.langs as string[]).includes("ts"))
		expect(new Set(ts.map((r) => r.error)), "rejection codes").toEqual(new Set(TS_REJECTION_CODES))
		forEachRow("rejections", (r, at) => {
			if (!(r.langs as string[]).includes("ts")) return
			const call = REJECT[r.fn as string]
			expect(call, `${at} fn`).toBeDefined()
			expect(
				codeOf(() => call?.(r.args as unknown as Row)),
				`${at} ${r.name}`,
			).toBe(r.error)
		})
	})

	it("hash1", () => forEachRow("hash1", (r, at) => expect(circomPoseidon1(b(r.x)), at).toBe(b(r.out))))
	it("hash2", () => forEachRow("hash2", (r, at) => expect(circomPoseidon2(b(r.a), b(r.b)), at).toBe(b(r.out))))
	it("commitment", () =>
		forEachRow("commitment", (r, at) => expect(changeCommitment(b(r.precommitment), b(r.label)), at).toBe(b(r.commitment))))
	it("aspLeaf", () => forEachRow("aspLeaf", (r, at) => expect(aspLeaf(b(r.label)), at).toBe(b(r.leaf))))

	it("leanImt", () => {
		forEachRow("leanImt", (r, at) => {
			expect(aspLeaf(b(r.label)), at).toBe(b(r.leaf))
			expect(leanImtRoot(b(r.leaf), pathOf(r)), at).toBe(b(r.root))
			expect(
				codeOf(() => assertLeanImtMember(b(r.leaf), pathOf(r), b(r.root))),
				at,
			).toBe("no rejection")
		})
	})

	it("combinedRoot", () => {
		forEachRow("combinedRoot", (r, at) => {
			const [pool, birth, full] = [b(r.poolRoot), b(r.birthRoot), pathOf(r)]
			expect(combineRoots(pool, birth), at).toBe(b(r.root))
			// The subtree path the row extends: drop the join level, then rebuild it from the side.
			const top = full.depth - 1
			const sub = { index: full.index % 2 ** top, depth: top, siblings: full.siblings.map((x, i) => (i === top ? 0n : x)) }
			const side = r.side as Side
			const [own, other] = side === POOL_SIDE ? [pool, birth] : [birth, pool]
			expect(leanImtRoot(b(r.leaf), sub), `${at} subtree`).toBe(own)
			expect(combinedPath(sub, side, other), at).toEqual(full)
			expect(leanImtRoot(b(r.leaf), full), at).toBe(b(r.root))
			expect(
				codeOf(() => assertLeanImtMember(b(r.leaf), full, b(r.root))),
				at,
			).toBe("no rejection")
		})
	})

	const payloadOf = (r: Row) => bridgeKeysTypedData({ l1Address: s(r.l1Address), chainId: r.chainId as number, portal: s(r.portal) })

	it("bridgeKeys", () => {
		forEachRow("bridgeKeys", (r, at) => expect(hashTypedData(payloadOf(r)), at).toBe(r.digest))
	})

	it("claimKey", async () => {
		await forEachRowAsync("claimKey", async (r, at) => {
			// viem recovers from 65 bytes only, so the EIP-2098 row is widened first, as a verifier must.
			const sig = s(r.signature)
			const full = sig.length === 130 ? serializeSignature(compactSignatureToSignature(parseCompactSignature(sig))) : sig
			expect((await recoverTypedDataAddress({ ...payloadOf(r), signature: full })).toLowerCase(), `${at} signer`).toBe(r.l1Address)
			expect(toHex(deriveClaimKey(s(r.signature), s(r.l1Address))), at).toBe(r.key)
		})
	})

	it("claimSalt", () => {
		forEachRow("claimSalt", (r, at) => {
			const key = hexBytes(r.key as string, 32) as Uint8Array
			expect(deriveClaimSalt(key, b(r.spentCommitment)), at).toBe(b(r.salt))
		})
	})

	it("claimSecretHash", async () => {
		await forEachRowAsync("claimSecretHash", async (r, at) => {
			const [salt, recipient] = [new Fr(b(r.salt)), aztec(r.recipient)]
			expect(deriveTokenClaimSecret(salt, recipient).toBigInt(), at).toBe(b(r.secret))
			expect((await tokenClaimSecretHash(salt, recipient)).toBigInt(), at).toBe(b(r.secretHash))
		})
	})

	it("birth", async () => {
		await forEachRowAsync("birth", async (r, at) => {
			const [token, owner, birthSecret] = [aztec(r.token), aztec(r.owner), b(r.birthSecret)]
			const label = birthLabel({ token, owner, amount: b(r.amount), birthSecret })
			expect(label, at).toBe(b(r.label))
			expect(birthNullifier({ owner, birthSecret }), at).toBe(b(r.nullifier))
			expect(await siloedBirthNullifier({ token, owner, birthSecret }), at).toBe(b(r.siloedNullifier))
			expect(birthId({ label, birthSecret }), at).toBe(b(r.birthId))
		})
	})

	it("request", async () => {
		await forEachRowAsync("request", async (r, at) => {
			const [token, intake, birthSecret, commitment] = [aztec(r.token), aztec(r.intake), b(r.birthSecret), b(r.commitment)]
			const keyHash = requestKeyHash({ key: b(r.key) })
			expect(requestLabel({ token, birthSecret }), at).toBe(b(r.label))
			expect(requestNullifier({ birthSecret }), at).toBe(b(r.nullifier))
			expect(await siloedRequestNullifier({ token, birthSecret }), at).toBe(b(r.siloedNullifier))
			expect(keyHash, at).toBe(b(r.keyHash))
			expect(requestValidity({ commitment, keyHash, intake }), at).toBe(b(r.validity))
			expect(await siloedRequestValidity({ token, commitment, keyHash, intake }), at).toBe(b(r.siloedValidity))
			expect(requestCompletion({ commitment }), at).toBe(b(r.completion))
			expect(await siloedRequestCompletion({ token, commitment }), at).toBe(b(r.siloedCompletion))
		})
	})

	it("sealedRequest", async () => {
		await forEachRowAsync("sealedRequest", async (r, at) => {
			const [token, intake, commitment, ephX] = [aztec(r.token), aztec(r.intake), b(r.commitment), b(r.ephX)]
			const secret = requestSecret({ shared: b(r.shared) })
			const keyHash = requestKeyHash({ key: b(r.key) })
			expect(secret, at).toBe(b(r.secret))
			expect(requestLabel({ token, birthSecret: secret }), at).toBe(b(r.label))
			expect(keyHash, at).toBe(b(r.keyHash))
			expect(requestSealedValidity({ commitment, keyHash, intake, ephX }), at).toBe(b(r.validity))
			expect(await siloedRequestSealedValidity({ token, commitment, keyHash, intake, ephX }), at).toBe(b(r.siloedValidity))
			expect(requestEphemeralNullifier({ ephX }), at).toBe(b(r.ephemeral))
			expect(await siloedRequestEphemeralNullifier({ token, ephX }), at).toBe(b(r.siloedEphemeral))
		})
	})

	it("noteCommitment", async () => {
		await forEachRowAsync("noteCommitment", async (r, at) => {
			expect(await noteCommitment({ owner: b(r.owner), label: b(r.label), randomness: b(r.randomness) }), at).toBe(b(r.commitment))
		})
	})

	it("noteHash", async () => {
		await forEachRowAsync("noteHash", async (r, at) => {
			const [contract, commitment, noteHash, nullifier] = [aztec(r.contract), b(r.commitment), b(r.noteHash), b(r.nullifier)]
			const note = { label: b(r.label), randomness: b(r.randomness), storageSlot: b(r.storageSlot), value: b(r.value) }
			expect(await noteCommitment({ owner: b(r.owner), label: note.label, randomness: note.randomness }), at).toBe(commitment)
			expect(await completedNoteHash({ storageSlot: note.storageSlot, commitment, value: note.value }), at).toBe(noteHash)
			expect(await labelledNoteHash({ owner: aztec(r.owner), ...note }), at).toBe(noteHash)
			expect(await siloedNoteHash({ contract, noteHash }), at).toBe(b(r.siloedNoteHash))
			expect(await noteHashNonce({ firstNullifier: b(r.firstNullifier), noteIndex: r.noteIndex as number }), at).toBe(b(r.nonce))
			expect(await uniqueNoteHash({ noteNonce: b(r.nonce), siloedNoteHash: b(r.siloedNoteHash) }), at).toBe(b(r.uniqueNoteHash))
			expect(await noteNullifier({ uniqueNoteHash: b(r.uniqueNoteHash), nhkApp: b(r.nhkApp) }), at).toBe(nullifier)
			expect(await siloedNullifier({ contract, nullifier }), at).toBe(b(r.siloedNullifier))
			expect(await noteCompletionLogTag({ commitment }), at).toBe(b(r.completionLogTag))
		})
	})

	it("messageNullifier", async () => {
		await forEachRowAsync("messageNullifier", async (r, at) => {
			const nullifier = await messageNullifier({ messageHash: b(r.messageHash), secret: b(r.secret) })
			expect(nullifier, at).toBe(b(r.nullifier))
			expect(await siloedNullifier({ contract: aztec(r.contract), nullifier }), at).toBe(b(r.siloedNullifier))
		})
	})

	it("logTag", async () => {
		await forEachRowAsync("logTag", async (r, at) => {
			expect(await siloedPrivateLogTag({ contract: aztec(r.contract), tag: b(r.tag) }), at).toBe(b(r.siloedTag))
		})
	})

	it.each(["linkHash", "linkHashWide"])("%s", (section) => {
		forEachRow(section, (r, at) => {
			const c: LinkCore = {
				chainId: b(r.chainId),
				rollupVersion: b(r.rollupVersion),
				teeRegistry: s(r.teeRegistry),
				teeL2Recipient: s(r.teeL2Recipient),
				hub: s(r.hub),
				token: s(r.token),
				portal: s(r.portal),
			}
			expect(toHex(linkPreimageV1(c)), at).toBe(r.preimage)
			expect(linkHashV1(c), at).toBe(r.linkHash)
		})
	})

	const validityOf = (r: Row): ValidityV1 => ({
		kind: r.kind as ValidityKind,
		linkHash: s(r.linkHash),
		anchorBlockHash: s(r.anchorBlockHash),
		requiredNullifiers: r.requiredNullifiers as Hex[],
		siloedNoteHashes: r.siloedNoteHashes as Hex[],
		exitMessageHashes: r.exitMessageHashes as Hex[],
		signerKey: s(r.signerKey),
		registrationLeafIndex: b(r.registrationLeafIndex),
		signature: s(r.signature),
	})

	it("validity", async () => {
		const hex = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`
		await forEachRowAsync("validity", async (r, at) => {
			const v = validityOf(r)
			expect(toHex(validityPreimageV1(v)), at).toBe(r.preimage)
			expect(validityDigestV1(v), at).toBe(r.digest)
			const sig = parseSignature(v.signature)
			expect(hexToBigInt(sig.s) <= SECP256K1_HALF_N && (sig.v === 27n || sig.v === 28n), `${at} canonical`).toBe(true)
			expect((await recoverAddress({ hash: s(r.digest), signature: v.signature })).toLowerCase(), at).toBe(r.signer)
			expect(`0x${(await recoverPublicKey({ hash: s(r.digest), signature: v.signature })).slice(4)}`, at).toBe(r.signerKey)
			expect(publicKeyToAddress(`0x04${v.signerKey.slice(2)}`).toLowerCase(), at).toBe(r.signer)
			expect(encodeValidityPayloadV1(v).map(hex), at).toEqual(r.payload)
			const logs = await validityLogsV1(v)
			expect(logs[0]?.map(hex), at).toEqual(r.header)
			const tag = await validitySiloedTagV1(s(r.token))
			expect(hex(tag), at).toBe(r.siloedTag)
			expect(
				await decodeValidityLogsV1(
					logs.map((l) => [tag, ...l.slice(1)]),
					s(r.token),
				),
				at,
			).toEqual(v)
		})
	})

	// Readers verify r ‖ s under the published key without recovering it: the rule `s1Signer` and discovery share.
	const signedUnderKey = (v: ValidityV1) => {
		const rs = canonicalSignatureV1(v.signature)
		return rs !== undefined && signatureVerifiesV1(validityDigestV1(v), rs, v.signerKey)
	}
	it("validitySignature", () => {
		forEachRow("validitySignature", (r, at) => {
			const v = validityOf(r)
			expect(signedUnderKey(v), at).toBe((r as unknown as { accepted: boolean }).accepted)
			expect(decodeValidityPayloadV1(encodeValidityPayloadV1(v)), at).toEqual(v)
		})
	})

	// The token the keystone's discovery rows emit under; an empty payload means the transaction published no S1 logs.
	const DISCOVERY_TOKEN: Hex = `0x${"70".padStart(64, "0")}`
	const discoveryRecord = async (header: bigint[], payload: bigint[]): Promise<ValidityV1 | undefined> => {
		const tag = await validitySiloedTagV1(DISCOVERY_TOKEN)
		const chunks: bigint[][] = []
		for (let i = 0; i < payload.length; i += VALIDITY_FIELDS_PER_LOG)
			chunks.push([tag, ...payload.slice(i, i + VALIDITY_FIELDS_PER_LOG)])
		const logs = payload.length === 0 ? [] : [[tag, ...header], ...chunks]
		try {
			return await decodeValidityLogsV1(logs, DISCOVERY_TOKEN)
		} catch {
			return undefined
		}
	}
	const registeredIn = async (r: Row, v: ValidityV1) => {
		const core = {
			teeRegistry: s(r.teeRegistry),
			chainId: b(r.chainId),
			teeL2Recipient: s(r.teeL2Recipient),
			rollupVersion: b(r.rollupVersion),
		}
		const leaf = async () => (await registerSignerLeaf(core, hexToBytes(v.signerKey), v.registrationLeafIndex)).toString()
		// The tree's one leaf commits to its index, so the S1's rebuilt leaf has a witness only when it is that leaf.
		if (v.registrationLeafIndex >= 1n << 36n || (await leaf()) !== r.registeredLeaf) return "refused"
		const holds =
			v.registrationLeafIndex === b(r.witnessIndex) && v.registrationLeafIndex === b(r.registeredIndex) && r.rootMatches === true
		return holds ? "registered" : "read fails"
	}
	// The note hashes of the effect that are the output's unique hash at their own index, as a spend's provenance counts.
	const heldCount = async (r: Row, hashes: bigint[], first: bigint) => {
		let held = 0
		for (const [noteIndex, h] of hashes.entries()) {
			const unique = await uniqueNoteHash({
				noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex }),
				siloedNoteHash: b(r.siloedNoteHash),
			})
			if (h !== 0n && unique === h) held++
		}
		return held
	}
	type DiscoveredS1 = NonNullable<Awaited<ReturnType<typeof discoveryRecord>>>
	// A transaction effect's array, zero-padded as the protocol pads it.
	const padded = (r: Row, k: string, n: number) => {
		const items = (r[k] as Hex[]).map(b)
		return [...items, ...Array<bigint>(n - items.length).fill(0n)]
	}
	// The effect's checks in discovery's order: the output held once, then the S1's nullifiers present. Its exits are
	// not checked.
	async function effectRefusal(r: Row, v: DiscoveredS1): Promise<number> {
		const within = (items: readonly Hex[], set: bigint[]) => items.every((x) => b(x) !== 0n && set.includes(b(x)))
		const nullifiers = padded(r, "nullifiers", MAX_NULLIFIERS_PER_TX)
		const first = nullifiers[0] ?? 0n
		if (first === 0n || (await heldCount(r, padded(r, "noteHashes", MAX_NOTE_HASHES_PER_TX), first)) !== 1) return 8
		return within(v.requiredNullifiers, nullifiers) ? 0 : 4
	}
	// Discovery's verdict from the spec's readers, check by check in its order: the first refusal, or 0 when taken.
	async function discoveryVerdict(r: Row): Promise<number> {
		const v = await discoveryRecord((r.header as Hex[]).map(b), (r.payload as Hex[]).map(b))
		if (v === undefined) return 1
		if (v.linkHash !== s(r.linkHash)) return 2
		if (v.siloedNoteHashes.filter((h) => b(h) === b(r.siloedNoteHash)).length !== 1) return 3
		const effect = await effectRefusal(r, v)
		if (effect !== 0) return effect
		const registration = await registeredIn(r, v)
		if (registration === "read fails") return 0xff
		if (registration === "refused") return 6
		if (!signedUnderKey(v)) return 7
		return chainRefusal(r, v)
	}
	// The reader's chain last: the S1's anchor in its archive, then a screened S1's transaction landed within its window.
	function chainRefusal(r: Row, v: DiscoveredS1): number {
		if (r.anchorArchived !== true) return 9
		return validityExpiredV1(v.kind, b(r.anchorTime), b(r.landedTime)) ? 10 : 0
	}

	it("validityDiscovery", async () => {
		await forEachRowAsync("validityDiscovery", async (r, at) => {
			expect(await discoveryVerdict(r), at).toBe(Number(r.refusal))
		})
	})

	it("registerSigner", async () => {
		const abi = parseAbi(["function register_signer(bytes32,bytes32)"])
		const secretHash = (await registerSecretHash()).toString()
		await forEachRowAsync("registerSigner", async (r, at) => {
			const key = Buffer.from(`${s(r.publicKeyX).slice(2)}${s(r.publicKeyY).slice(2)}`, "hex")
			const core = {
				teeRegistry: s(r.teeRegistry),
				chainId: b(r.chainId),
				teeL2Recipient: s(r.teeL2Recipient),
				rollupVersion: b(r.rollupVersion),
			}
			expect(toHex(registerSignerPreimage(key)), at).toBe(r.preimage)
			expect(encodeFunctionData({ abi, args: [s(r.publicKeyX), s(r.publicKeyY)] }), at).toBe(r.preimage)
			expect(registerSignerContent(key).toString(), at).toBe(r.content)
			expect(r.secretHash, at).toBe(secretHash)
			expect((await registerSignerLeaf(core, key, b(r.index))).toString(), at).toBe(r.leaf)
		})
	})

	// An S1's `anchorBlockHash` is `BlockHeader.hash()`: the token proves the same hash in its transaction's archive.
	it("blockHeader", async () => {
		await forEachRowAsync("blockHeader", async (r, at) => {
			const header = BlockHeader.fromFields((r.fields as string[]).map((f) => new Fr(b(f))))
			expect(
				header.toFields().map((f) => f.toBigInt()),
				at,
			).toEqual((r.fields as string[]).map(b))
			expect((await header.hash()).toBigInt(), at).toBe(b(r.hash))
		})
	})
})
