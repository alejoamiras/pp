// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { AccountTag, ActionButton, Amount, CopyButton, LabelChip, StateBadge, type Step, Stepper } from "."

afterEach(cleanup)

describe("ui", () => {
	it("StateBadge says its state in words in every tone", () => {
		const tones = ["ok", "wait", "attn", "bad", "neutral"] as const
		render(
			<div>
				{tones.map((t) => (
					<StateBadge key={t} tone={t}>{`state ${t}`}</StateBadge>
				))}
			</div>,
		)
		for (const t of tones) expect(screen.getByText(`state ${t}`).dataset.tone).toBe(t)
	})

	it("LabelChip draws the same glyph for the same label and another for another label", () => {
		const glyph = (label: bigint) => render(<LabelChip label={label} />).container.querySelector("svg")?.innerHTML
		const first = glyph(0x2f9cn)
		expect(first).toContain("<rect")
		expect(glyph(0x2f9cn)).toBe(first)
		expect(glyph(0x8b1dn)).not.toBe(first)
	})

	it("an account and a label never share a shape or a mark: the account is square with a person, the label round with a glyph", () => {
		const address = `0x2b7d${"0".repeat(56)}a7c2`
		const account = render(<AccountTag name="Savings" address={address} />).container.firstElementChild as HTMLElement
		const label = render(<LabelChip label={0x2f9cn} />).container.firstElementChild as HTMLElement
		expect(account.textContent).toBe("Savings·0x2b7d…a7c2")
		expect(account.title).toBe(address)
		expect([account.className.includes("rounded-tag"), label.className.includes("rounded-full")]).toEqual([true, true])
		expect([account.querySelector("[data-person]") !== null, account.querySelector("[data-glyph]")]).toEqual([true, null])
		expect([label.querySelector("[data-glyph]") !== null, label.querySelector("[data-person]")]).toEqual([true, null])
	})

	it("CopyButton says so when the page has no clipboard", () => {
		expect(navigator.clipboard).toBeUndefined()
		render(<CopyButton text="0x2b7d">Copy address</CopyButton>)
		fireEvent.click(screen.getByRole("button", { name: "Copy address" }))
		expect(screen.getByRole("status").textContent).toBe("Copy failed")
	})

	it("Stepper marks only the current step with aria-current", () => {
		const steps: Step[] = [
			{ key: "a", name: "Prepared", status: "done" },
			{ key: "b", name: "Mined", status: "done" },
			{ key: "c", name: "Claimable", status: "current" },
			{ key: "d", name: "Claimed", status: "todo" },
		]
		const { container } = render(<Stepper steps={steps} label="Bridge steps" />)
		const current = container.querySelectorAll('[aria-current="step"]')
		expect(current).toHaveLength(1)
		expect(current[0]?.textContent).toContain("Claimable")
	})

	it("a disabled ActionButton shows its reason as text tied to the button", () => {
		render(<ActionButton disabledReason="Send opens once the label is approved">Send privately</ActionButton>)
		const button = screen.getByRole<HTMLButtonElement>("button", { name: "Send privately" })
		expect(button.disabled).toBe(true)
		expect(button.getAttribute("aria-describedby")).toBe(screen.getByText("Send opens once the label is approved").id)
	})

	it("an ActionButton's prompt is its name with no reason line, and a reason wins over it", () => {
		const { container, rerender } = render(<ActionButton prompt="Enter an amount">Send</ActionButton>)
		const button = screen.getByRole<HTMLButtonElement>("button", { name: "Enter an amount" })
		expect([button.disabled, button.hasAttribute("aria-describedby"), container.textContent]).toEqual([true, false, "Enter an amount"])
		rerender(
			<ActionButton prompt="Enter an amount" disabledReason="Reading this label's notes…">
				Send
			</ActionButton>,
		)
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true)
		screen.getByText("Reading this label's notes…")
	})

	it("Amount never shows a tiny non-zero value as 0, and shows every digit when exact", () => {
		const shown = (exact: boolean) =>
			(render(<Amount value={1n} decimals={18} symbol="USDC" exact={exact} />).container.textContent ?? "").replace("USDC", "")
		expect([shown(false), shown(true)]).toEqual(["<0.000001", "0.000000000000000001"])
	})
})
