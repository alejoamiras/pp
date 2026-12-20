/** The canary runs a rehearsal checks, and what one that reaches a settle must show ({@link TESTNET_COSIGNS}). */
import { readFileSync } from "node:fs"
import { type Event, runCli } from "./runner"
import type { Scratch } from "./scratch"
import { TESTNET_COSIGNS } from "./steps"

export type CanaryRun = { code: number | null; events: Event[]; report: Record<string, unknown> }

/** Throws naming each check that failed, with what the run showed. */
export function expectAll(what: string, checks: Record<string, boolean>, shown: unknown): void {
	const failed = Object.entries(checks).flatMap(([name, ok]) => (ok ? [] : [name]))
	if (failed.length) throw new Error(`${what}: failed ${failed.join("; ")}\n${JSON.stringify(shown, null, 2)}`)
}

export const sameHashes = (a: readonly unknown[], b: readonly unknown[]) =>
	a.length === b.length &&
	[...a]
		.map((h) => String(h).toLowerCase())
		.sort()
		.join() ===
		[...b]
			.map((h) => String(h).toLowerCase())
			.sort()
			.join()

export const burnsOf = (report: Record<string, unknown>) => ((report.burns ?? []) as { txHash: string }[]).map((b) => b.txHash)

/** Runs `canary` with `args` to its end, whatever its exit, and reads the report it named; both join the key check. */
export async function canaryToEnd(s: Scratch, args: readonly string[]): Promise<CanaryRun> {
	const r = await runCli("canary", [...args, ...s.modeArgs], s.env)
	s.outputs.push(r.out)
	const path = r.events.find((e) => e.event === "canary-report")?.path
	if (typeof path !== "string") throw new Error(`canary exited ${r.code} naming no report:\n${r.out.trim()}`)
	const text = readFileSync(path, "utf8")
	s.outputs.push(text)
	s.log(`[${s.tag}] canary exited ${r.code}`)
	return { code: r.code, events: r.events, report: JSON.parse(text) as Record<string, unknown> }
}

/**
 * What a canary run that reached a settle must show of `burns`. With a cosigner: a pass that settled each. Without: exit
 * 1 with `COSIGNER_MISSING` once its settle step ran, none settled, and each listed unsettled for a later `--settle`.
 */
export function settleChecks(run: CanaryRun, burns: readonly string[], cosigns = TESTNET_COSIGNS): Record<string, boolean> {
	const r = run.report
	const settled = ((r.settles ?? []) as { l2TxHash: string }[]).map((t) => t.l2TxHash)
	const burned = { "a burn": burns.length > 0 }
	if (cosigns)
		return { ...burned, "exit 0": run.code === 0, PASS: r.exitClass === "PASS", "each burn settled": sameHashes(settled, burns) }
	return {
		...burned,
		"exit 1": run.code === 1,
		"error class COSIGNER_MISSING": r.exitClass === "FAILED" && r.errorClass === "COSIGNER_MISSING",
		"its settle step ran": typeof (r.steps as Record<string, unknown> | undefined)?.settle === "number",
		"nothing settled": settled.length === 0 && !run.events.some((e) => e.event === "settled"),
		"each burn listed unsettled": sameHashes((r.unsettled ?? []) as string[], burns),
	}
}
