import { expect, test } from "vitest"
import { plannedSteps } from "./steps.ts"

test("a default boot runs today's steps in today's order", () => {
	expect(plannedSteps({})).toEqual(["network", "pool", "bridge", "seed", "bot", "manifest", "heartbeat"])
	expect(plannedSteps({ bot: false, heartbeat: false })).toEqual(["network", "pool", "bridge", "seed", "manifest"])
})

test("the experimental generation adds only its signer, right before the bridge, whose deploy needs a registered key", () => {
	const experimental = { pageOrigin: "http://localhost:5173" }
	expect(plannedSteps({ experimental })).toEqual(["network", "pool", "signer", "bridge", "seed", "bot", "manifest", "heartbeat"])
})
