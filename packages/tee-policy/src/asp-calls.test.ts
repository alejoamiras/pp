import { readFileSync } from "node:fs"
import { type ContractArtifact, loadContractArtifact } from "@aztec-labs/stdlib/abi"
import { describe, expect, it, vi } from "vitest"
import { claimsWorld, withEveryPart } from "../fixtures/claims-world"
import { ragequitWorld } from "../fixtures/ragequit-world"
import { screenedWorld } from "../fixtures/screened-world"
import * as asp from "./asp"
import type { ValidityRequestV1 } from "./policy-signer"
import { checkValidity } from "./validity"

vi.mock("./asp", async (importOriginal) => {
	const real = await importOriginal<typeof import("./asp")>()
	return { ...real, checkAspLiveness: vi.fn(real.checkAspLiveness), checkAspRecord: vi.fn(real.checkAspRecord) }
})

const artifact = (path: string): ContractArtifact =>
	loadContractArtifact(JSON.parse(readFileSync(new URL(`../../../contracts/bridge/aztec/${path}`, import.meta.url), "utf8")))

const CLASSES = {
	hub: artifact("token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json"),
	token: artifact("labelled_token/target/labelled_token-LabelledToken.json"),
}

/** How many times `req` calls into the ASP module, whether the policy signs it or refuses it. */
async function aspCalls(req: ValidityRequestV1): Promise<number> {
	vi.mocked(asp.checkAspLiveness).mockClear()
	vi.mocked(asp.checkAspRecord).mockClear()
	await checkValidity(req).catch(() => undefined)
	return vi.mocked(asp.checkAspLiveness).mock.calls.length + vi.mocked(asp.checkAspRecord).mock.calls.length
}

describe("calls into the ASP module", () => {
	it("makes one for a screened request and none for a ragequit or a claim, ASP part or not", async () => {
		const claims = await claimsWorld(CLASSES, 2)
		const ragequit = await ragequitWorld(CLASSES)
		const screened = await screenedWorld(CLASSES)
		const requests: [string, ValidityRequestV1][] = [
			["screened", screened.request],
			["claims", claims.request],
			["claims with an ASP part", { ...claims.request, asp: screened.request.asp }],
			["claims with every part", await withEveryPart(claims)],
			["ragequit", ragequit.request],
			["ragequit with an ASP part", { ...ragequit.request, asp: screened.request.asp }],
		]
		const calls: Record<string, number> = {}
		for (const [name, req] of requests) calls[name] = await aspCalls(req)
		expect(calls).toEqual({
			screened: 1,
			claims: 0,
			"claims with an ASP part": 0,
			"claims with every part": 0,
			ragequit: 0,
			"ragequit with an ASP part": 0,
		})
	})
})
