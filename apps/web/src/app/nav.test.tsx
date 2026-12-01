// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react"
import { afterEach, expect, test } from "vitest"
import { connectAztec, noteRow, renderApp, sections, signIn } from "../test-utils/app"

afterEach(cleanup)

const offered = () =>
	sections()
		.getAllByRole("button")
		.map((b) => b.textContent)
const current = () =>
	sections()
		.queryAllByRole("button")
		.find((b) => b.getAttribute("aria-current") === "page")?.textContent ?? null

test("every view marks itself in the navigation and offers the others", async () => {
	const app = renderApp()
	await signIn(app.user)
	await connectAztec(app.user)
	expect([current(), offered()]).toEqual(["Balances", ["Balances", "Exits"]])

	await app.user.click(noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
	await screen.findByTestId("bridge-form")
	expect([current(), offered()]).toEqual(["Bridge", ["Balances", "Bridge", "Exits"]])

	await app.user.click(sections().getByRole("button", { name: "Exits" }))
	await screen.findByTestId("exits-screen")
	expect([current(), offered()]).toEqual(["Exits", ["Balances", "Bridge", "Exits"]])

	await app.user.click(sections().getByRole("button", { name: "Bridge" }))
	await screen.findByTestId("bridge-form")
	expect(current()).toBe("Bridge")
})
