/** The canary runs a rehearsal checks, and what one that settles its burns must show. */
import { readFileSync } from "node:fs"
import { EXIT_AMOUNT } from "../canary/amounts"
import { refusesSecondPayment } from "../canary/cosign-checks"
import { type Event, runCli } from "./runner"
import type { Scratch } from "./scratch"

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

/** A report's amount, which it writes as a decimal string; undefined for anything else. */
const amountOf = (v: unknown): bigint | undefined => (typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : undefined)

/** What the report's burns carried, summed; undefined when it lists none or one without an amount. */
export function burnsTotal(report: Record<string, unknown>): bigint | undefined {
	const amounts = ((report.burns ?? []) as { amount?: unknown }[]).map((b) => amountOf(b.amount))
	if (amounts.length === 0 || amounts.some((a) => a === undefined)) return undefined
	return (amounts as bigint[]).reduce((s, a) => s + a, 0n)
}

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

/** The hashes the run's last `event` line lists in its space-separated `burns`. */
const listedIn = (run: CanaryRun, event: string) =>
	String(run.events.findLast((e) => e.event === event)?.burns ?? "")
		.split(" ")
		.filter(Boolean)

/** The burns a settling run was given, what they carried, and the enclave keys its settles must name. */
export type SettleExpected = { burns: readonly string[]; total: bigint | undefined; s1Signer: string; cosigner: string }

const sameAddress = (v: unknown, a: string) => typeof v === "string" && v.toLowerCase() === a.toLowerCase()
const otherKey = (v: unknown, a: string) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && !sameAddress(v, a)

/**
 * What a canary run that settled `e.burns` must show: a ticket for each, then a pass that settled each, in its report and
 * its output alike; each settle's S1 signed by `e.s1Signer` and co-signed by `e.cosigner`, the two calls that had to fail
 * before it each naming another key than the co-signer; and the owner's balance gaining exactly `e.total`.
 */
export function settleChecks(run: CanaryRun, e: SettleExpected): Record<string, boolean> {
	const r = run.report
	const settles = (r.settles ?? []) as Record<string, unknown>[]
	const printed = run.events.filter((x) => x.event === "settled").map((x) => x.l2TxHash)
	const each = (ok: (s: Record<string, unknown>) => boolean) => settles.length > 0 && settles.every(ok)
	return {
		"a burn": e.burns.length > 0,
		"a ticket for each burn": sameHashes(listedIn(run, "tickets"), e.burns),
		"exit 0": run.code === 0,
		PASS: r.exitClass === "PASS",
		"each burn settled": sameHashes(
			settles.map((s) => s.l2TxHash),
			e.burns,
		),
		"each settle printed": sameHashes(printed, e.burns),
		"each burn's S1 from the stand-in that signed it": each((s) => sameAddress(s.s1Signer, e.s1Signer)),
		"each settle co-signed by the stand-in asked": each((s) => sameAddress(s.cosigner, e.cosigner)),
		"each rejected co-signature naming another key": each(
			(s) => otherKey(s.otherCheckpointSigner, e.cosigner) && otherKey(s.unregisteredSigner, e.cosigner),
		),
		"the owner gained the burns' total": e.total !== undefined && amountOf(r.balanceDelta) === e.total,
	}
}

/**
 * What a full canary run's burns must be, from the file rather than its report: a screened exit of `EXIT_AMOUNT` and a
 * ragequit of the rest of `bridged`; and one settle's replay refused as a second payment, not only stopped by the reserve.
 */
export function fullRunChecks(run: CanaryRun, bridged: bigint): Record<string, boolean> {
	const burns = (run.report.burns ?? []) as { kind?: unknown; amount?: unknown }[]
	const settles = (run.report.settles ?? []) as { replay?: unknown }[]
	const burned = (kind: string, amount: bigint) => burns.some((b) => b.kind === kind && amountOf(b.amount) === amount)
	return {
		"two burns": burns.length === 2,
		"a screened exit of one unit": burned("public", EXIT_AMOUNT),
		"a ragequit of the rest": burned("ragequit", bridged - EXIT_AMOUNT),
		"a replay refused as a second payment": settles.some((t) => refusesSecondPayment(t.replay)),
	}
}
