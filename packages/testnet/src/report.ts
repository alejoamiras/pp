/**
 * The canary's `report.json` and its exit classes. The file is rebuilt from a field allowlist on every
 * write, so a value the canary never meant to record (a key, secret, signature or claim salt, or a
 * library's message) has no field to land in; what it writes is also scrubbed of every loaded value.
 */
import { renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { BridgeClientError } from "@pp/bridge-core"
import { GuardError } from "./errors"
import { redact } from "./redact"

/** Each exit class and its process exit code. */
export const EXIT_CODES = {
	PASS: 0,
	FAILED: 1,
	REFUSED: 2,
	/** No Outbox root covered a burn within the epoch-proof budget. */
	EPOCH_PROOF_TIMEOUT: 3,
	/** `--settle` found every listed burn with a ticket paid before it ran, so it checked none. */
	PAID_BEFORE: 4,
} as const

export type ExitClass = keyof typeof EXIT_CODES

/** A failure the canary words itself; `errorClass` is an identifier, never a value. */
export class CanaryError extends Error {
	override readonly name = "CanaryError"
	constructor(
		readonly exitClass: ExitClass,
		readonly errorClass: string,
		detail: string,
	) {
		super(`${errorClass}: ${detail}`)
	}
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/

export type Outcome = { exitClass: ExitClass; exitCode: number; errorClass?: string }

/** The exit class, code and error class of a run that ended with `e` (undefined: it passed). */
export function outcomeOf(e: unknown): Outcome {
	const of = (exitClass: ExitClass, errorClass?: string): Outcome => ({
		exitClass,
		exitCode: EXIT_CODES[exitClass],
		...(errorClass === undefined ? {} : { errorClass }),
	})
	if (e === undefined) return of("PASS")
	if (e instanceof GuardError) return of("REFUSED", e.guard)
	if (e instanceof CanaryError) return of(e.exitClass, e.errorClass)
	if (e instanceof BridgeClientError) return of("FAILED", e.code)
	return of("FAILED", e instanceof Error && IDENTIFIER.test(e.name) ? e.name : "Error")
}

export const STEPS = [
	"preflight",
	"botRecord",
	"attach",
	"account",
	"bridge",
	"claimable",
	"deploy",
	"claim",
	"screenedExit",
	"ragequit",
	"epochProof",
	"settle",
] as const
export type Step = (typeof STEPS)[number]

/** Named waits, apart from the steps that contain them. */
export const WAITS = ["claimable", "bridgeFinality", "epochProof"] as const
export type Wait = (typeof WAITS)[number]

/** Top-level fields that hold a primitive or a list of primitives. */
const SCALARS = [
	"version",
	"command",
	"target",
	"l1ChainId",
	"startedAt",
	"endedAt",
	"exitClass",
	"exitCode",
	"errorClass",
	"signer",
	"teeRegistry",
	"pcr0Hash",
	"bridgeL1Tx",
	"bridgeL1Block",
	"balanceDelta",
	"unsettled",
] as const

/** `list` with `extra` right after `name`. */
const after = (list: readonly string[], name: string, extra: readonly string[]): string[] => {
	const i = list.indexOf(name) + 1
	return [...list.slice(0, i), ...extra, ...list.slice(i)]
}

// Names only earlier reports carry, in the place they hold there, so a committed report rewrites unchanged; no run
// records them now.
const LEGACY_STEPS = ["deployClaim", "selfTransfer", "shield", "request", "exitPublic", "exitPrivate"]
const LEGACY_WAITS = ["birthRoot", "requestRoot"]
const LEGACY_SCALARS = ["oneTx", "oneTxError"]
const LEGACY_CHECKS = [
	"step",
	"txHash",
	"anchorBlock",
	"anchorTime",
	"sequence",
	"l1Block",
	"l1BlockHash",
	"poolRootParity",
	"rootTimeParity",
	"marginSec",
	"windowLeftSec",
	"failed",
]

/** Top-level maps of milliseconds, keyed by a closed set of names. */
const TIMINGS = { steps: after(STEPS, "claim", LEGACY_STEPS), waits: after(WAITS, "bridgeFinality", LEGACY_WAITS) }

/** Top-level lists of entries, each entry limited to these fields. */
const ENTRIES = {
	/** Every L2 transaction the canary proved, in order. */
	sends: ["step", "txHash", "provingMs", "inclusionMs", "checkpointMs", "outcome"],
	checks: LEGACY_CHECKS,
	/** Each burn the run sent, recorded before its broadcast. */
	burns: ["txHash", "amount", "kind"],
	/**
	 * Each settle, under the exit id a keyless reader can ask the portal's `exitPaid` about: the enclave key that signed
	 * its burn's S1, the one that co-signed it, the keys the two calls that had to fail before it was sent named, and the
	 * replay's revert after it, with a note when the paid-out reserve stopped it.
	 */
	settles: [
		"l2TxHash",
		"exitId",
		"l1TxHash",
		"amount",
		"s1Signer",
		"cosigner",
		"checkpoint",
		"otherCheckpointSigner",
		"unregisteredSigner",
		"replay",
		"replayNote",
	],
	/** Each burn `--settle` found paid as it started: skipped, never checked here. */
	paidBefore: ["l2TxHash", "amount", "exitId"],
} as const

type Primitive = string | number | bigint | boolean
const isPrimitive = (v: unknown): v is Primitive => ["string", "number", "bigint", "boolean"].includes(typeof v)
const isPlain = (v: unknown): boolean => isPrimitive(v) || (Array.isArray(v) && v.every(isPrimitive))

function pick(o: unknown, fields: readonly string[], keep: (v: unknown) => boolean): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	if (typeof o !== "object" || o === null) return out
	for (const k of fields) {
		const v = (o as Record<string, unknown>)[k]
		if (v !== undefined && keep(v)) out[k] = v
	}
	return out
}

/** `raw` reduced to the allowlisted fields, each holding only the shape its field allows. */
export function allowlisted(raw: Record<string, unknown>): Record<string, unknown> {
	const out = pick(raw, after(SCALARS, "pcr0Hash", LEGACY_SCALARS), isPlain)
	for (const [field, names] of Object.entries(TIMINGS)) {
		const timings = pick(raw[field], names, (v) => typeof v === "number")
		if (Object.keys(timings).length) out[field] = timings
	}
	for (const [field, names] of Object.entries(ENTRIES)) {
		const list = raw[field]
		if (Array.isArray(list)) out[field] = list.map((e) => pick(e, names, isPlain))
	}
	return out
}

const bigints = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v)

/** `report.json`'s text: the allowlisted fields, scrubbed of every value this process loaded. */
export const reportText = (raw: Record<string, unknown>): string => `${redact(JSON.stringify(allowlisted(raw), bigints, "\t"))}\n`

type EntryField = Exclude<keyof typeof ENTRIES, "checks">

/** One run's report, rewritten in full to `<dir>/report.json` (0600) on every `flush`. */
export class CanaryReport {
	readonly path: string
	private readonly raw: Record<string, unknown>
	private readonly started = Date.now()

	constructor(dir: string, base: { command: string; target: string; l1ChainId: number }) {
		this.path = join(dir, "report.json")
		this.raw = { version: 1, ...base, startedAt: new Date(this.started).toISOString(), steps: {}, waits: {} }
	}

	set(field: (typeof SCALARS)[number], value: Primitive | Primitive[]): void {
		this.raw[field] = value
	}

	push(field: EntryField, entry: Record<string, Primitive | Primitive[] | undefined>): void {
		this.raw[field] = [...((this.raw[field] as unknown[]) ?? []), entry]
	}

	wait(name: Wait, ms: number): void {
		;(this.raw.waits as Record<string, number>)[name] = Math.round(ms)
	}

	/** Runs `f` as step `name`, adding its wall-clock to the step's, even when it throws. */
	async step<T>(name: Step, f: () => Promise<T>): Promise<T> {
		const t0 = performance.now()
		try {
			return await f()
		} finally {
			;(this.raw.steps as Record<string, number>)[name] =
				((this.raw.steps as Record<string, number>)[name] ?? 0) + Math.round(performance.now() - t0)
		}
	}

	/** Written whole and renamed into place, so an interrupted write never loses what an earlier one recorded. */
	flush(): string {
		const tmp = `${this.path}.${process.pid}.tmp`
		writeFileSync(tmp, reportText(this.raw), { mode: 0o600 })
		renameSync(tmp, this.path)
		return this.path
	}

	/** Records the outcome and the end time, and writes the file. */
	finish(o: Outcome): string {
		this.raw.exitClass = o.exitClass
		this.raw.exitCode = o.exitCode
		if (o.errorClass !== undefined) this.raw.errorClass = o.errorClass
		this.raw.endedAt = new Date().toISOString()
		return this.flush()
	}
}
