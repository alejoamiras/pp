import { ANVIL_MNEMONIC, anvilKey } from "@pp/bridge-core/sandbox"
import { DEMO_SENDER_INDEX } from "@pp/local-stack/accounts"
import { TEST_RECIPIENT_MARK } from "@pp/tee-seal"
import { DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { describe, expect, test } from "vitest"
import { CLAIM_S1_SENTINEL } from "../src/data/adapters/claim-s1"
import { EXIT_COSIGNER_SENTINEL } from "../src/data/adapters/exit-cosigner"
import { POLICY_COSIGNER_SENTINEL } from "../src/data/adapters/exit-cosigner.policy"
import { RAGEQUIT_S1_SENTINEL } from "../src/data/adapters/ragequit-s1"
import { SCREENED_EXIT_S1_SENTINEL } from "../src/data/adapters/screened-exit-s1"
import { SCREENED_S1_SENTINEL } from "../src/data/adapters/screened-s1"
import { type Kind, MARKERS, markerFindings, type Output } from "./stack-build-markers"

/** One output file holding every needle `MARKERS` asks of `kind`, as a build that meets them all would. */
const meeting = (kind: Kind): Output => ({
	file: "page.js",
	text: MARKERS.filter((m) => m.in.includes(kind))
		.map((m) => m.needle.toLowerCase())
		.join("\n"),
})
const holdingOnly = (needle: string): Output => ({ file: "extra.js", text: needle.toLowerCase() })
const KINDS: readonly Kind[] = ["local", "sealing", "remote", "testnet", "fixture"]
const carriedBy = (needle: string) => KINDS.filter((k) => MARKERS.some((m) => m.needle === needle && m.in.includes(k)))

describe("check-stack-build's markers", () => {
	// Fails if the build naming the enclave signer may ship without the policy co-signer or a spend's sealing, may ship
	// the local stack's exit co-signer or its enclave's key, or if any other build may ship any sealing module.
	test("the sealing build alone carries the policy co-signer and the sealing of the ragequit, the private send and the private withdrawal", () => {
		expect(
			[
				POLICY_COSIGNER_SENTINEL,
				RAGEQUIT_S1_SENTINEL,
				SCREENED_S1_SENTINEL,
				SCREENED_EXIT_S1_SENTINEL,
				CLAIM_S1_SENTINEL,
				EXIT_COSIGNER_SENTINEL,
				DEV_ENCLAVE_KEY.slice(2),
			].map(carriedBy),
		).toEqual([["sealing"], ["sealing"], ["sealing"], ["sealing"], ["sealing"], ["local"], ["local"]])
		for (const kind of KINDS) expect(markerFindings(kind, [meeting(kind)]), kind).toEqual([])
		const sealing = meeting("sealing")
		expect(markerFindings("sealing", [sealing, holdingOnly(EXIT_COSIGNER_SENTINEL)])).toEqual([
			"the sealing build carries the local stack's exit co-signer: extra.js",
		])
		const lost = { ...sealing, text: sealing.text.replace(POLICY_COSIGNER_SENTINEL.toLowerCase(), "") }
		expect(markerFindings("sealing", [lost])).toEqual(["the sealing build lost the enclave signer's policy co-signer"])
		expect(markerFindings("local", [meeting("local"), holdingOnly(RAGEQUIT_S1_SENTINEL)])).toEqual([
			"the local build carries the ragequit's sealing: extra.js",
		])
	})

	// Fails if a build could carry the demo sender's key, the anvil mnemonic, the test recipient's mark or a beacon
	// unreported.
	test("every build that carries the demo sender's key, the anvil mnemonic, the test recipient's mark or a beacon fails", () => {
		for (const [i, needle] of [
			anvilKey(DEMO_SENDER_INDEX).slice(2),
			ANVIL_MNEMONIC,
			TEST_RECIPIENT_MARK,
			"navigator.sendBeacon(url)",
		].entries())
			for (const kind of KINDS) expect(markerFindings(kind, [meeting(kind), holdingOnly(needle)]), `${kind} ${i}`).toHaveLength(1)
	})
})
