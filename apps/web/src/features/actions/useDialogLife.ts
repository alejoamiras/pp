import { useLayoutEffect, useRef } from "react"

/**
 * A send dialog's lifetime: whether it is mounted, its attempt counter, the running attempt's stop and the page's
 * watch on its unsettled hash. All end at the commit that removes the dialog, before any continuation can run: a
 * send that settles after it, and its landing, are the panel's to tell, so none may install a watch nobody ends.
 */
export function useDialogLife() {
	const mounted = useRef(true)
	const attempt = useRef(0)
	const stopper = useRef<AbortController | null>(null)
	const unwatch = useRef<(() => void) | null>(null)
	useLayoutEffect(() => {
		mounted.current = true
		return () => {
			mounted.current = false
			attempt.current++
			stopper.current?.abort()
			unwatch.current?.()
		}
	}, [])
	return { mounted, attempt, stopper, unwatch }
}
