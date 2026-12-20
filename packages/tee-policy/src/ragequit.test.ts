import { readFileSync } from "node:fs"
import { type ContractArtifact, loadContractArtifact } from "@aztec-labs/stdlib/abi"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { describe, expect, it } from "vitest"
import { fixtureSecretKey } from "../fixtures/accounts"
import { type RagequitChange, ragequitWorld } from "../fixtures/ragequit-world"
import { headerAt, SYNTHETIC_CORE } from "../fixtures/synthetic"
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

const refusal = (req: ValidityRequestV1): Promise<string | undefined> =>
	checkValidity(req).then(
		() => undefined,
		(e) => (e instanceof ValidityRefusedError ? e.code : `threw ${e}`),
	)

describe("checkValidity, ragequit", () => {
	it("signs a ragequit: the spend's nullifier under its owner's key, the change's hash and the exit's message", async () => {
		const w = await world()
		const body = await checkValidity(w.request)
		expect(body).toMatchObject(w.expected)
		expect(body.anchorBlockHash).toBe((await w.anchor.hash()).toString())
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
		const reordered = new MembershipWitness(ARCHIVE_HEIGHT, 4n, w.archive.path(4n) as never)
		const cases: [string, ValidityRequestV1 | Promise<ValidityRequestV1>, string][] = [
			["a screened request", { ...r, kind: "screened" }, "S1_KIND_UNSIGNED"],
			["no spend", { ...r, spends: [] }, "S1_KIND_PARTS"],
			["no exit", { ...r, exits: [] }, "S1_KIND_PARTS"],
			["a screened exit", { ...r, exits: [{ ...exit!, kind: "screened" }] }, "S1_KIND_PARTS"],
			["an exit of two parts", { ...r, exits: [{ ...exit!, parts: [...exit!.parts, ...exit!.parts] }] }, "S1_KIND_PARTS"],
			["an ASP part", { ...r, asp: { liveness: undefined as never, members: [] } }, "S1_KIND_PARTS"],
			[
				"another account's key",
				withSpend({ binder: { kind: "masterNhk", nhkM: deriveMasterNullifierHidingSecretKey(fixtureSecretKey(1)) } }),
				"S1_BINDER",
			],
			[
				"T0's header at another block's leaf",
				withCreation({
					tx: {
						...spend.creation.tx,
						anchorRelation: { kind: "txBlockIsAncestorOfAnchor", archiveMembershipWitness: reordered },
					},
				}),
				"S1_INPUT_TX",
			],
			[
				"T0's effect at another leaf",
				withCreation({ tx: { ...spend.creation.tx, txEffectsHints: { ...hints, leafIndex: hints.leafIndex + 1n } } }),
				"S1_INPUT_TX",
			],
			["T0 with no S1", changed({ logs: () => [] }), "S1_INPUT_S1_MISSING"],
			["T0 with two S1s", changed({ logs: (l) => [...l, ...l] }), "S1_INPUT_S1_MANY"],
			["T0 with an S1 missing a chunk", changed({ logs: (l) => l.slice(0, -1) }), "S1_INPUT_S1_MALFORMED"],
			["an S1 for another link", changed({ s1Core: () => SYNTHETIC_CORE }), "S1_INPUT_S1_INVALID"],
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
			["an S1 anchored outside the archive", changed({ s1Anchor: () => headerAt(6) }), "S1_INPUT_ANCHOR"],
			[
				"an S1 anchor witness that does not fold",
				withCreation({ s1Anchor: { ...spend.creation.s1Anchor, siblingPath: spend.creation.reg.archive.siblingPath } }),
				"S1_INPUT_ANCHOR",
			],
			["change to another owner", { ...r, outputs: [{ ...out!, owner: await AztecAddress.random() }] }, "S1_RAGEQUIT_OWNER"],
			["the same spend twice", { ...r, spends: [spend, spend] }, "S1_NULLIFIER_REPEATED"],
			["change past a note's value", { ...r, outputs: [{ ...out!, value: 2n ** 128n }] }, "S1_VALUE_RANGE"],
			["change that does not balance", { ...r, outputs: [{ ...out!, value: out!.value + 1n }] }, "S1_UNBALANCED"],
			[
				"an exit under another label",
				{ ...r, exits: [{ ...exit!, parts: [{ ...exit!.parts[0]!, label: new Fr(7n) }] }] },
				"S1_UNBALANCED",
			],
			["a payee that is the portal", { ...r, exits: [{ ...exit!, payee: r.core.portal }] }, "S1_EXIT_PAYEE"],
			["a zero payee", { ...r, exits: [{ ...exit!, payee: `0x${"0".repeat(40)}` }] }, "S1_EXIT_PAYEE"],
		]
		const got = await Promise.all(cases.map(async ([, req]) => refusal(await req)))
		expect(Object.fromEntries(cases.map(([name], i) => [name, got[i]]))).toEqual(
			Object.fromEntries(cases.map(([name, , code]) => [name, code])),
		)
		const named = new Set(cases.map(([, , code]) => code))
		for (const code of [...SPEND_REFUSALS, ...RAGEQUIT_REFUSALS, ...EXIT_REFUSALS]) expect(named, `a case for ${code}`).toContain(code)
	})
})
