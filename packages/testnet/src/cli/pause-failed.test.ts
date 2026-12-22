import { PauseError } from "@pp/bridge-core/deploy"
import { pad, toHex } from "viem"
import { afterEach, expect, it, vi } from "vitest"
import { report } from "./common"
import { failedLine } from "./pause-failed"

const FACTORY = "0x00000000000000000000000000000000000000fa"
const hash = (n: number) => pad(toHex(n))

afterEach(() => vi.restoreAllMocks())

/** What `pause` writes to stdout for `e`. */
function printed(e: PauseError): string {
	const lines: string[] = []
	vi.spyOn(process.stdout, "write").mockImplementation((s) => {
		lines.push(String(s))
		return true
	})
	report("pause-failed", failedLine(FACTORY, e))
	vi.restoreAllMocks()
	expect(lines).toHaveLength(1)
	return lines[0] ?? ""
}

it("prints every hash a run that gave up signed, in order and space separated, on its pause-failed line", () => {
	const e = new PauseError("PAUSE_UNCONFIRMED", 6, "detail", hash(2), "fixed words", [hash(1), hash(2)])
	expect(JSON.parse(printed(e))).toEqual({
		event: "pause-failed",
		factory: FACTORY,
		code: "PAUSE_UNCONFIRMED",
		nonce: 6,
		hash: hash(2),
		reason: "fixed words",
		signed: `${hash(1)} ${hash(2)}`,
	})
})

it("prints no signed field for a pause that names no signed hashes", () => {
	const stalled = new PauseError("PAUSE_STALLED", 5, "detail", hash(3))
	expect(JSON.parse(printed(stalled))).toEqual({
		event: "pause-failed",
		factory: FACTORY,
		code: "PAUSE_STALLED",
		nonce: 5,
		hash: hash(3),
	})
	const none = new PauseError("PAUSE_UNCONFIRMED", 5, "detail", hash(3), "fixed words", [])
	expect(JSON.parse(printed(none))).toEqual({
		event: "pause-failed",
		factory: FACTORY,
		code: "PAUSE_UNCONFIRMED",
		nonce: 5,
		hash: hash(3),
		reason: "fixed words",
	})
})
