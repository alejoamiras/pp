import type { Hex } from "viem"
import { encodeValidityPayloadV1 } from "../src/aztec/da"
import { VALIDITY_KINDS, type ValidityKind, type ValidityV1 } from "../src/aztec/validity"
import { SPEND_WINDOW } from "../src/spend-window"
import { type Corpus, DISCOVERY_READ_FAILS } from "./corpus"
import type { Rejection } from "./rejections"

type Sections = Omit<Corpus, "counts" | "noirTests">

/** Minimal hex: Noir reads it for both `Field` and `u128`. */
const n = (hex: string) => `0x${BigInt(hex).toString(16)}`
const tuple = (xs: readonly string[]) => `(${xs.join(", ")})`
const path = (p: { index: number; depth: number; siblings: readonly string[] }) =>
	`LabelPath { index: ${p.index}, depth: ${p.depth}, siblings: [${p.siblings.map(n).join(", ")}] }`

// Unconstrained: the same functions run as Brillig, so section loops need no unrolling. nargo-check.ts pins this line.
const NOIR_LOOP = "    for i in 0..cases.len() {"

/** A 32-byte hex word as a Noir byte array. */
const bytes32 = (hex: string) => `[${(hex.slice(2).match(/../g) ?? []).map((b) => `0x${b}`).join(", ")}]`
/** A 64-byte key `x ‖ y` as its four 128-bit halves. */
const keyHalves = (key: string) => `[${[0, 1, 2, 3].map((i) => n(`0x${key.slice(2 + 32 * i, 34 + 32 * i)}`)).join(", ")}]`
/** A 32-byte hex word as its two 128-bit halves. */
const halves = (hex: string) => `[${n(`0x${hex.slice(2, 34)}`)}, ${n(`0x${hex.slice(34, 66)}`)}]`
const payloadOf = (xs: readonly (string | bigint)[]) =>
	`BoundedVec::<Field, MAX_VALIDITY_PAYLOAD>::from_array([${xs.map((x) => n(`0x${BigInt(x).toString(16)}`)).join(", ")}])`
type ValidityRow = Omit<ValidityV1, "registrationLeafIndex"> & { registrationLeafIndex: string }
const recordOf = (r: ValidityRow): ValidityV1 => ({ ...r, registrationLeafIndex: BigInt(r.registrationLeafIndex) })

function sectionTest(name: string, type: string, rows: readonly string[], body: string): string {
	return [
		"#[test]",
		`unconstrained fn v1_${name}() {`,
		`    let cases: [${type}; ${rows.length}] = [`,
		...rows.map((r) => `        ${r},`),
		"    ];",
		NOIR_LOOP,
		body,
		"    }",
		"}",
	].join("\n")
}

const SECTION_TESTS: Record<string, (s: Sections) => string> = {
	tags: (s) => {
		const byName = Object.fromEntries(s.tags.map((t, i) => [t.name, { i, v: n(t.value) }]))
		const line = (glob: string, key: string) => `    assert(${glob} == ${byName[key]?.v}, "tags[${byName[key]?.i}]");`
		return [
			"#[test]",
			"fn v1_tags() {",
			line("PP_BRIDGE_IN_V1", "IN_V1"),
			line("PP_BRIDGE_OUT_V1", "OUT_V1"),
			line("PP_BRIDGE_RAGEQUIT_V1", "RAGEQUIT_V1"),
			"}",
		].join("\n")
	},
	in: (s) =>
		sectionTest(
			"in",
			"(Field, Field, u128, Field)",
			s.in.map((c) => tuple([c.nullifier, c.changeCommitment, c.amount, c.content].map(n))),
			'        let (nullifier, change, amount, content) = cases[i];\n        assert(bridge_content_v1(nullifier, change, amount) == content, f"in[{i}]");',
		),
	out: (s) =>
		sectionTest(
			"out",
			"(Field, u128, Field)",
			s.out.map((c) => tuple([c.payee, c.amount, c.content].map(n))),
			'        let (payee, amount, content) = cases[i];\n        assert(exit_content_v1(EthAddress::from_field(payee), amount) == content, f"out[{i}]");',
		),
	ragequit: (s) =>
		sectionTest(
			"ragequit",
			"(Field, u128, Field, Field)",
			s.ragequit.map((c) => tuple([c.payee, c.amount, c.label, c.content].map(n))),
			'        let (payee, amount, label, content) = cases[i];\n        assert(ragequit_content_v1(EthAddress::from_field(payee), amount, label) == content, f"ragequit[{i}]");',
		),
	hash1: (s) =>
		sectionTest(
			"hash1",
			"(Field, Field)",
			s.hash1.map((c) => tuple([c.x, c.out].map(n))),
			'        let (x, out) = cases[i];\n        assert(hash_1([x]) == out, f"hash1[{i}]");',
		),
	hash2: (s) =>
		sectionTest(
			"hash2",
			"(Field, Field, Field)",
			s.hash2.map((c) => tuple([c.a, c.b, c.out].map(n))),
			'        let (a, b, out) = cases[i];\n        assert(hash_2([a, b]) == out, f"hash2[{i}]");',
		),
	commitment: (s) =>
		sectionTest(
			"commitment",
			"(Field, Field, Field)",
			s.commitment.map((c) => tuple([c.precommitment, c.label, c.commitment].map(n))),
			'        let (precommitment, label, commitment) = cases[i];\n        assert(hash_2([precommitment, label]) == commitment, f"commitment[{i}]");',
		),
	aspLeaf: (s) =>
		sectionTest(
			"asp_leaf",
			"(Field, Field)",
			s.aspLeaf.map((c) => tuple([c.label, c.leaf].map(n))),
			'        let (label, leaf) = cases[i];\n        assert(hash_1([label]) == leaf, f"aspLeaf[{i}]");',
		),
	leanImt: (s) =>
		sectionTest(
			"lean_imt",
			"(Field, Field, Field, LabelPath)",
			s.leanImt.map((c) => tuple([n(c.label), n(c.leaf), n(c.root), path(c)])),
			[
				"        let (label, leaf, root, path) = cases[i];",
				'        assert(hash_1([label]) == leaf, f"leanImt[{i}]");',
				'        assert(lean_imt_root(leaf, path) == root, f"leanImt[{i}]");',
				"        assert_lean_imt_member(leaf, path, root);",
			].join("\n"),
		),
	combinedRoot: (s) =>
		sectionTest(
			"combined_root",
			"(Field, Field, Field, Field, Field, LabelPath)",
			s.combinedRoot.map((c) => tuple([n(c.label), n(c.leaf), n(c.poolRoot), n(c.birthRoot), n(c.root), path(c)])),
			[
				"        let (label, leaf, pool, birth, root, path) = cases[i];",
				'        assert(hash_1([label]) == leaf, f"combinedRoot[{i}]");',
				'        assert(hash_2([pool, birth]) == root, f"combinedRoot[{i}]");',
				'        assert(lean_imt_root(leaf, path) == root, f"combinedRoot[{i}]");',
				"        assert_lean_imt_member(leaf, path, root);",
			].join("\n"),
		),
	claimSecretHash: (s) =>
		sectionTest(
			"claim_secret_hash",
			"(Field, Field, Field, Field)",
			s.claimSecretHash.map((c) => tuple([c.salt, c.recipient, c.secret, c.secretHash].map(n))),
			[
				"        let (salt, recipient, secret, secret_hash) = cases[i];",
				'        assert(derive_claim_secret(salt, AztecAddress::from_field(recipient)) == secret, f"claimSecretHash[{i}]");',
				'        assert(compute_secret_hash([secret]) == secret_hash, f"claimSecretHash[{i}]");',
			].join("\n"),
		),
	birth: (s) =>
		sectionTest(
			"birth",
			"(Field, Field, u128, Field, Field, Field, Field, Field)",
			s.birth.map((c) =>
				tuple([c.token, c.owner, c.amount, c.birthSecret, c.label, c.nullifier, c.siloedNullifier, c.birthId].map(n)),
			),
			[
				"        let (token, owner, amount, secret, label, nullifier, siloed, id) = cases[i];",
				"        let (token, owner) = (AztecAddress::from_field(token), AztecAddress::from_field(owner));",
				'        assert(birth_label(token, owner, amount, secret) == label, f"birth[{i}]");',
				'        assert(birth_nullifier(owner, secret) == nullifier, f"birth[{i}]");',
				'        assert(compute_siloed_nullifier(token, nullifier) == siloed, f"birth[{i}]");',
				'        assert(birth_id(label, secret) == id, f"birth[{i}]");',
			].join("\n"),
		),
	request: (s) =>
		sectionTest(
			"request",
			"(Field, Field, Field, Field, Field, Field, Field, Field, Field, Field, Field, Field, Field)",
			s.request.map((c) =>
				tuple(
					[
						c.token,
						c.birthSecret,
						c.key,
						c.commitment,
						c.intake,
						c.label,
						c.nullifier,
						c.siloedNullifier,
						c.keyHash,
						c.validity,
						c.siloedValidity,
						c.completion,
						c.siloedCompletion,
					].map(n),
				),
			),
			[
				"        let (token, secret, key, commitment, intake, label, nullifier, siloed, key_hash, validity, siloed_validity, completion, siloed_completion) = cases[i];",
				"        let (token, intake) = (AztecAddress::from_field(token), AztecAddress::from_field(intake));",
				'        assert(request_label(token, secret) == label, f"request[{i}]");',
				'        assert(request_nullifier(secret) == nullifier, f"request[{i}]");',
				'        assert(compute_siloed_nullifier(token, nullifier) == siloed, f"request[{i}]");',
				'        assert(request_key_hash(key) == key_hash, f"request[{i}]");',
				'        assert(request_validity(commitment, key_hash, intake) == validity, f"request[{i}]");',
				'        assert(compute_siloed_nullifier(token, validity) == siloed_validity, f"request[{i}]");',
				'        assert(request_completion(commitment) == completion, f"request[{i}]");',
				'        assert(compute_siloed_nullifier(token, completion) == siloed_completion, f"request[{i}]");',
			].join("\n"),
		),
	sealedRequest: (s) =>
		sectionTest(
			"sealed_request",
			"(Field, Field, Field, Field, Field, Field, Field, Field, Field, Field, Field, Field, Field)",
			s.sealedRequest.map((c) =>
				tuple(
					[
						c.token,
						c.shared,
						c.key,
						c.commitment,
						c.intake,
						c.ephX,
						c.secret,
						c.label,
						c.keyHash,
						c.validity,
						c.siloedValidity,
						c.ephemeral,
						c.siloedEphemeral,
					].map(n),
				),
			),
			[
				"        let (token, shared, key, commitment, intake, eph_x, secret, label, key_hash, validity, siloed_validity, ephemeral, siloed_ephemeral) = cases[i];",
				"        let (token, intake) = (AztecAddress::from_field(token), AztecAddress::from_field(intake));",
				'        assert(request_secret(shared) == secret, f"sealedRequest[{i}]");',
				'        assert(request_label(token, secret) == label, f"sealedRequest[{i}]");',
				'        assert(request_key_hash(key) == key_hash, f"sealedRequest[{i}]");',
				'        assert(request_sealed_validity(commitment, key_hash, intake, eph_x) == validity, f"sealedRequest[{i}]");',
				'        assert(compute_siloed_nullifier(token, validity) == siloed_validity, f"sealedRequest[{i}]");',
				'        assert(request_ephemeral_nullifier(eph_x) == ephemeral, f"sealedRequest[{i}]");',
				'        assert(compute_siloed_nullifier(token, ephemeral) == siloed_ephemeral, f"sealedRequest[{i}]");',
			].join("\n"),
		),
	noteCommitment: (s) =>
		sectionTest(
			"note_commitment",
			"(Field, Field, Field, Field)",
			s.noteCommitment.map((c) => tuple([c.owner, c.label, c.randomness, c.commitment].map(n))),
			'        let (owner, label, randomness, commitment) = cases[i];\n        assert(note_commitment(AztecAddress::from_field(owner), label, randomness) == commitment, f"noteCommitment[{i}]");',
		),
	noteHash: (s) =>
		sectionTest(
			"note_hash",
			"(Field, Field, Field, Field, u128, Field, Field, u32, Field, Field, Field, Field, Field, Field, Field, Field, Field)",
			s.noteHash.map((c) =>
				tuple([
					...[c.owner, c.label, c.randomness, c.storageSlot, c.value, c.contract, c.firstNullifier].map(n),
					String(c.noteIndex),
					...[
						c.nhkApp,
						c.commitment,
						c.noteHash,
						c.siloedNoteHash,
						c.nonce,
						c.uniqueNoteHash,
						c.nullifier,
						c.siloedNullifier,
						c.completionLogTag,
					].map(n),
				]),
			),
			[
				"        let (owner, label, randomness, slot, value, app, first_nullifier, index, nhk_app, commitment, note_hash, siloed, nonce, unique, nullifier, siloed_nullifier, log_tag) = cases[i];",
				"        let (owner, app) = (AztecAddress::from_field(owner), AztecAddress::from_field(app));",
				'        assert(note_commitment(owner, label, randomness) == commitment, f"noteHash[{i}]");',
				'        assert(compute_note_hash(slot, [commitment, value as Field]) == note_hash, f"noteHash[{i}]");',
				'        assert(compute_siloed_note_hash(app, note_hash) == siloed, f"noteHash[{i}]");',
				'        assert(compute_note_hash_nonce(first_nullifier, index) == nonce, f"noteHash[{i}]");',
				'        assert(compute_unique_note_hash(nonce, siloed) == unique, f"noteHash[{i}]");',
				'        assert(compute_note_nullifier(unique, [nhk_app]) == nullifier, f"noteHash[{i}]");',
				'        assert(compute_siloed_nullifier(app, nullifier) == siloed_nullifier, f"noteHash[{i}]");',
				'        assert(compute_log_tag(commitment, DOM_SEP__NOTE_COMPLETION_LOG_TAG) == log_tag, f"noteHash[{i}]");',
			].join("\n"),
		),
	messageNullifier: (s) =>
		sectionTest(
			"message_nullifier",
			"(Field, Field, Field, Field, Field)",
			s.messageNullifier.map((c) => tuple([c.messageHash, c.secret, c.contract, c.nullifier, c.siloedNullifier].map(n))),
			[
				"        let (message_hash, secret, app, nullifier, siloed) = cases[i];",
				'        assert(compute_l1_to_l2_message_nullifier(message_hash, [secret]) == nullifier, f"messageNullifier[{i}]");',
				'        assert(compute_siloed_nullifier(AztecAddress::from_field(app), nullifier) == siloed, f"messageNullifier[{i}]");',
			].join("\n"),
		),
	logTag: (s) =>
		sectionTest(
			"log_tag",
			"(Field, Field, Field)",
			s.logTag.map((c) => tuple([c.tag, c.contract, c.siloedTag].map(n))),
			'        let (tag, app, siloed) = cases[i];\n        assert(compute_siloed_private_log_first_field(AztecAddress::from_field(app), tag) == siloed, f"logTag[{i}]");',
		),
	validityDa: (s) =>
		sectionTest(
			"validity_da",
			"(BoundedVec<Field, MAX_VALIDITY_PAYLOAD>, [Field; 5], Field, Field)",
			s.validity.map((c) =>
				tuple([
					`BoundedVec::from_array([${c.payload.map(n).join(", ")}])`,
					`[${c.header.map(n).join(", ")}]`,
					n(c.token),
					n(c.siloedTag),
				]),
			),
			[
				"        let (payload, header, token, siloed_tag) = cases[i];",
				'        assert(header[0] == VALIDITY_DA_TAG_V1, f"validity[{i}]");',
				"        let ours = validity_header(payload);",
				"        for k in 0..VALIDITY_HEADER_LEN {",
				'            assert(ours[k] == header[k + 1], f"validity[{i}]");',
				"        }",
				"        let mut joined: BoundedVec<Field, MAX_VALIDITY_PAYLOAD> = BoundedVec::new();",
				"        for c in 0..MAX_VALIDITY_CHUNKS {",
				"            let chunk = validity_chunk(payload, c);",
				"            let left = if payload.len() > c * VALIDITY_FIELDS_PER_LOG { payload.len() - c * VALIDITY_FIELDS_PER_LOG } else { 0 };",
				'            assert(chunk.len() == if left < VALIDITY_FIELDS_PER_LOG { left } else { VALIDITY_FIELDS_PER_LOG }, f"validity[{i}]");',
				"            joined.extend_from_bounded_vec(chunk);",
				"        }",
				'        assert(joined == payload, f"validity[{i}]");',
				'        assert(compute_siloed_private_log_first_field(AztecAddress::from_field(token), VALIDITY_DA_TAG_V1) == siloed_tag, f"validity[{i}]");',
			].join("\n"),
		),
	// A reader's view of each published S1: the record its logs decode to, its digest, its signature under its key.
	validityRecord: (s) =>
		sectionTest(
			"validity_record",
			"(BoundedVec<Field, MAX_VALIDITY_PAYLOAD>, [Field; 5], Field, [u8; 32], [Field; 4], Field, Field)",
			s.validity.map((c) =>
				tuple([
					payloadOf(c.payload),
					`[${c.header.map(n).join(", ")}]`,
					n(c.siloedTag),
					bytes32(c.digest),
					keyHalves(c.signerKey),
					n(c.registrationLeafIndex),
					String(VALIDITY_KINDS[c.kind as ValidityKind]),
				]),
			),
			[
				"        let (payload, header, siloed_tag, digest, key, index, kind) = cases[i];",
				'        let record = decode_validity_payload(payload).expect(f"validity[{i}]");',
				'        assert(record.kind == kind, f"validity[{i}]");',
				'        assert(record.key == key, f"validity[{i}]");',
				'        assert(record.registration_leaf_index == index, f"validity[{i}]");',
				'        assert(validity_digest_v1(record) == digest, f"validity[{i}]");',
				'        assert(signature_verifies(record.key, record.r, record.s, record.v, digest), f"validity[{i}]");',
				"        let mut logs = s1_logs(siloed_tag, [header[1], header[2], header[3], header[4]], payload);",
				"        // A log under another tag is not the S1's.",
				"        logs[MAX_PRIVATE_LOGS_PER_TX - 1] = PrivateLog::new([siloed_tag + 1; PRIVATE_LOG_SIZE_IN_FIELDS], 3);",
				'        assert(validity_payload_from_logs(logs, siloed_tag).expect(f"validity[{i}]") == payload, f"validity[{i}]");',
			].join("\n"),
		),
	linkHash: (s) =>
		sectionTest(
			"link_hash",
			"(Field, Field, Field, Field, Field, Field, Field, [Field; 2])",
			s.linkHash.map((c) =>
				tuple([
					...[c.chainId, c.rollupVersion, c.teeRegistry, c.teeL2Recipient, c.hub, c.token, c.portal].map(n),
					halves(c.linkHash),
				]),
			),
			[
				"        let (chain_id, version, registry, recipient, hub, token, portal, link_hash) = cases[i];",
				"        let ours = link_hash_v1(",
				"            chain_id,",
				"            version,",
				"            EthAddress::from_field(registry),",
				"            AztecAddress::from_field(recipient),",
				"            AztecAddress::from_field(hub),",
				"            AztecAddress::from_field(token),",
				"            EthAddress::from_field(portal),",
				"        );",
				'        assert(ours == link_hash, f"linkHash[{i}]");',
			].join("\n"),
		),
	// Readers take a signature by verifying r ‖ s under the published key, never by recovering it.
	validitySignature: (s) =>
		sectionTest(
			"validity_signature",
			"(BoundedVec<Field, MAX_VALIDITY_PAYLOAD>, bool)",
			s.validitySignature.map((c) =>
				tuple([payloadOf(encodeValidityPayloadV1(recordOf(c as unknown as ValidityRow))), String(c.accepted)]),
			),
			[
				"        let (payload, accepted) = cases[i];",
				'        let record = decode_validity_payload(payload).expect(f"validitySignature[{i}]");',
				"        let digest = validity_digest_v1(record);",
				'        assert(signature_verifies(record.key, record.r, record.s, record.v, digest) == accepted, f"validitySignature[{i}]");',
			].join("\n"),
		),
	// Discovery's verdict on one output under its transaction's S1, over an L1→L2 tree holding one registration. A row
	// whose read fails is a test of its own, since a failed read stops the reader.
	validityDiscovery: (s) => {
		const rows = s.validityDiscovery.map((c, at) => ({ at, fails: Number(c.refusal) === DISCOVERY_READ_FAILS, row: discoveryCase(c) }))
		return [
			DISCOVERY_VERDICT,
			sectionTest(
				"validity_discovery",
				"(u32, DiscoveryCase)",
				rows.filter((r) => !r.fails).map((r) => `(${r.at}, ${r.row})`),
				'        let (at, c) = cases[i];\n        assert(discovery_verdict(at, c) == c.20, f"validityDiscovery[{at}]");',
			),
			...rows
				.filter((r) => r.fails)
				.map((r) =>
					[
						`#[test(should_fail_with = "${REGISTRATION_WITNESS_FAILS}")]`,
						`unconstrained fn v1_validity_discovery_read_fails_${r.at}() {`,
						`    let _ = discovery_verdict(${r.at}, ${r.row});`,
						"}",
					].join("\n"),
				),
		].join("\n\n")
	},
	registerSigner: (s) =>
		sectionTest(
			"register_signer",
			"([Field; 4], Field, Field, Field, Field, Field, Field, Field)",
			s.registerSigner.map((c) =>
				tuple([
					keyHalves(`0x${c.publicKeyX.slice(2)}${c.publicKeyY.slice(2)}` as Hex),
					...[c.teeRegistry, c.chainId, c.teeL2Recipient, c.rollupVersion, c.index, c.content, c.leaf].map(n),
				]),
			),
			[
				"        let (key, registry, chain_id, recipient, version, index, content, leaf) = cases[i];",
				'        assert(register_signer_content(key) == content, f"registerSigner[{i}]");',
				"        let ours = register_signer_leaf(",
				"            EthAddress::from_field(registry),",
				"            chain_id,",
				"            AztecAddress::from_field(recipient),",
				"            version,",
				"            key,",
				"            index,",
				"        );",
				'        assert(ours == leaf, f"registerSigner[{i}]");',
			].join("\n"),
		),
	// A payload prefix long enough to hold the anchor's and the kind's places, whatever words follow them. Whether the
	// case is screened comes from its kind's name, so the token's screened check is held to the word the spec writes.
	validityAnchor: (s) =>
		sectionTest(
			"validity_anchor",
			`([Field; ${ANCHOR_WINDOW}], Field, bool)`,
			s.validity.map((c) =>
				tuple([`[${c.payload.slice(0, ANCHOR_WINDOW).map(n).join(", ")}]`, n(c.anchorBlockHash), String(c.kind === "screened")]),
			),
			[
				"        let (prefix, anchor, screened) = cases[i];",
				'        assert(prefix[VALIDITY_ANCHOR_INDEX] == anchor, f"validity[{i}]");',
				'        assert((prefix[VALIDITY_KIND_INDEX] == VALIDITY_KIND_SCREENED) == screened, f"validity[{i}]");',
			].join("\n"),
		),
	blockHeader: (s) =>
		sectionTest(
			"block_header",
			`([Field; ${s.blockHeader[0]?.fields.length ?? 0}], Field)`,
			s.blockHeader.map((c) => tuple([`[${c.fields.map(n).join(", ")}]`, n(c.hash)])),
			'        let (fields, hash) = cases[i];\n        assert(BlockHeader::deserialize(fields).hash() == hash, f"blockHeader[{i}]");',
		),
}

/** `pp_hash::validity::REGISTRATION_WITNESS_FAILS`: a registration witness the reader's node returns does not hold. */
const REGISTRATION_WITNESS_FAILS = "pp discovery: a registration witness does not prove its leaf in the L1 to L2 tree"

type DiscoveryRow = Sections["validityDiscovery"][number]

/** One `validityDiscovery` row as a `DiscoveryCase`. */
const discoveryCase = (c: DiscoveryRow) =>
	tuple([
		payloadOf(c.payload),
		`[${c.header.map(n).join(", ")}]`,
		n(c.teeRegistry),
		n(c.teeL2Recipient),
		halves(c.linkHash),
		n(c.chainId),
		n(c.rollupVersion),
		n(c.siloedNoteHash),
		`BoundedVec::<Field, MAX_NULLIFIERS_PER_TX>::from_array([${c.nullifiers.map(n).join(", ")}])`,
		`BoundedVec::<Field, MAX_NOTE_HASHES_PER_TX>::from_array([${c.noteHashes.map(n).join(", ")}])`,
		`BoundedVec::<Field, MAX_L2_TO_L1_MSGS_PER_TX>::from_array([${c.exits.map(n).join(", ")}])`,
		n(c.registeredLeaf),
		n(c.registeredIndex),
		n(c.witnessIndex),
		String(c.rootMatches),
		String(c.anchorArchived),
		String(Number(c.anchorNumber)),
		String(BigInt(c.anchorTime)),
		n(c.landedHash),
		String(BigInt(c.landedTime)),
		String(Number(c.refusal)),
	])

/**
 * `output_refusal` on one row: the effect it describes, an L1→L2 tree holding the row's leaf at `registered_index`
 * whose witness names `witness_index`, and the reader's archive holding the S1's anchor at `anchor_number` when
 * `anchor_archived`, with the landing block one past it.
 */
const DISCOVERY_VERDICT = [
	"type DiscoveryCase = (BoundedVec<Field, MAX_VALIDITY_PAYLOAD>, [Field; VALIDITY_HEADER_LEN], Field, Field, [Field; 2], Field, Field, Field, BoundedVec<Field, MAX_NULLIFIERS_PER_TX>, BoundedVec<Field, MAX_NOTE_HASHES_PER_TX>, BoundedVec<Field, MAX_L2_TO_L1_MSGS_PER_TX>, Field, Field, Field, bool, bool, u32, u64, Field, u64, u8);",
	"",
	"unconstrained fn discovery_verdict(at: u32, c: DiscoveryCase) -> u8 {",
	"    let (payload, header, registry, recipient, link_hash, chain_id, version, note, nullifiers, note_hashes, exits, leaf, registered_index, witness_index, root_matches, anchor_archived, anchor_number, anchor_time, landed_hash, landed_time, _) =",
	"        c;",
	"    let siloed_tag = compute_siloed_private_log_first_field(AztecAddress::from_field(0x70), VALIDITY_DA_TAG_V1);",
	"    let mut effect = TxEffect::empty();",
	"    if payload.len() > 0 {",
	"        effect.private_logs = s1_logs(siloed_tag, header, payload);",
	"    }",
	"    for k in 0..nullifiers.len() {",
	"        effect.nullifiers[k] = nullifiers.get(k);",
	"    }",
	"    for k in 0..note_hashes.len() {",
	"        effect.note_hashes[k] = note_hashes.get(k);",
	"    }",
	"    for k in 0..exits.len() {",
	"        effect.l2_to_l1_msgs[k] = exits.get(k);",
	"    }",
	"    let path = [0; L1_TO_L2_MSG_TREE_HEIGHT];",
	"    let root = root_from_sibling_path(leaf, registered_index, path) + if root_matches { 0 } else { 1 };",
	"    let witness_of = |l: Field| if l == leaf { Option::some((witness_index, path)) } else { Option::none() };",
	"    let link = DiscoveryLink {",
	"        tee_registry: EthAddress::from_field(registry),",
	"        tee_l2_recipient: AztecAddress::from_field(recipient),",
	"        link_hash,",
	"    };",
	"    // The reader's archive holds the S1's anchor at `anchor_number` when `anchor_archived`; the landing block is one past it.",
	"    let anchor_hash = decode_validity_payload(payload).map(|r| r.anchor_block_hash).unwrap_or(0);",
	"    let landed_number = anchor_number + 1;",
	"    let chain = ChainView {",
	"        archived: |h: Field| if anchor_archived & (h == anchor_hash) { Option::some(anchor_number) } else { Option::none() },",
	"        time_of: |number: u32, h: Field| {",
	"            if (number == anchor_number) & (h == anchor_hash) {",
	"                anchor_time",
	"            } else {",
	'                assert((number == landed_number) & (h == landed_hash), f"validityDiscovery[{at}] time_of");',
	"                landed_time",
	"            }",
	"        },",
	"        landed: (landed_number, landed_hash),",
	`        spend_window: ${SPEND_WINDOW},`,
	"    };",
	"    output_refusal(link, note, effect, siloed_tag, chain_id, version, root, witness_of, chain)",
	"}",
].join("\n")

const ANCHOR_WINDOW = 8

const arg = (r: Rejection, k: string) => n(r.args[k] as string)
const wordPayee = (r: Rejection) => `EthAddress::deserialize([${arg(r, "payee")}])`

const REJECTION_CALLS: Partial<Record<Rejection["fn"], (r: Rejection) => string>> = {
	bridgeContent: (r) => `bridge_content_v1(${arg(r, "nullifier")}, ${arg(r, "changeCommitment")}, ${arg(r, "amount")})`,
	// Deserialize, not from_field: from_field would reject a wide payee before the encoder sees it.
	exitContent: (r) => `exit_content_v1(${wordPayee(r)}, ${arg(r, "amount")})`,
	ragequitContent: (r) => `ragequit_content_v1(${wordPayee(r)}, ${arg(r, "amount")}, ${arg(r, "label")})`,
	leanImtRoot: (r) => `lean_imt_root(${arg(r, "leaf")}, ${path(r.args as never)})`,
	assertLeanImtMember: (r) => `assert_lean_imt_member(${arg(r, "leaf")}, ${path(r.args as never)}, ${arg(r, "root")})`,
	decodeValidityPayload: (r) => `decode_validity_payload(${payloadOf(r.args.payload as string[])}).expect(f"DaMalformed")`,
}

export const rejectionTestName = (r: Rejection, i: number) => `v1_rejection_${String(i).padStart(2, "0")}_${r.name}`

function rejectionTests(s: Sections): string[] {
	return s.rejections.flatMap((r, i) => {
		if (!r.langs.includes("nr")) return []
		const call = REJECTION_CALLS[r.fn]
		if (call === undefined) throw new Error(`rejections[${i}]: no Noir call for ${r.fn}`)
		return [`#[test(should_fail_with = "${r.error}")]\nunconstrained fn ${rejectionTestName(r, i)}() {\n    let _ = ${call(r)};\n}`]
	})
}

/** The generated Noir test names, in file order, read from the rendered file so no list of them can drift from it. */
export function noirTestNames(s: Sections): string[] {
	return [...renderNoir(s).matchAll(/^(?:unconstrained )?fn (v1_\w+)\(\)/gm)].map((m) => m[1] as string)
}

const HEADER = `// Generated by packages/bridge-spec/vectors/gen.ts from the corpus that also renders
// packages/bridge-spec/vectors/v1.json. Do not edit: run \`bun run --cwd packages/bridge-spec vectors\`.
// A failing assertion names the JSON section and index of the vector.

use aztec::hash::{compute_l1_to_l2_message_nullifier, compute_secret_hash, compute_siloed_nullifier};
use aztec::note::partial_note::DOM_SEP__NOTE_COMPLETION_LOG_TAG;
use aztec::note::utils::{compute_note_hash, compute_note_nullifier};
use aztec::protocol::abis::private_log::PrivateLog;
use aztec::protocol::address::{AztecAddress, EthAddress};
use aztec::protocol::blob_data::TxEffect;
use aztec::protocol::constants::{
    L1_TO_L2_MSG_TREE_HEIGHT, MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX,
    MAX_PRIVATE_LOGS_PER_TX, PRIVATE_LOG_SIZE_IN_FIELDS,
};
use aztec::protocol::hash::{
    compute_log_tag, compute_note_hash_nonce, compute_siloed_note_hash, compute_siloed_private_log_first_field,
    compute_unique_note_hash,
};
use aztec::protocol::merkle_tree::root::root_from_sibling_path;
use aztec::protocol::traits::{Deserialize, Empty, FromField};
use bridge_message::{
    bridge_content_v1, exit_content_v1, PP_BRIDGE_IN_V1, PP_BRIDGE_OUT_V1, PP_BRIDGE_RAGEQUIT_V1, ragequit_content_v1,
};
use claim_secret_lib::derive_claim_secret;
use pp_hash::{assert_lean_imt_member, hash_1, hash_2, LabelPath, lean_imt_root};
use pp_hash::link::link_hash_v1;
use pp_hash::birth::{
    birth_id, birth_label, birth_nullifier, note_commitment, request_completion, request_ephemeral_nullifier,
    request_key_hash, request_label, request_nullifier, request_sealed_validity, request_secret, request_validity,
};
use pp_hash::validity::{
    ChainView, decode_validity_payload, DiscoveryLink, output_refusal, register_signer_content, register_signer_leaf,
    signature_verifies, validity_digest_v1, validity_payload_from_logs,
};
use pp_hash::validity_da::{
    MAX_VALIDITY_CHUNKS, MAX_VALIDITY_PAYLOAD, VALIDITY_DA_TAG_V1, VALIDITY_FIELDS_PER_LOG, VALIDITY_HEADER_LEN,
    validity_chunk, validity_chunk_count, validity_header,
};
use aztec::protocol::abis::block_header::BlockHeader;
use aztec::protocol::traits::Hash;
use pp_hash::validity_da::{VALIDITY_ANCHOR_INDEX, VALIDITY_KIND_INDEX, VALIDITY_KIND_SCREENED};

/// A transaction's private logs publishing \`payload\` under \`siloed_tag\`: its header, then its chunks in order.
unconstrained fn s1_logs(
    siloed_tag: Field,
    header: [Field; VALIDITY_HEADER_LEN],
    payload: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>,
) -> [PrivateLog; MAX_PRIVATE_LOGS_PER_TX] {
    let mut logs: [PrivateLog; MAX_PRIVATE_LOGS_PER_TX] = [PrivateLog::empty(); MAX_PRIVATE_LOGS_PER_TX];
    let mut h = [0; PRIVATE_LOG_SIZE_IN_FIELDS];
    h[0] = siloed_tag;
    for k in 0..VALIDITY_HEADER_LEN {
        h[k + 1] = header[k];
    }
    logs[0] = PrivateLog::new(h, 1 + VALIDITY_HEADER_LEN);
    for c in 0..MAX_VALIDITY_CHUNKS {
        let chunk = validity_chunk(payload, c);
        if chunk.len() > 0 {
            let mut f = [0; PRIVATE_LOG_SIZE_IN_FIELDS];
            f[0] = siloed_tag;
            for k in 0..VALIDITY_FIELDS_PER_LOG {
                if k < chunk.len() {
                    f[k + 1] = chunk.get_unchecked(k);
                }
            }
            logs[1 + c] = PrivateLog::new(f, 1 + chunk.len());
        }
    }
    logs
}
`

export function renderNoir(s: Sections): string {
	const order = [
		"tags",
		"in",
		"out",
		"ragequit",
		"hash1",
		"hash2",
		"commitment",
		"aspLeaf",
		"leanImt",
		"combinedRoot",
		"claimSecretHash",
		"birth",
		"request",
		"sealedRequest",
		"noteCommitment",
		"noteHash",
		"messageNullifier",
		"logTag",
		"linkHash",
		"validityDa",
		"validityRecord",
		"validitySignature",
		"registerSigner",
		"validityDiscovery",
		"validityAnchor",
		"blockHeader",
	]
	const tests = order.map((k) => (SECTION_TESTS[k] as (s: Sections) => string)(s))
	return `${HEADER}\n${[...tests, ...rejectionTests(s)].join("\n\n")}\n`
}
