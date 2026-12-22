import { readdirSync, readFileSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { BridgeClientError } from "@pp/bridge-core"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { GuardError } from "./errors"
import { remember } from "./redact"
import { CanaryError, CanaryReport, outcomeOf, reportText } from "./report"
import { scratchHome } from "./test-support"

describe("the canary's report", () => {
	it("adds a step's second timing to its first, so a step split around the key read is timed whole", async () => {
		const r = new CanaryReport(scratchHome(), { command: "canary", target: "t", l1ChainId: 1 })
		const times = [0, 30, 100, 145]
		const clock = vi.spyOn(performance, "now").mockImplementation(() => times.shift() ?? 0)
		onTestFinished(() => clock.mockRestore())
		await r.step("attach", async () => {})
		await r.step("attach", async () => {})
		expect(JSON.parse(readFileSync(r.flush(), "utf8")).steps.attach).toBe(75)
	})

	it("keeps only allowlisted fields, entry fields and timing names, and scrubs every loaded value", () => {
		const secret = `0x${"5e".repeat(32)}`
		remember([secret])
		const text = reportText({
			version: 1,
			exitClass: "FAILED",
			errorClass: `leaked ${secret}`,
			signer: "0x01",
			pcr0Hash: { key: secret },
			balanceDelta: [1n, { key: secret }],
			claimSalt: "0x01",
			signature: "0x02",
			steps: { screenedExit: 12, unknownStep: 3 },
			waits: { epochProof: 1500, approval: "soon" },
			burns: [{ txHash: "0xab", amount: 5n, kind: "ragequit", secret }, null],
			settles: [{ l2TxHash: "0xab", cosigner: "0x03", checkpoint: 14n, replay: "ExitAlreadyPaid", signature: "0x04" }],
			unsettled: ["0xab"],
			sends: [{ step: "claim", txHash: "0xab", receipt: { raw: true } }],
		})
		expect(JSON.parse(text)).toEqual({
			version: 1,
			exitClass: "FAILED",
			errorClass: "leaked [redacted]",
			signer: "0x01",
			unsettled: ["0xab"],
			steps: { screenedExit: 12 },
			waits: { epochProof: 1500 },
			sends: [{ step: "claim", txHash: "0xab" }],
			burns: [{ txHash: "0xab", amount: "5", kind: "ragequit" }, {}],
			settles: [{ l2TxHash: "0xab", cosigner: "0x03", checkpoint: "14", replay: "ExitAlreadyPaid" }],
		})
		expect(reportText({ steps: { bridge: "slow" }, waits: {} })).toBe("{}\n")
	})

	it("rewrites each committed live report unchanged, so a report from before the exit steps still parses", () => {
		const dir = fileURLToPath(new URL("../reports/", import.meta.url))
		const files = readdirSync(dir).filter((f) => f.endsWith(".json"))
		expect(files.length).toBeGreaterThanOrEqual(2)
		for (const f of files) {
			const text = readFileSync(`${dir}${f}`, "utf8")
			expect(reportText(JSON.parse(text)), f).toBe(text)
		}
	})

	it("writes report.json 0600 with the outcome, timing a step that throws", async () => {
		const dir = scratchHome()
		const r = new CanaryReport(dir, { command: "canary", target: "own", l1ChainId: 11155111 })
		await expect(r.step("bridge", () => Promise.reject(new Error("x")))).rejects.toThrow("x")
		r.set("signer", "0x01")
		for (const n of [1n, 2n]) r.push("burns", { txHash: "0xab", amount: n })
		r.wait("claimable", 1234.4)
		const path = r.finish(outcomeOf(new CanaryError("EPOCH_PROOF_TIMEOUT", "EPOCH_PROOF_TIMEOUT", "late")))
		expect(statSync(path).mode & 0o777).toBe(0o600)
		const written = JSON.parse(readFileSync(path, "utf8"))
		expect(written).toMatchObject({
			command: "canary",
			exitClass: "EPOCH_PROOF_TIMEOUT",
			exitCode: 3,
			steps: { bridge: expect.any(Number) },
			signer: "0x01",
			burns: [
				{ txHash: "0xab", amount: "1" },
				{ txHash: "0xab", amount: "2" },
			],
			waits: { claimable: 1234 },
			errorClass: "EPOCH_PROOF_TIMEOUT",
			endedAt: expect.any(String),
		})
		expect(written.steps.bridge).toBeLessThan(1_000)
	})
})

describe("exit classes", () => {
	it("maps a pass to 0, a refusal to 2, an epoch-proof time-out to 3, a --settle with every burn paid before to 4 and every other failure to 1", () => {
		const cases: [unknown, string, number, string | undefined][] = [
			[undefined, "PASS", 0, undefined],
			[new GuardError("argv", "bad"), "REFUSED", 2, "argv"],
			[new CanaryError("EPOCH_PROOF_TIMEOUT", "EPOCH_PROOF_TIMEOUT", "late"), "EPOCH_PROOF_TIMEOUT", 3, "EPOCH_PROOF_TIMEOUT"],
			[new CanaryError("PAID_BEFORE", "PAID_BEFORE", "x"), "PAID_BEFORE", 4, "PAID_BEFORE"],
			[new BridgeClientError("FEE_PATH_FAILED"), "FAILED", 1, "FEE_PATH_FAILED"],
			[new TypeError("library text"), "FAILED", 1, "TypeError"],
			[Object.assign(new Error("x"), { name: "0xdeadbeef: Leak" }), "FAILED", 1, "Error"],
			[Object.assign(new Error("x"), { name: "Leak 0xdeadbeef" }), "FAILED", 1, "Error"],
			["0xdeadbeef", "FAILED", 1, "Error"],
			[{ name: "Leak" }, "FAILED", 1, "Error"],
		]
		for (const [e, exitClass, exitCode, errorClass] of cases)
			expect(outcomeOf(e)).toStrictEqual({ exitClass, exitCode, ...(errorClass === undefined ? {} : { errorClass }) })
	})
})
