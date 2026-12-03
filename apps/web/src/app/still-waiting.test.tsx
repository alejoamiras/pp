// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, expect, test } from "vitest"
import { renderApp } from "../test-utils/app"
import { STILL_WAITING } from "./StillWaiting"

afterEach(cleanup)

test("a call a person must act on shows the still-waiting line after 60 s, on the page and in an open dialog, while the call keeps waiting", async () => {
	const app = renderApp()
	let answer = () => {}
	let call: Promise<void> = Promise.resolve()
	act(() => {
		call = app.source.walletWaits.track("ethereum", () => new Promise<void>((r) => (answer = r)))
	})
	// The fixture's timer moves 12 s per block.
	act(() => app.control.advance(4))
	await act(() => Promise.resolve())
	expect(screen.queryByTestId("still-waiting")).toBeNull()
	act(() => app.control.advance(1))
	expect((await screen.findByTestId("still-waiting")).textContent).toBe(STILL_WAITING.ethereum)

	await app.user.click(screen.getByTestId("connect-button"))
	await within(await screen.findByRole("dialog")).findByText(STILL_WAITING.ethereum)

	await act(async () => {
		answer()
		await call
	})
	await waitFor(() => expect(screen.queryByTestId("still-waiting")).toBeNull())
})
