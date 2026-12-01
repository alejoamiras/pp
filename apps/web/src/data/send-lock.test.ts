import { expect, test, vi } from "vitest"
import { createSendLock } from "./send-lock"

test("one holder at a time; a release frees only its own taking, once, and each change reaches subscribers", () => {
	const lock = createSendLock()
	const changed = vi.fn()
	lock.subscribe(changed)
	const first = lock.take("claim")
	expect(lock.holder()).toBe("claim")
	expect(lock.take("send")).toBeNull()
	first?.()
	const second = lock.take("send")
	first?.()
	expect(lock.holder(), "a stale release leaves the newer holder").toBe("send")
	second?.()
	expect(lock.holder()).toBeNull()
	expect(changed).toHaveBeenCalledTimes(4)
})
