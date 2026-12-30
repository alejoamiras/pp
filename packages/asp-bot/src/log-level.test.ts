import { describe, expect, it } from "vitest"
import { assertQuietAztecLogs } from "./log-level"

describe("the Aztec log level", () => {
	it("passes info or quieter, default and filters alike", () => {
		for (const spec of ["", "info", "warn", "silent", "info;silent:sequencer;error:pxe"])
			expect(() => assertQuietAztecLogs(spec)).not.toThrow()
	})

	it("refuses verbose, debug or trace anywhere, since the PXE logs decrypted events and notes there", () => {
		for (const spec of ["verbose", "debug", "info;verbose:pxe:data", "warn;trace:simulator", "info;verbose:debug_log"]) {
			expect(() => assertQuietAztecLogs(spec)).toThrow(`LOG_LEVEL is "${spec}"`)
		}
	})
})
