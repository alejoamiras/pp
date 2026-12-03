// @vitest-environment jsdom
import { useLayoutEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, test } from "vitest"
import { useDialogLife } from "./useDialogLife"

const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
const before = actEnv.IS_REACT_ACT_ENVIRONMENT
afterEach(() => {
	actEnv.IS_REACT_ACT_ENVIRONMENT = before
})

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))

// A default-priority update (a wallet's disconnect event, not a click) commits the removal and runs passive effects
// in a later task, so a send settling at that commit continues in between.
test("a send that settles at the commit removing its dialog, before passive effects run, finds the dialog gone and installs no watch", async () => {
	actEnv.IS_REACT_ACT_ENVIRONMENT = false
	let settle = () => {}
	const settled = new Promise<void>((r) => {
		settle = r
	})
	let watches = 0
	function Dialog() {
		const life = useDialogLife()
		useLayoutEffect(() => {
			void settled.then(() => {
				if (!life.mounted.current) return
				watches++
				life.unwatch.current = () => {
					watches--
				}
			})
		}, [life])
		return null
	}
	let hide = () => {}
	function Host() {
		const [open, setOpen] = useState(true)
		hide = () => setOpen(false)
		useLayoutEffect(() => {
			if (open) return
			settle()
			// Past the scheduler's frame, so the passive cleanup cannot join this task.
			const end = performance.now() + 12
			while (performance.now() < end) {}
		}, [open])
		return open ? <Dialog /> : null
	}
	const root = createRoot(document.createElement("div"))
	root.render(<Host />)
	await tick(20)
	setTimeout(() => hide(), 0)
	await tick(100)
	expect(watches).toBe(0)
	root.unmount()
})
