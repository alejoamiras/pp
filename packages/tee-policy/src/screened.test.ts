import { readFileSync } from "node:fs"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { type ContractArtifact, loadContractArtifact } from "@aztec-labs/stdlib/abi"
import { getContractClassFromArtifact } from "@aztec-labs/stdlib/contract"
import { aspRecordDigestV1 } from "@pp/bridge-spec/aztec/asp-record"
import { describe, expect, it } from "vitest"
import { LABEL } from "../fixtures/ragequit-world"
import { type ScreenedChange, SECOND_LABEL, screenedWorld } from "../fixtures/screened-world"
import { seededSigner } from "../fixtures/synthetic"
import type { ExitEntry, SpentNote, ValidityRequestV1 } from "./policy-signer"
import { ASP_LABEL_REFUSALS, CLASS_REFUSALS, SCREENED_REFUSALS, ValidityRefusedError } from "./refusals"
import { SCREENED_TOKEN_CLASSES } from "./screened"
import { checkValidity } from "./validity"

const artifact = (path: string): ContractArtifact =>
	loadContractArtifact(JSON.parse(readFileSync(new URL(`../../../contracts/bridge/aztec/${path}`, import.meta.url), "utf8")))

const CLASSES = {
	hub: artifact("token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json"),
	token: artifact("labelled_token/target/labelled_token-LabelledToken.json"),
}
const world = (change?: ScreenedChange) => screenedWorld(CLASSES, change)

type Hex = `0x${string}`

const refusal = (req: ValidityRequestV1): Promise<string | undefined> =>
	checkValidity(req).then(
		() => undefined,
		(e) => (e instanceof ValidityRefusedError ? e.code : `threw ${e}`),
	)

describe("checkValidity, screened", () => {
	it("lists exactly the compiled token's class as one that expires a screened transaction", async () => {
		expect(SCREENED_TOKEN_CLASSES).toEqual([(await getContractClassFromArtifact(CLASSES.token)).id.toString()])
	})

	it("signs a screened transfer, a one-part exit and a pair exit: the spends' nullifiers, the outputs' hashes and each exit's one message", async () => {
		const worlds = await Promise.all([
			world(),
			world({ shape: "pairExit" }),
			world({ shape: "oneExit" }),
			world({ signedBefore: 900n }),
			world({ inAnchor: true }),
			world({ rollupVersion: 7n }),
		])
		const bodies = await Promise.all(worlds.map((w) => checkValidity(w.request)))
		expect(bodies).toEqual(worlds.map((w) => w.expected))
		expect(bodies.map((b) => b.exitMessageHashes.length)).toEqual([0, 1, 1, 0, 0, 0])
	})

	it("refuses each part that breaks a rule, with that rule's code, the ASP check last", async () => {
		const w = await world()
		const pair = await world({ shape: "pairExit" })
		const r = w.request
		const p = pair.request
		const asp = r.asp!
		const [spend] = r.spends as [SpentNote]
		const [exit] = p.exits as [ExitEntry]
		const signedBy = (signature: Hex) => ({ ...r, asp: { ...asp, liveness: { ...asp.liveness, signature } } })
		const { record, signedAt, binding } = w.asp
		const claim = {
			...r,
			claims: [
				{
					salt: Fr.ZERO,
					recipient: w.owner.address,
					label: spend.label,
					changePrecommitment: Fr.ZERO,
					nullifier: Fr.ZERO,
					amount: 1n,
					message: spend.creation.reg.leaf,
				},
			],
		}
		const cases: [string, ValidityRequestV1 | Promise<ValidityRequestV1>, string][] = [
			["no spend", { ...r, spends: [] }, "S1_KIND_PARTS"],
			["a hub that names another token class", world({ tokenClass: new Fr(0x70c1n) }).then((x) => x.request), "S1_SCREENED_CLASS"],
			[
				"no spend, under another token class",
				world({ tokenClass: new Fr(0x70c1n) }).then((x) => ({ ...x.request, spends: [] })),
				"S1_KIND_PARTS",
			],
			["no ASP part", { ...r, asp: undefined }, "S1_KIND_PARTS"],
			["a claim beside the spends", claim, "S1_KIND_PARTS"],
			["a ragequit exit", { ...p, exits: [{ ...exit, kind: "ragequit" }] }, "S1_KIND_PARTS"],
			[
				"spends of two owners",
				world({ coOwner: true, coLabel: SECOND_LABEL, pool: [3n, LABEL, SECOND_LABEL, 7n] }).then(withSecond),
				"S1_SCREENED_OWNER",
			],
			["an exit to the portal", { ...p, exits: [{ ...exit, payee: r.core.portal }] }, "S1_EXIT_PAYEE"],
			[
				"a record another key signed",
				signedBy(seededSigner("pp.fixture.asp.other.v1").sign(digestOf(w, binding))),
				"S1_ASP_SIGNATURE",
			],
			[
				"a record signed for another registry",
				signedBy(w.asp.sign(record, signedAt, { ...binding, registry: r.core.hub })),
				"S1_ASP_SIGNATURE",
			],
			["a record signed for another chain", signedBy(w.asp.sign(record, signedAt, { ...binding, chainId: 1n })), "S1_ASP_SIGNATURE"],
			[
				"a record signed for another rollup version",
				signedBy(w.asp.sign(record, signedAt, { ...binding, rollupVersion: 2n })),
				"S1_ASP_SIGNATURE",
			],
			["a record older than the registry's window", world({ signedBefore: 901n }).then((x) => x.request), "S1_ASP_STALE"],
			["a record signed after the anchor", world({ signedBefore: -1n }).then((x) => x.request), "S1_ASP_STALE"],
			[
				"a label proven by another label's path",
				{ ...r, asp: { ...asp, members: [{ ...w.member(3n), label: spend.label }] } },
				"S1_ASP_NOT_MEMBER",
			],
			["no member for a spent label", { ...p, asp: { ...p.asp!, members: p.asp!.members.slice(0, 1) } }, "S1_ASP_LABELS"],
			["a member for a label nothing spends", { ...r, asp: { ...asp, members: [...asp.members, w.member(3n)] } }, "S1_ASP_LABELS"],
			["a spent label's member twice", { ...r, asp: { ...asp, members: [...asp.members, ...asp.members] } }, "S1_ASP_LABELS"],
			// As many members as spent labels, so only the labels themselves tell them apart.
			[
				"another listed label's member in place of the spent one's",
				{ ...r, asp: { ...asp, members: [w.member(3n)] } },
				"S1_ASP_LABELS",
			],
			[
				"one spent label's member twice in place of the other's",
				{ ...p, asp: { ...p.asp!, members: [p.asp!.members[0]!, p.asp!.members[0]!] } },
				"S1_ASP_LABELS",
			],
			[
				"unbalanced, under a record another key signed",
				{ ...signedBy(seededSigner("pp.fixture.asp.other.v1").sign(digestOf(w, binding))), outputs: r.outputs.slice(1) },
				"S1_UNBALANCED",
			],
		]
		const got = await Promise.all(cases.map(async ([, req]) => refusal(await req)))
		expect(Object.fromEntries(cases.map(([name], i) => [name, got[i]]))).toEqual(
			Object.fromEntries(cases.map(([name, , code]) => [name, code])),
		)
		const named = cases.map(([, , code]) => code)
		for (const code of [...CLASS_REFUSALS, ...SCREENED_REFUSALS, ...ASP_LABEL_REFUSALS]) expect(named, code).toContain(code)
	})
})

/** `x`'s request spending its second note as well, which another account owns, the change kept whole. */
function withSecond(x: Awaited<ReturnType<typeof world>>): ValidityRequestV1 {
	const r = x.request
	const second = { ...x.co!.fields, creation: x.creation }
	const back = { owner: x.co!.owner.address, label: second.label, value: second.value, randomness: new Fr(0x5ec0n) }
	return {
		...r,
		spends: [...r.spends, second],
		outputs: [...r.outputs, back],
		asp: { ...r.asp!, members: [...r.asp!.members, x.member(SECOND_LABEL)] },
	}
}

/** The digest of the world's record under `binding`, as its ASP key signs it. */
const digestOf = (w: Awaited<ReturnType<typeof world>>, binding: typeof w.asp.binding): Hex =>
	aspRecordDigestV1(binding, w.asp.record, w.asp.signedAt)
