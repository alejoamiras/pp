import { bridgeKeysTypedData } from "@pp/bridge-spec"
import { secretDerivationTypedData } from "@pp/pool-client"
import { describe, expect, test } from "vitest"
import { chainName } from "../../data/chain"
import { signingSteps } from "./EthereumSignIn"

const OWNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
const PORTAL = "0x888f50be89DD67Ab12961b1b93E253d22661154A"

/** The request a step names after `intro`, and the words it says that request begins with; exactly one such phrase. */
function quoted(body: string, intro: string): { type: string; begins: string } {
	const all = [...body.matchAll(new RegExp(`${intro} ([A-Za-z]+), which begins "([^"]+)"`, "g"))]
	expect(all).toHaveLength(1)
	const [, type, begins] = all[0] as RegExpMatchArray
	return { type: type as string, begins: begins as string }
}

describe("the sign-in steps", () => {
	test("quote what each payload signs: its primary type, its purpose's first whole words, and the bridge's chain and contract", () => {
		const steps = signingSteps({ chainId: 11155111, portal: PORTAL })
		const pool = secretDerivationTypedData(OWNER)
		const bridge = bridgeKeysTypedData({ l1Address: OWNER, chainId: 11155111, portal: PORTAL })
		for (const [body, intro, payload] of [
			[steps["signing-pool"].body, "Your wallet shows the privacy pool's own request,", pool],
			[steps["signing-bridge"].body, "Your wallet shows a request named", bridge],
		] as const) {
			const { type, begins } = quoted(body, intro)
			expect(type).toBe(payload.primaryType)
			expect(payload.message.purpose.startsWith(begins)).toBe(true)
			expect(payload.message.purpose.charAt(begins.length)).toMatch(/[ ,]/)
		}
		expect(steps["signing-bridge"].body).toContain(
			`for ${chainName(bridge.domain.chainId)} and the contract ${bridge.domain.verifyingContract};`,
		)
	})
})
