// @vitest-environment jsdom
import { cleanup, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, test } from "vitest"
import { CHECKED_HUB } from "../../data/adapters/checked-hub"
import { type CapabilityTargets, type FunctionScope, type Manifest, stageManifest } from "../../data/capabilities"
import type { AztecAddress } from "../../data/stack-types"
import { renderApp } from "../../test-utils/app"
import { connectGrant } from "./ConnectDialog"

afterEach(cleanup)

const at = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as AztecAddress
const BASE = { hub: at(1), token: at(2), sponsoredFpc: at(3) }

/** What the text says each grant allows: a read of a utility, a call or the fee sponsor, a registration, a read of events. */
const READS: Record<string, string> = {
	private_balances_by_label: "read your private balances and notes at the token",
	private_notes_by_label: "read your private balances and notes at the token",
	public_note_balances_by_label: "read your private balances and notes at the token",
	public_notes_by_label: "read your private balances and notes at the token",
}

/** A call's phrase: the fee sponsor's own, or the calls to the bridge and token. */
const callOf =
	(t: CapabilityTargets) =>
	(s: FunctionScope): string =>
		s.contract === t.sponsoredFpc ? "have the deployment pay their fees" : "simulate and send transactions to them"

const readOf = (s: FunctionScope): string => READS[s.function] ?? `an unnamed read: ${s.function}`

/** A simulated call's phrase: where the request sends nothing, the public balance's read; otherwise as a call's. */
const simulatedOf = (t: CapabilityTargets, sends: boolean) => (s: FunctionScope) =>
	!sends && s.function === "balance_of_public" ? "simulate the read of your public balance at the token" : callOf(t)(s)

/** Every phrase `t`'s connect request needs its text to hold, one for each kind of grant it asks. */
function phrasesOf(t: CapabilityTargets): Set<string> {
	const { capabilities } = stageManifest("2e", t)
	const sends = capabilities.some((c) => c.type === "transaction")
	const of = (c: Manifest["capabilities"][number]): string[] => {
		switch (c.type) {
			case "accounts":
				return ["share your account addresses"]
			case "contracts":
				return ["register the bridge and token contracts"]
			case "data":
				return ["the token's private events"]
			case "simulation":
				return [...c.transactions.scope.map(simulatedOf(t, sends)), ...c.utilities.scope.map(readOf)]
			case "transaction":
				return c.scope.map(callOf(t))
		}
	}
	return new Set(capabilities.flatMap(of))
}

const BUILDS: [string, CapabilityTargets][] = [
	["a build whose hub is unchecked", BASE],
	["a build whose claims publish an S1", { ...BASE, claimS1: true }],
	["a checked hub's build", { ...BASE, claimS1: true, checkedHub: CHECKED_HUB }],
	["a build that reads only", { ...BASE, noExitCosigner: true }],
	["a checked hub's build that reads only", { ...BASE, claimS1: true, checkedHub: CHECKED_HUB, noExitCosigner: true }],
]
/** Every phrase some build's request needs: a text holds none its own request does not ask. */
const ANY = new Set(BUILDS.flatMap(([, t]) => [...phrasesOf(t)]))

describe("the connect step's text", () => {
	test.each(BUILDS)("names every grant the connect request of %s asks, and none it does not", (_, t) => {
		const text = connectGrant(t)
		const asked = phrasesOf(t)
		expect([...asked].filter((p) => !text.includes(p))).toEqual([])
		expect([...ANY].filter((p) => !asked.has(p) && text.includes(p))).toEqual([])
	})

	test("shows a checked hub's build its text in the dialog", async () => {
		const app = renderApp({ build: { claimS1: true, checkedHub: CHECKED_HUB } })
		await app.user.click(screen.getByTestId("connect-button"))
		within(await screen.findByTestId("connect-dialog")).getByText(connectGrant(app.source.deployment))
		expect(app.source.deployment.checkedHub).toBe(CHECKED_HUB)
	})
})
