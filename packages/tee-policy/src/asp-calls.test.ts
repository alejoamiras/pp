import { readFileSync } from "node:fs"
import { type ContractArtifact, loadContractArtifact } from "@aztec-labs/stdlib/abi"
import { describe, expect, it, vi } from "vitest"
import { claimsWorld, withEveryPart } from "../fixtures/claims-world"
import { ragequitWorld } from "../fixtures/ragequit-world"
import { screenedWorld } from "../fixtures/screened-world"
import { SYNTHETIC_CORE, settleWorld } from "../fixtures/synthetic"
import * as asp from "./asp"
import type { SettleRequestV2, ValidityRequestV1 } from "./policy-signer"
import { checkSettle } from "./settle"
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

/** How many times `check` calls into the ASP module, and whether it signed or which code it refused with. */
async function aspCalls(check: () => Promise<unknown>): Promise<[number, string]> {
	vi.mocked(asp.checkAspLiveness).mockClear()
	vi.mocked(asp.checkAspRecord).mockClear()
	const outcome = await check().then(
		() => "signed",
		(e: { code?: string }) => e.code ?? `threw ${e}`,
	)
	return [vi.mocked(asp.checkAspLiveness).mock.calls.length + vi.mocked(asp.checkAspRecord).mock.calls.length, outcome]
}

describe("calls into the ASP module", () => {
	it("makes one for a screened request, and none for a ragequit, a claim, ASP part or not, or a settle", async () => {
		const claims = await claimsWorld(CLASSES, 2)
		const ragequit = await ragequitWorld(CLASSES)
		const screened = await screenedWorld(CLASSES)
		const settles = async (kind: "ragequit" | "screened") => (await settleWorld(SYNTHETIC_CORE, { kind })).request
		const validity = (req: ValidityRequestV1) => () => checkValidity(req)
		const settle = (req: SettleRequestV2) => () => checkSettle(req)
		const checks: [string, () => Promise<unknown>][] = [
			["screened", validity(screened.request)],
			["claims", validity(claims.request)],
			["claims with an ASP part", validity({ ...claims.request, asp: screened.request.asp })],
			["claims with every part", validity(await withEveryPart(claims))],
			["ragequit", validity(ragequit.request)],
			["ragequit with an ASP part", validity({ ...ragequit.request, asp: screened.request.asp })],
			["a ragequit's settle", settle(await settles("ragequit"))],
			["a screened exit's settle", settle(await settles("screened"))],
		]
		const calls: Record<string, [number, string]> = {}
		for (const [name, check] of checks) calls[name] = await aspCalls(check)
		expect(calls).toEqual({
			screened: [1, "signed"],
			claims: [0, "signed"],
			"claims with an ASP part": [0, "S1_KIND_PARTS"],
			"claims with every part": [0, "S1_KIND_PARTS"],
			ragequit: [0, "signed"],
			"ragequit with an ASP part": [0, "S1_KIND_PARTS"],
			"a ragequit's settle": [0, "signed"],
			"a screened exit's settle": [0, "signed"],
		})
	})
})
