import { readFileSync } from "node:fs"
import { type ContractArtifact, loadContractArtifact } from "@aztec-labs/stdlib/abi"
import { flipSignature } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { SPEND_WINDOW } from "@pp/bridge-spec/aztec/validity"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { derivePublicKeyFromSecretKey, deriveMasterNullifierHidingSecretKey, hashPublicKey, PublicKeys } from "@aztec-labs/stdlib/keys"
import { describe, expect, it } from "vitest"
import { fixtureSecretKey } from "../fixtures/accounts"
import { type RagequitChange, ragequitWorld, SIGNER_AT } from "../fixtures/ragequit-world"
import { headerAt, SYNTHETIC_CORE, seededSigner } from "../fixtures/synthetic"
import type { SpentNote, ValidityRequestV1 } from "./policy-signer"
import { EXIT_REFUSALS, RAGEQUIT_REFUSALS, SPEND_REFUSALS, ValidityRefusedError } from "./refusals"
import { checkValidity } from "./validity"

const artifact = (path: string): ContractArtifact =>
	loadContractArtifact(JSON.parse(readFileSync(new URL(`../../../contracts/bridge/aztec/${path}`, import.meta.url), "utf8")))

const CLASSES = {
	hub: artifact("token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json"),
	token: artifact("labelled_token/target/labelled_token-LabelledToken.json"),
}
const world = (change?: RagequitChange) => ragequitWorld(CLASSES, change)

type Hex = `0x${string}`

const malleated = (h: Hex) => flipSignature(Signature.fromString(h)).toString() as Hex

/** `spend`'s owner with its `npkMHash` replaced by the hash of the point at infinity, the public half of a zero `nhkM`. */
async function ownerAtInfinity(spend: SpentNote) {
	const npkMHash = await hashPublicKey(await derivePublicKeyFromSecretKey(GrumpkinScalar.ZERO))
	return await CompleteAddress.fromPublicKeysAndPartialAddress(
		PublicKeys.from({ ...spend.owner.publicKeys, npkMHash }),
		spend.owner.partialAddress,
	)
}

const refusal = (req: ValidityRequestV1): Promise<string | undefined> =>
	checkValidity(req).then(
		() => undefined,
		(e) => (e instanceof ValidityRefusedError ? e.code : `threw ${e}`),
	)

describe("checkValidity, ragequit", () => {
	it("signs a ragequit: the spend's nullifier under its owner's key, the change's hash and each exit's message", async () => {
		const changes: RagequitChange[] = [
			{},
			{ heldAt: [0] },
			{ heldAt: [2] },
			{ inAnchor: true },
			{ amounts: [40n] },
			{ amounts: [10n, 15n] },
			{ required: (n) => [n[0]!] },
			{ creationKind: "screened", creationLandsAfter: SPEND_WINDOW },
			{ creationKind: "claims", creationLandsAfter: 3n * 365n * 86_400n },
			{ creationKind: "ragequit", creationLandsAfter: 3n * 365n * 86_400n },
		]
		const worlds = await Promise.all(changes.map(world))
		const bodies = await Promise.all(worlds.map((w) => checkValidity(w.request)))
		expect(bodies).toEqual(worlds.map((w) => w.expected))
	})

	it("takes a spent note whose creating S1 names an exit its transaction does not send", async () => {
		const w = await world({ creationExits: [Fr.random()] })
		expect(w.request.spends[0]!.creation.tx.txEffectsHints.txEffect.l2ToL1Msgs).toEqual([])
		expect(await checkValidity(w.request)).toEqual(w.expected)
	})

	it("takes a spent note by its key's registration witness, whatever leaf index its creating S1 names", async () => {
		const w = await world({ creationRegistrationIndex: SIGNER_AT + 1n })
		expect(w.request.spends[0]!.creation.reg.leaf.leafIndex).toBe(SIGNER_AT)
		expect(await checkValidity(w.request)).toEqual(w.expected)
	})

	it("refuses each part that breaks a rule, with that rule's code", async () => {
		const w = await world()
		const r = w.request
		const [spend] = r.spends as [SpentNote]
		const [out] = r.outputs
		const [exit] = r.exits
		const withSpend = (change: Partial<SpentNote>): ValidityRequestV1 => ({ ...r, spends: [{ ...spend, ...change }] })
		const withCreation = (change: Partial<SpentNote["creation"]>) => withSpend({ creation: { ...spend.creation, ...change } })
		const hints = spend.creation.tx.txEffectsHints
		const changed = async (change: RagequitChange) => (await world(change)).request
		const co = await world({ coOwner: true })
		const otherBlock = { header: w.block3, siblingPath: w.archive.path(3n) as never }
		const message = new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, 0n, Array(L1_TO_L2_MSG_TREE_HEIGHT).fill(Fr.ZERO) as never)
		const claim = {
			salt: Fr.ZERO,
			recipient: w.owner.address,
			label: spend.label,
			changePrecommitment: Fr.ZERO,
			nullifier: Fr.ZERO,
			amount: 1n,
			message,
		}
		const record = { sequence: 1n, poolRoot: 1n, birthRoot: 1n, l1Block: 1n, rootTime: 1n, root: 1n, priorRoot: 1n }
		const liveness = { record, signedAt: 1n, signature: `0x${"11".repeat(65)}` as Hex }
		const cases: [string, ValidityRequestV1 | Promise<ValidityRequestV1>, string][] = [
			["a screened request", { ...r, kind: "screened" }, "S1_KIND_PARTS"],
			["no spend", { ...r, spends: [] }, "S1_KIND_PARTS"],
			["no exit", { ...r, exits: [] }, "S1_KIND_PARTS"],
			["a screened exit", { ...r, exits: [{ ...exit!, kind: "screened" }] }, "S1_KIND_PARTS"],
			["an exit of two parts", { ...r, exits: [{ ...exit!, parts: [...exit!.parts, ...exit!.parts] }] }, "S1_KIND_PARTS"],
			["a claim beside the spends", { ...r, claims: [claim] }, "S1_KIND_PARTS"],
			["an ASP part", { ...r, asp: { liveness, members: [] } }, "S1_KIND_PARTS"],
			[
				"another account's key",
				withSpend({ binder: { kind: "masterNhk", nhkM: deriveMasterNullifierHidingSecretKey(fixtureSecretKey(1)) } }),
				"S1_BINDER",
			],
			[
				"a zero key, for an owner that commits to its point",
				withSpend({ owner: await ownerAtInfinity(spend), binder: { kind: "masterNhk", nhkM: GrumpkinScalar.ZERO } }),
				"S1_BINDER",
			],
			["T0's block at an archive leaf that is not its number", changed({ archivedAt: 1n }), "S1_INPUT_TX"],
			[
				"T0's effect at another leaf",
				withCreation({ tx: { ...spend.creation.tx, txEffectsHints: { ...hints, leafIndex: hints.leafIndex + 1n } } }),
				"S1_INPUT_TX",
			],
			["T0 with no S1", changed({ logs: () => [] }), "S1_INPUT_S1_MISSING"],
			["T0 with two S1s", changed({ logs: (l) => [...l, ...l] }), "S1_INPUT_S1_MANY"],
			["T0 with an S1 missing a chunk", changed({ logs: (l) => l.slice(0, -1) }), "S1_INPUT_S1_MALFORMED"],
			["an S1 for another link", changed({ s1Core: () => SYNTHETIC_CORE }), "S1_INPUT_S1_INVALID"],
			["an S1 signed with its key's malleated twin", changed({ signature: malleated }), "S1_INPUT_S1_INVALID"],
			[
				"an S1 the registered key signs that publishes another key",
				changed({ signerKey: seededSigner("pp.fixture.unregistered.v1").publicKey }),
				"S1_INPUT_S1_INVALID",
			],
			["an S1 by an unregistered key", changed({ signer: "pp.fixture.unregistered.v1" }), "S1_INPUT_SIGNER"],
			[
				"a registration from a block outside the archive",
				withCreation({
					reg: { ...spend.creation.reg, archive: { header: w.anchor, siblingPath: spend.creation.reg.archive.siblingPath } },
				}),
				"S1_INPUT_SIGNER",
			],
			["a note S1 does not list", changed({ listed: () => [Fr.random()] }), "S1_INPUT_NOTE"],
			["a note S1 lists twice", changed({ listed: (h) => [h, h] }), "S1_INPUT_NOTE"],
			["a note T0 does not hold", changed({ heldAt: [] }), "S1_INPUT_NOTE"],
			["a note T0 holds at two indices", changed({ heldAt: [1, 2] }), "S1_INPUT_NOTE"],
			["a note of another value", withSpend({ value: spend.value + 1n }), "S1_INPUT_NOTE"],
			["an S1 whose required nullifiers T0 did not spend", changed({ required: () => [Fr.random()] }), "S1_INPUT_NULLIFIERS"],
			[
				"an S1 requiring one nullifier T0 spent and one it did not",
				changed({ required: (n) => [n[0]!, Fr.random()] }),
				"S1_INPUT_NULLIFIERS",
			],
			["an S1 anchored outside the archive", changed({ s1Anchor: () => headerAt(6) }), "S1_INPUT_ANCHOR"],
			["an S1 anchor witness of another archived block", withCreation({ s1Anchor: otherBlock }), "S1_INPUT_ANCHOR"],
			[
				"an S1 anchor witness that does not fold",
				withCreation({ s1Anchor: { ...spend.creation.s1Anchor, siblingPath: spend.creation.reg.archive.siblingPath } }),
				"S1_INPUT_ANCHOR",
			],
			[
				"a screened S1 whose transaction landed one second past its window",
				changed({ creationKind: "screened", creationLandsAfter: SPEND_WINDOW + 1n }),
				"S1_INPUT_EXPIRED",
			],
			[
				"a screened S1 whose transaction, in the anchor block itself, landed one second past its window",
				changed({ inAnchor: true, creationKind: "screened", creationLandsAfter: SPEND_WINDOW + 1n }),
				"S1_INPUT_EXPIRED",
			],
			["spends of two owners", { ...co.request, spends: [...co.request.spends, co.coSpend!] }, "S1_RAGEQUIT_OWNER"],
			["change to another owner", { ...r, outputs: [{ ...out!, owner: await AztecAddress.random() }] }, "S1_RAGEQUIT_OWNER"],
			["the same spend twice", { ...r, spends: [spend, spend] }, "S1_NULLIFIER_REPEATED"],
			["the same change twice", { ...r, outputs: [out!, out!] }, "S1_OUTPUT_REPEATED"],
			["change past a note's value", { ...r, outputs: [{ ...out!, value: 2n ** 128n }] }, "S1_VALUE_RANGE"],
			["change that does not balance", { ...r, outputs: [{ ...out!, value: out!.value + 1n }] }, "S1_UNBALANCED"],
			[
				"an exit under another label",
				{ ...r, exits: [{ ...exit!, parts: [{ ...exit!.parts[0]!, label: new Fr(7n) }] }] },
				"S1_UNBALANCED",
			],
			["a payee that is the portal", { ...r, exits: [{ ...exit!, payee: r.core.portal }] }, "S1_EXIT_PAYEE"],
			[
				"another account's key for a note T0 does not hold",
				changed({ heldAt: [] }).then((q) => ({
					...q,
					spends: [
						{ ...q.spends[0]!, binder: { kind: "masterNhk", nhkM: deriveMasterNullifierHidingSecretKey(fixtureSecretKey(1)) } },
					],
				})),
				"S1_BINDER",
			],
			[
				"an unregistered key's S1 that does not list the note",
				changed({ signer: "pp.fixture.unregistered.v1", listed: () => [Fr.random()] }),
				"S1_INPUT_SIGNER",
			],
			["a zero payee", { ...r, exits: [{ ...exit!, payee: `0x${"0".repeat(40)}` }] }, "S1_EXIT_PAYEE"],
		]
		const got = await Promise.all(cases.map(async ([, req]) => refusal(await req)))
		expect(Object.fromEntries(cases.map(([name], i) => [name, got[i]]))).toEqual(
			Object.fromEntries(cases.map(([name, , code]) => [name, code])),
		)
		const named = new Set(cases.map(([, , code]) => code))
		for (const code of [...SPEND_REFUSALS, ...RAGEQUIT_REFUSALS, ...EXIT_REFUSALS]) expect(named, `a case for ${code}`).toContain(code)
		// Each case builds its own chain world.
	}, 30_000)
})
