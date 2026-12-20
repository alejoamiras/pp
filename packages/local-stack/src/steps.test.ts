import { expect, test } from "vitest"
import { plannedSteps } from "./steps.ts"

test("a default boot runs today's steps in today's order", () => {
	expect(plannedSteps({})).toEqual(["network", "pool", "bridge", "seed", "bot", "manifest", "heartbeat"])
	expect(plannedSteps({ bot: false, heartbeat: false })).toEqual(["network", "pool", "bridge", "seed", "manifest"])
})

test("the experimental generation adds only its signer, right after the bridge", () => {
	const experimental = { pageOrigin: "http://localhost:5173" }
	expect(plannedSteps({ experimental })).toEqual(["network", "pool", "bridge", "signer", "seed", "bot", "manifest", "heartbeat"])
})
