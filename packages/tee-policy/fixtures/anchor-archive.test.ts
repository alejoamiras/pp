import { readFileSync } from "node:fs"
import { ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import { type ContractArtifact, loadContractArtifact } from "@aztec-labs/stdlib/abi"
import { describe, expect, it } from "vitest"
import type { ArchiveWitness, ValidityRequestV1 } from "../src/policy-signer"
import { checkSettle } from "../src/settle"
import { checkValidity } from "../src/validity"
import { ragequitWorld } from "./ragequit-world"
import { leafOf, settleWorld, sparseTree } from "./synthetic"

const artifact = (path: string): ContractArtifact =>
	loadContractArtifact(JSON.parse(readFileSync(new URL(`../../../contracts/bridge/aztec/${path}`, import.meta.url), "utf8")))

const CLASSES = {
	hub: artifact("token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json"),
	token: artifact("labelled_token/target/labelled_token-LabelledToken.json"),
}

describe("an S1 anchored outside the registered archive", () => {
	// A validity check reads no L1 state, so it signs over any chain whose every part folds. What keeps such an S1 from
	// paying or being spent is that settle and every later spend prove its anchor block into an archive L1 holds.
	it("is refused at settle and at the next spend, though the policy signed it over a chain that folds", async () => {
		const elsewhere = await ragequitWorld(CLASSES)
		const body = await checkValidity(elsewhere.request)
		const own = await sparseTree(ARCHIVE_HEIGHT, new Map([[5n, await leafOf(elsewhere.anchor)]]))
		const anchor: ArchiveWitness = { header: elsewhere.anchor, siblingPath: own.path(5n) as never }

		const settle = await settleWorld(elsewhere.core, { body, anchor })
		await expect(checkSettle(settle.request)).rejects.toMatchObject({ code: "S2_ANCHOR" })

		// The spend's note was created under an S1 the registered key signed with that anchor, proven into its own archive.
		const next = await ragequitWorld(CLASSES, { s1Anchor: () => elsewhere.anchor })
		const [spend] = next.request.spends
		const request: ValidityRequestV1 = { ...next.request, spends: [{ ...spend!, creation: { ...spend!.creation, s1Anchor: anchor } }] }
		await expect(checkValidity(request)).rejects.toMatchObject({ code: "S1_INPUT_ANCHOR" })
	})
})
