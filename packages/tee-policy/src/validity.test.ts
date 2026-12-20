import { readFileSync } from "node:fs"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { type ContractArtifact, FunctionSelector, getAllFunctionAbis, loadContractArtifact } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { linkHashV1 } from "@pp/bridge-spec/aztec/link"
import { describe, expect, it } from "vitest"
import { type ClaimsChange, claimsWorld, type Deposit, expectedLists } from "../fixtures/claims-world"
import { HUB_CONSTRUCTOR, TOKEN_CONSTRUCTOR } from "./link"
import type { ValidityRequestV1 } from "./policy-signer"
import { CLAIM_REFUSALS, KIND_REFUSALS, LINK_REFUSALS, ValidityRefusedError } from "./refusals"
import { checkValidity, PRIVATE_BALANCES_SLOT } from "./validity"

type Hex = `0x${string}`

const refusal = (req: ValidityRequestV1): Promise<string | undefined> =>
	checkValidity(req).then(
		() => undefined,
		(e) => (e instanceof ValidityRefusedError ? e.code : `threw ${e}`),
	)

const artifact = (path: string): ContractArtifact =>
	loadContractArtifact(JSON.parse(readFileSync(new URL(`../../../contracts/bridge/aztec/${path}`, import.meta.url), "utf8")))

const CLASSES = {
	hub: artifact("token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json"),
	token: artifact("labelled_token/target/labelled_token-LabelledToken.json"),
}
const world = (deposits?: Deposit[] | number, change?: ClaimsChange) => claimsWorld(CLASSES, deposits, change)

const constructorSelector = async (artifact: ContractArtifact) => {
	const c = getAllFunctionAbis(artifact).find((f) => f.name === "constructor")!
	return (await FunctionSelector.fromNameAndParameters(c.name, c.parameters)).toString()
}

describe("checkValidity, claims", () => {
	it("signs a batch of claims: each message's siloed nullifier and each mint's siloed note hash, as the client derives them", async () => {
		const w = await world(3)
		const body = await checkValidity(w.request)
		expect(body).toEqual({
			linkHash: linkHashV1(w.core),
			anchorBlockHash: (await w.anchor.hash()).toString(),
			...(await expectedLists(w)),
			exitMessageHashes: [],
		})
	})

	it("derives the hub and token as the compiled classes do, and lists notes in their balance slot", async () => {
		expect(HUB_CONSTRUCTOR.toString()).toBe(await constructorSelector(CLASSES.hub))
		expect(TOKEN_CONSTRUCTOR.toString()).toBe(await constructorSelector(CLASSES.token))
		const slot = (CLASSES.token as unknown as { storageLayout: Record<string, { slot: Fr }> }).storageLayout.private_balances!.slot
		expect(slot.toBigInt()).toBe(PRIVATE_BALANCES_SLOT)
	})

	it("refuses every request that does not fit its kind or its deployment, with the first check's code", async () => {
		const w = await world(2)
		const r = w.request
		const other = await AztecAddress.random()
		const [c0, c1] = r.claims as [ValidityRequestV1["claims"][0], ValidityRequestV1["claims"][0]]
		const [o0, o1] = r.outputs as [ValidityRequestV1["outputs"][0], ValidityRequestV1["outputs"][0]]
		const sentElsewhere = await world(w.deposits, {
			sentFrom: { portal: "0x00000000000000000000000000000000000b0b0b", chainId: 31337n },
		})
		const registeredElsewhere = await world(w.deposits, { registeredPortal: "0x00000000000000000000000000000000000b0b0b" })
		const zeroLabel = await world([{ ...w.deposits[0]!, label: 0n }])
		const twin = await world([w.deposits[0]!, { ...w.deposits[0]!, nullifier: w.deposits[0]!.nullifier + 1n }])
		const exit = {
			kind: "screened" as const,
			payee: "0x00000000000000000000000000000000000000ee" as Hex,
			parts: [{ label: c0.label, amount: 1n }],
		}
		const cases: [string, ValidityRequestV1, string][] = [
			["a ragequit", { ...r, kind: "ragequit" }, "S1_KIND_UNSIGNED"],
			["a screened request", { ...r, kind: "screened" }, "S1_KIND_UNSIGNED"],
			["no claim", { ...r, claims: [], outputs: [] }, "S1_KIND_PARTS"],
			["an exit beside the claims", { ...r, exits: [exit] }, "S1_KIND_PARTS"],
			["an ASP part beside the claims", { ...r, asp: { liveness: undefined as never, members: [] } }, "S1_KIND_PARTS"],
			["a rollup version no actor names", { ...r, core: { ...r.core, rollupVersion: 2n ** 53n } }, "S1_LINK_MALFORMED"],
			[
				"a hub preimage under another salt",
				{ ...r, proof: { ...r.proof, hubPreimage: { ...r.proof.hubPreimage, salt: new Fr(7n) } } },
				"S1_LINK_HUB",
			],
			[
				"a factory word past an L1 address",
				{
					...r,
					proof: {
						...r.proof,
						hubPreimage: { ...r.proof.hubPreimage, constructorArgs: [w.hubArgs[0]!, new Fr(1n << 160n), w.hubArgs[2]!] },
					},
				},
				"S1_LINK_HUB",
			],
			[
				"a portal the factory did not register",
				{ ...r, core: { ...r.core, portal: "0x00000000000000000000000000000000000b0b0b" } },
				"S1_LINK_REGISTER",
			],
			["a registration naming another portal", registeredElsewhere.request, "S1_LINK_REGISTER"],
			["other metadata", { ...r, proof: { ...r.proof, metadata: { ...r.proof.metadata, decimals: 18 } } }, "S1_LINK_REGISTER"],
			["the registration at another leaf", { ...r, proof: { ...r.proof, register: c0.message } }, "S1_LINK_REGISTER"],
			["a token the hub does not derive", { ...r, core: { ...r.core, token: other.toString() as Hex } }, "S1_LINK_TOKEN"],
			["a claim by another recipient", { ...r, claims: [{ ...c0, recipient: other }, c1] }, "S1_CLAIM_MESSAGE"],
			["a claim under another label", { ...r, claims: [c0, { ...c1, label: new Fr(c1.label.toBigInt() + 1n) }] }, "S1_CLAIM_MESSAGE"],
			["a claim of another amount", { ...r, claims: [{ ...c0, amount: c0.amount + 1n }, c1] }, "S1_CLAIM_MESSAGE"],
			["a claim of no amount", { ...r, claims: [{ ...c0, amount: 0n }, c1] }, "S1_CLAIM_MESSAGE"],
			["a claim at another claim's leaf", { ...r, claims: [{ ...c0, message: c1.message }, c1] }, "S1_CLAIM_MESSAGE"],
			["messages from another portal", sentElsewhere.request, "S1_CLAIM_MESSAGE"],
			["a mint to another owner", { ...r, outputs: [{ ...o0, owner: other }, o1] }, "S1_CLAIM_OUTPUT"],
			["a mint under another label", { ...r, outputs: [o0, { ...o1, label: c0.label }] }, "S1_CLAIM_OUTPUT"],
			["a mint of another amount", { ...r, outputs: [{ ...o0, value: o0.value - 1n }, o1] }, "S1_CLAIM_OUTPUT"],
			["mints out of order", { ...r, outputs: [o1, o0] }, "S1_CLAIM_OUTPUT"],
			["a missing mint", { ...r, outputs: [o0] }, "S1_CLAIM_OUTPUT"],
			["an extra note", { ...r, outputs: [o0, o1, o1] }, "S1_CLAIM_OUTPUT"],
			["one claim twice", { ...r, claims: [c0, c0], outputs: [o0, { ...o0, randomness: new Fr(9n) }] }, "S1_NULLIFIER_REPEATED"],
			[
				"two mints with one note hash",
				{ ...twin.request, outputs: [twin.request.outputs[0]!, twin.request.outputs[0]!] },
				"S1_OUTPUT_REPEATED",
			],
			["a claim of label 0", zeroLabel.request, "S1_LABEL_RANGE"],
		]
		for (const [name, req, code] of cases) expect(await refusal(req), name).toBe(code)
		const named = new Set(cases.map(([, , code]) => code))
		for (const code of [...KIND_REFUSALS, ...LINK_REFUSALS, ...CLAIM_REFUSALS]) expect(named, `a case for ${code}`).toContain(code)
	})
})
