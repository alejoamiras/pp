import { resolve } from "node:path"
import { afterEach, expect, test, vi } from "vitest"
import { runRoot } from "./cli/common"

afterEach(() => vi.unstubAllEnvs())

test("a rehearsal's relative run root is taken from the working directory, as forge's copy under it must be absolute", () => {
	vi.stubEnv("PP_TESTNET_RUN_ROOT", "runs")
	expect(runRoot({ kind: "rehearse-fork", url: "http://127.0.0.1:1" })).toBe(resolve("runs"))
})
