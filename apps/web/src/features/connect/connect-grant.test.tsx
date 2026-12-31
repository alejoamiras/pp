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

/** What the text says each grant allows: a read of a utility, a call or the fee sponsor, a registration. */
const READS: Record<string, string> = {
	private_balances_by_label: "read your private balances and notes at the token",
	private_notes_by_label: "read your private balances and notes at the token",
}

/** A call's phrase, simulated or sent: the fee sponsor's own, or the calls to the bridge and token. */
const callOf =
	(t: CapabilityTargets, simulated: boolean) =>
	(s: FunctionScope): string =>
		s.contract === t.sponsoredFpc
			? simulated
				? "simulate that payment alone"
				: "have the deployment pay their fees"
			: simulated
				? "simulate transactions to them"
				: "send transactions to them"

const readOf = (s: FunctionScope): string => READS[s.function] ?? `an unnamed read: ${s.function}`

/** Every phrase `t`'s connect request needs its text to hold, one for each kind of grant it asks. */
function phrasesOf(t: CapabilityTargets): Set<string> {
	const { capabilities } = stageManifest("2e", t)
	const of = (c: Manifest["capabilities"][number]): string[] => {
		switch (c.type) {
			case "accounts":
				return ["share your account addresses"]
			case "contracts":
				return ["register the bridge and token contracts"]
			case "simulation":
				return [...(c.transactions?.scope ?? []).map(callOf(t, true)), ...c.utilities.scope.map(readOf)]
			case "transaction":
				return c.scope.map(callOf(t, false))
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
		// Each "simulate" the text says belongs to a simulation the request asks for.
		expect(text.match(/simulat/g)?.length ?? 0).toBe([...asked].filter((p) => p.startsWith("simulate")).length)
	})

	test("shows a checked hub's build its text in the dialog", async () => {
		const app = renderApp({ build: { claimS1: true, checkedHub: CHECKED_HUB } })
		await app.user.click(screen.getByTestId("connect-button"))
		within(await screen.findByTestId("connect-dialog")).getByText(connectGrant(app.source.deployment))
		expect(app.source.deployment.checkedHub).toBe(CHECKED_HUB)
	})
})
