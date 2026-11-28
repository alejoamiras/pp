import { expect, it } from "vitest"
import { stepsOf } from "./fork-steps"

it("passes a part's steps only when they ran exactly as listed", async () => {
	const all = stepsOf(["fund", "seed"] as const)
	expect(await all.step("fund", async () => 1)).toBe(1)
	await all.step("seed", async () => 2)
	expect(all.ran()).toEqual(["fund", "seed"])

	const skipped = stepsOf(["fund", "seed"] as const)
	await skipped.step("seed", async () => 2)
	expect(() => skipped.ran()).toThrow("the rehearsal ran seed; it lists fund · seed")

	const failed = stepsOf(["fund"] as const)
	await expect(
		failed.step("fund", async () => {
			throw new Error("fund exited 1")
		}),
	).rejects.toThrow("fund exited 1")
	expect(() => failed.ran()).toThrow("the rehearsal ran no step; it lists fund")
})
