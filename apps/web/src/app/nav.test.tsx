// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, expect, test } from "vitest"
import { connectAztec, noteRow, renderApp, sections, signIn } from "../test-utils/app"

afterEach(cleanup)

const offered = () =>
	sections()
		.getAllByRole("button")
		.map((b) => b.textContent)
const current = () => sections().getByRole("button", { current: "page" }).textContent

test("every view marks itself in the navigation and offers the others", async () => {
	const app = renderApp()
	await signIn(app.user)
	await connectAztec(app.user)
	expect([current(), offered()]).toEqual(["Balances", ["Balances", "Exits"]])

	await app.user.click(noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
	await screen.findByTestId("bridge-form")
	expect([current(), offered()]).toEqual(["Bridge", ["Balances", "Exits", "Bridge"]])

	await app.user.click(sections().getByRole("button", { name: "Exits" }))
	await screen.findByTestId("exits-screen")
	expect([current(), offered()]).toEqual(["Exits", ["Balances", "Exits", "Bridge"]])

	await app.user.click(sections().getByRole("button", { name: "Bridge" }))
	await screen.findByTestId("bridge-form")
	expect(current()).toBe("Bridge")
})

test("a claimed bridge leaves the navigation once the user leaves it", async () => {
	const app = renderApp()
	await signIn(app.user)
	await connectAztec(app.user)
	act(() => app.control.selectL1Account("sender"))
	await app.user.click(noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
	await app.user.type(screen.getByLabelText(/Amount to bridge/), "70")
	const submit = () => within(screen.getByTestId("bridge-form")).getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" })
	await waitFor(() => expect(submit().disabled).toBe(false))
	await app.user.click(submit())
	await screen.findByText("Mined: waiting for Aztec to include the message")
	act(() => app.control.advance(6))
	await app.user.click(await screen.findByRole("button", { name: "Claim on Aztec" }))
	await screen.findByText("The funds are on Aztec under the same label.")
	expect(current()).toBe("Bridge")
	await app.user.click(sections().getByRole("button", { name: "Exits" }))
	expect([current(), offered()]).toEqual(["Exits", ["Balances", "Exits"]])
})

test("Forget this device on the bridge view shows Balances as current while its sign-out is still out", async () => {
	const app = renderApp({ patch: (s) => ({ ...s, sessions: { ...s.sessions, forget: () => new Promise<void>(() => {}) } }) })
	await signIn(app.user)
	await connectAztec(app.user)
	await app.user.click(noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
	await screen.findByTestId("bridge-form")
	await app.user.click(screen.getByRole("button", { name: "Details" }))
	await app.user.click(screen.getByRole("button", { name: "Forget this device" }))
	await app.user.click(screen.getByRole("button", { name: "Forget" }))
	await waitFor(() => expect(screen.queryByTestId("bridge-screen")).toBeNull())
	await app.user.keyboard("{Escape}")
	expect([current(), offered()]).toEqual(["Balances", ["Balances", "Exits"]])
})

test("a claim that lands while the user is elsewhere keeps Bridge listed and says so on Balances, until they have seen it", async () => {
	let land = () => {}
	const app = renderApp({
		patch: (s) => ({
			...s,
			sessions: {
				...s.sessions,
				async open(a) {
					const session = await s.sessions.open(a)
					return {
						...session,
						claim: (id, on, checked) => new Promise((done) => (land = () => done(session.claim(id, on, checked)))),
					}
				},
			},
		}),
	})
	await signIn(app.user)
	await connectAztec(app.user)
	act(() => app.control.selectL1Account("sender"))
	await app.user.click(noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
	await app.user.type(screen.getByLabelText(/Amount to bridge/), "70")
	const submit = () => within(screen.getByTestId("bridge-form")).getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" })
	await waitFor(() => expect(submit().disabled).toBe(false))
	await app.user.click(submit())
	await screen.findByText("Mined: waiting for Aztec to include the message")
	act(() => app.control.advance(6))
	await app.user.click(await screen.findByRole("button", { name: "Claim on Aztec" }))
	await app.user.click(sections().getByRole("button", { name: "Balances" }))
	await act(async () => land())
	await screen.findByText("The bridge you left is claimed: the funds are on Aztec.")
	expect(offered()).toEqual(["Balances", "Exits", "Bridge"])
	await app.user.click(screen.getByRole("button", { name: "Open" }))
	await screen.findByText("The funds are on Aztec under the same label.")
	await app.user.click(sections().getByRole("button", { name: "Balances" }))
	expect([current(), offered()]).toEqual(["Balances", ["Balances", "Exits"]])
	expect(screen.queryByText("The bridge you left is claimed: the funds are on Aztec.")).toBeNull()
})
