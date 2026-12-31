/**
 * Proves a parity suite reads the vectors: a control copy must pass in full, then a copy with one
 * expected value flipped per section (a rejection's name swapped) must fail every section's test,
 * each failure naming that vector. Any other failure (compile, setup, read, timeout) fails the run.
 *
 * Usage: bun vectors/mutate.ts --suite ts|sol|nr|cosign-ts|cosign-sol
 */
import { spawnSync } from "node:child_process"
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { AZTEC_DIR, type NargoTest, nargoTest } from "./nargo"
import { renderNoir } from "./render-nr"
import { type MessagesReport, REPORT_ENV } from "./vitest-messages"

export const PKG = fileURLToPath(new URL("..", import.meta.url))
const TIMEOUT_MS = 600_000
const MESSAGES_REPORTER = join(PKG, "vectors", "vitest-messages.ts")

/** The expected value each section's mutation flips. */
const WIRE_TARGET: Record<string, string> = {
	tags: "value",
	data: "data",
	in: "content",
	out: "content",
	ragequit: "content",
	hash1: "out",
	hash2: "out",
	commitment: "commitment",
	aspLeaf: "leaf",
	leanImt: "root",
	combinedRoot: "root",
	bridgeKeys: "digest",
	claimKey: "key",
	claimSalt: "salt",
	claimSecretHash: "secretHash",
	birth: "label",
	request: "validity",
	sealedRequest: "label",
	noteCommitment: "commitment",
	noteHash: "noteHash",
	messageNullifier: "nullifier",
	logTag: "siloedTag",
	linkHash: "linkHash",
	linkHashWide: "linkHash",
	validity: "digest",
	validitySignature: "signature",
	registerSigner: "leaf",
	validityDiscovery: "refusal",
	blockHeader: "hash",
}

/**
 * A vector file, the value each section's mutation flips, and the rejection-code swap that keeps the file's set
 * of codes intact, so only the swapped vector fails.
 */
type Vectors = { path: string; target: Record<string, string>; swap: readonly [string, string] }
const WIRE: Vectors = { path: join(PKG, "vectors", "v1.json"), target: WIRE_TARGET, swap: ["AmountOutOfRange", "FieldOutOfRange"] }
const COSIGN: Vectors = {
	path: join(PKG, "vectors", "cosign-v2.json"),
	target: { exitIds: "exitId", cases: "digest" },
	swap: ["IndexOutOfRange", "FieldOutOfRange"],
}

type Lang = "ts" | "sol" | "nr"
type TestResult = { status: string; message: string }
/**
 * `exitCode` is the runner's own status: a report saying "passed" from a process that failed is no pass.
 * `tests` is keyed by section; `raw` keeps every test the runner reported under its own name (forge's prefixed
 * by its contract), duplicates included.
 */
export type Outcome = {
	tests: Map<string, TestResult>
	raw: readonly (TestResult & { name: string })[]
	exitCode: number | null
	error?: string
}
/** `forgeTests`, for a forge suite, is the exact list its contract must run, each passing. */
export type Suite = {
	lang: Lang
	vectors: Vectors
	sections: readonly string[]
	forgeTests?: readonly string[]
	run(vectorsPath: string, runDir: string): Outcome
}
type Row = Record<string, unknown>
export type Mutation = { section: string; index: number }

const flipLowBit = (hex: string) => `${hex.slice(0, -1)}${(Number.parseInt(hex.slice(-1), 16) ^ 1).toString(16)}`

/** Rewrites the copy in place; returns which vector of each section changed. */
function mutate(vectors: Record<string, Row[]>, suite: Suite): Mutation[] {
	return suite.sections.map((section) => {
		const rows = vectors[section]
		if (rows === undefined || rows.length === 0) throw new Error(`missing section ${section}`)
		if (section === "rejections") {
			const [from, to] = suite.vectors.swap
			// A row without `langs` binds every implementation that reads the file.
			const index = rows.findIndex((r) => r.error === from && ((r.langs as Lang[] | undefined)?.includes(suite.lang) ?? true))
			if (index < 0) throw new Error(`no ${from} rejection for ${suite.lang}`)
			;(rows[index] as Row).error = to
			return { section, index }
		}
		// tags[0] is the data tag, which Noir does not hold.
		const index = section === "tags" ? 1 : Math.floor(rows.length / 2)
		const field = suite.vectors.target[section] as string
		const row = rows[index] as Row
		row[field] = flipLowBit(row[field] as string)
		return { section, index }
	})
}

/**
 * Runs `vitest run <args>` in `cwd` and reads each test's failure by its errors' messages
 * (`vitest-messages.ts`), never by a stack, which can lack the message the check looks for.
 */
export function runVitest(cwd: string, args: readonly string[], env: Record<string, string>, runDir: string): Outcome {
	const report = join(runDir, `report-${Date.now()}.json`)
	const proc = spawnSync("bun", ["--bun", "vitest", "run", ...args, `--reporter=${MESSAGES_REPORTER}`], {
		cwd,
		env: { ...process.env, ...env, [REPORT_ENV]: report },
		timeout: TIMEOUT_MS,
		encoding: "utf8",
	})
	if (proc.error || proc.signal)
		return { tests: new Map(), raw: [], exitCode: null, error: `vitest did not finish: ${proc.error ?? proc.signal}` }
	let parsed: MessagesReport
	try {
		parsed = JSON.parse(readFileSync(report, "utf8"))
	} catch {
		return { tests: new Map(), raw: [], exitCode: proc.status, error: `no vitest report:\n${proc.stdout}\n${proc.stderr}` }
	}
	const raw = parsed.tests.map((t) => ({ name: t.name, status: t.state, message: t.messages.join("\n") }))
	const tests = new Map(raw.map(({ name, ...t }) => [name, t]))
	return {
		tests,
		raw,
		exitCode: proc.status,
		error: tests.size === 0 ? `suite did not load: ${parsed.errors.join("\n") || proc.stderr}` : undefined,
	}
}

function vitestSuite(): Suite {
	return {
		lang: "ts",
		vectors: WIRE,
		sections: [...Object.keys(WIRE_TARGET), "rejections"],
		run: (vectorsPath, runDir) => runVitest(PKG, ["src/vectors.test.ts"], { BRIDGE_SPEC_VECTORS: vectorsPath }, runDir),
	}
}

function cosignVitestSuite(): Suite {
	return {
		lang: "ts",
		vectors: COSIGN,
		sections: [...Object.keys(COSIGN.target), "rejections"],
		run: (vectorsPath, runDir) => runVitest(PKG, ["src/cosign.test.ts"], { BRIDGE_SPEC_COSIGN_VECTORS: vectorsPath }, runDir),
	}
}

type ForgeReport = Record<string, { test_results?: Record<string, { status: string; reason: string | null }> }>

/**
 * Runs one forge test contract on a vector file named by `envVar`. Needs the pinned forge on PATH; the mutant lives
 * under vectors/, inside foundry.toml's read grant.
 */
function forgeRun(contract: string, envVar: string): Suite["run"] {
	return (vectorsPath) => {
		const proc = spawnSync("forge", ["test", "--match-contract", `^${contract}$`, "--json"], {
			cwd: join(PKG, "..", "..", "contracts", "bridge", "evm"),
			env: { ...process.env, [envVar]: vectorsPath },
			timeout: TIMEOUT_MS,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		})
		if (proc.error || proc.signal)
			return { tests: new Map(), raw: [], exitCode: null, error: `forge did not finish: ${proc.error ?? proc.signal}` }
		let report: ForgeReport
		try {
			report = JSON.parse(proc.stdout.slice(proc.stdout.indexOf("{")))
		} catch {
			return {
				tests: new Map(),
				raw: [],
				exitCode: proc.status,
				error: `no forge report:\n${proc.stdout.slice(-2000)}\n${proc.stderr.slice(-2000)}`,
			}
		}
		const results = Object.entries(report).flatMap(([contract, s]) =>
			Object.entries(s.test_results ?? {}).map(([name, r]) => ({
				contract,
				name,
				status: r.status === "Success" ? "passed" : "failed",
				message: r.reason ?? "",
			})),
		)
		// `test_in()` reports section `in`; fuzz tests keep their names and must pass in the control run.
		const tests = new Map(results.map(({ name, status, message }) => [name.replace(/^test_(\w+)\(\)$/, "$1"), { status, message }]))
		const raw = results.map(({ contract, name, status, message }) => ({ name: `${contract}:${name}`, status, message }))
		return {
			tests,
			raw,
			exitCode: proc.status,
			error: tests.size === 0 ? `suite did not run:\n${proc.stderr.slice(-2000)}` : undefined,
		}
	}
}

function forgeSuite(): Suite {
	return {
		lang: "sol",
		vectors: WIRE,
		sections: ["tags", "data", "in", "out", "ragequit", "registerSigner", "rejections"],
		forgeTests: FORGE_TESTS,
		run: forgeRun("(BridgeMessageV1Test|NitroRealFixtureTest)", "BRIDGE_SPEC_VECTORS"),
	}
}

function cosignForgeSuite(): Suite {
	return {
		lang: "sol",
		vectors: COSIGN,
		sections: ["exitIds", "cases"],
		forgeTests: ["test_counts()", "test_tag()", "test_exitIds()", "test_cases()"].map((t) => `test/CosignV2.t.sol:CosignV2Test:${t}`),
		run: forgeRun("CosignV2Test", "BRIDGE_SPEC_COSIGN_VECTORS"),
	}
}

const NR_SECTION_OF: Record<string, string> = {
	v1_tags: "tags",
	v1_in: "in",
	v1_out: "out",
	v1_ragequit: "ragequit",
	v1_hash1: "hash1",
	v1_hash2: "hash2",
	v1_commitment: "commitment",
	v1_asp_leaf: "aspLeaf",
	v1_lean_imt: "leanImt",
	v1_combined_root: "combinedRoot",
	v1_claim_secret_hash: "claimSecretHash",
	v1_birth: "birth",
	v1_request: "request",
	v1_sealed_request: "sealedRequest",
	v1_note_commitment: "noteCommitment",
	v1_note_hash: "noteHash",
	v1_message_nullifier: "messageNullifier",
	v1_log_tag: "logTag",
	v1_link_hash: "linkHash",
	v1_validity_record: "validity",
	v1_validity_signature: "validitySignature",
	v1_register_signer: "registerSigner",
	v1_validity_discovery: "validityDiscovery",
	v1_block_header: "blockHeader",
}

/** Copies keystone and its path dependencies (no target/) so the generated module can be swapped. */
function copyKeystone(into: string): string {
	const deps = [...readFileSync(join(AZTEC_DIR, "keystone", "Nargo.toml"), "utf8").matchAll(/path = "\.\.\/([\w-]+)"/g)].map(
		(m) => m[1] as string,
	)
	for (const crate of ["keystone", ...deps]) {
		cpSync(join(AZTEC_DIR, crate), join(into, crate), { recursive: true, filter: (p) => !p.split(/[\\/]/).includes("target") })
	}
	return join(into, "keystone")
}

/** Section tests by section; each per-vector rejection test is `rejections[i]` and folds into `rejections`. */
function bySection(results: readonly NargoTest[]): Map<string, TestResult> {
	const tests = new Map<string, TestResult>()
	const failedRejections: string[] = []
	for (const t of results) {
		const status = t.event === "ok" ? "passed" : "failed"
		const rejection = /^v1_rejection_(\d+)_/.exec(t.name)
		const key = rejection === null ? (NR_SECTION_OF[t.name] ?? t.name) : `rejections[${Number(rejection[1])}]`
		tests.set(key, { status, message: t.message })
		if (rejection !== null && status === "failed") failedRejections.push(`${key} ${t.name}\n${t.message}`)
	}
	tests.set("rejections", { status: failedRejections.length === 0 ? "passed" : "failed", message: failedRejections.join("\n") })
	return tests
}

/** Each run gets a fresh copy under ~/.cache/pp/spec/mutate/; only that directory is removed. */
function nargoSuite(): Suite {
	return {
		lang: "nr",
		vectors: WIRE,
		sections: [...Object.values(NR_SECTION_OF), "rejections"],
		run(vectorsPath) {
			const dir = join(homedir(), ".cache", "pp", "spec", "mutate", `${Date.now()}-${process.pid}`)
			try {
				const keystone = copyKeystone(dir)
				writeFileSync(join(keystone, "src", "vectors_v1.nr"), renderNoir(JSON.parse(readFileSync(vectorsPath, "utf8"))))
				// Only the generated module: the mutation is in it, and the legacy keystone tests run in vectors:nargo.
				const run = nargoTest(keystone, { filter: "vectors_v1::", timeoutMs: TIMEOUT_MS })
				const raw = run.tests.map((t) => ({ name: t.name, status: t.event === "ok" ? "passed" : "failed", message: t.message }))
				return { tests: bySection(run.tests), raw, exitCode: run.exitCode, error: run.error }
			} finally {
				rmSync(dir, { recursive: true, force: true })
			}
		},
	}
}

export const SUITES = {
	ts: vitestSuite,
	sol: forgeSuite,
	nr: nargoSuite,
	"cosign-ts": cosignVitestSuite,
	"cosign-sol": cosignForgeSuite,
} satisfies Record<Lang, () => Suite> & Record<string, () => Suite>

/**
 * The forge suite's tests by full name. The `sol` mutation run holds the contract to this list on every
 * pull request that reaches it, and `fresh.ts` holds each nightly corpus to it.
 */
export const FORGE_TESTS = [
	"test_counts()",
	"test_tags()",
	"test_data()",
	"test_in()",
	"test_out()",
	"test_ragequit()",
	"test_rejections()",
	"testFuzz_dataDecodesToItsTagAndSecretHash(uint256)",
	"testFuzz_amountInRangeEncodes(uint256)",
	"testFuzz_amountAboveRangeReverts(uint256)",
]
	.map((t) => `test/BridgeMessageV1.t.sol:BridgeMessageV1Test:${t}`)
	.concat(
		[
			"test_registerSigner()",
			"test_realAttestation_registersEnclaveKey()",
			"test_rootCertificate_isThePinnedRoot()",
			"test_alteredDocumentOrSignature_isRefused()",
			"test_signatureStagedAgainstAnotherLeaf_leavesTheDocumentsOwnPair()",
			"test_signatureStagedAgainstAnotherLeafFirst_leavesTheDocumentsOwnPair()",
			"test_unapprovedPcr0_isRefused()",
			"test_keysOtherThanAttested_areRefused()",
			"test_deployedDomain_refusesTheRecording()",
			"test_deployedDomain_givesTheSharedVector()",
			"test_attestationPastMaxAge_isRefused()",
			"test_expiredLeafCertificate_isRefused()",
			"test_certificateItsParentDidNotSign_isRefused()",
			"test_certificateBeforeItsNotBefore_isRefused()",
			"test_registration_recordsTheAttestedKeysAndItsLeafOnce()",
			"test_deploy_refusesEachUnusableConfiguration()",
			"test_offCurveKeyOrUserDataNot32Bytes_isRefused()",
		].map((t) => `test/NitroRealFixture.t.sol:NitroRealFixtureTest:${t}`),
	)

/** The run must hold exactly the expected names, each once, each passed. */
export function byName(lang: string, outcome: Outcome, expected: readonly string[]): string[] {
	const ran = outcome.raw.map((t) => t.name).sort()
	const want = [...expected].sort()
	const problems = outcome.raw
		.filter((t) => t.status !== "passed")
		.map((t) => `${lang}: ${t.name} ${t.status}\n${t.message.slice(0, 2000)}`)
	if (ran.join("\n") !== want.join("\n")) {
		const missing = want.filter((n) => !ran.includes(n))
		const unexpected = ran.filter((n) => !want.includes(n))
		problems.push(`${lang}: ran ${ran.length} tests, expected ${want.length}; missing [${missing}], unexpected [${unexpected}]`)
	}
	return problems
}

/** Runner, test and required-section failures of a run on unchanged vectors. */
export function verifyControl(suite: Suite, outcome: Outcome): string[] {
	if (outcome.error) return [`control: ${outcome.error}`]
	if (outcome.exitCode !== 0) return [`control: runner exited ${outcome.exitCode}`]
	const problems = [...outcome.tests]
		.filter(([, t]) => t.status !== "passed")
		.map(([name, t]) => `control: ${name} ${t.status}\n${t.message}`)
	for (const section of suite.sections) if (!outcome.tests.has(section)) problems.push(`control: no test for ${section}`)
	return problems
}

/** Mutant failures: each flipped section must fail naming its vector, and nothing else may fail. */
export function verifyMutant(mutations: Mutation[], outcome: Outcome, control: Outcome): string[] {
	if (outcome.error) return [`mutant: ${outcome.error}`]
	if (outcome.exitCode === 0) return ["mutant: runner exited 0 although vectors were flipped"]
	const missing = [...control.tests.keys()].filter((name) => !outcome.tests.has(name)).map((name) => `mutant: ${name} did not run`)
	const expected = new Set(mutations.flatMap(({ section, index }) => [section, `${section}[${index}]`]))
	const unexpected = [...outcome.tests]
		.filter(([name, t]) => t.status !== "passed" && !expected.has(name))
		.map(([name, t]) => `mutant: ${name} ${t.status} with none of its vectors flipped\n${t.message.slice(0, 400)}`)
	const caught = mutations.flatMap(({ section, index }) => {
		const t = outcome.tests.get(section)
		const name = `${section}[${index}]`
		if (t === undefined) return [`mutant: no test for ${section}`]
		if (t.status !== "failed") return [`mutant: ${section} ${t.status} despite ${name} flipped`]
		return t.message.includes(name) ? [] : [`mutant: ${section} failed without naming ${name}:\n${t.message.slice(0, 400)}`]
	})
	return [...missing, ...unexpected, ...caught]
}

function main(): number {
	const name = process.argv[process.argv.indexOf("--suite") + 1] ?? ""
	const make = (SUITES as Record<string, () => Suite>)[name]
	if (!process.argv.includes("--suite") || make === undefined) {
		console.error(`usage: bun vectors/mutate.ts --suite ${Object.keys(SUITES).join("|")}`)
		return 2
	}
	const suite = make()
	const runDir = join(PKG, "vectors", ".mutated", `${name}-${Date.now()}-${process.pid}`)
	mkdirSync(runDir, { recursive: true })
	try {
		const control = join(runDir, "control.json")
		copyFileSync(suite.vectors.path, control)
		const controlOutcome = suite.run(control, runDir)
		const problems = verifyControl(suite, controlOutcome)
		if (problems.length === 0 && suite.forgeTests) problems.push(...byName(name, controlOutcome, suite.forgeTests))
		if (problems.length === 0) {
			const vectors = JSON.parse(readFileSync(suite.vectors.path, "utf8")) as Record<string, Row[]>
			const mutations = mutate(vectors, suite)
			const mutant = join(runDir, "mutant.json")
			writeFileSync(mutant, JSON.stringify(vectors, null, "\t"))
			problems.push(...verifyMutant(mutations, suite.run(mutant, runDir), controlOutcome))
		}
		for (const p of problems) console.error(p)
		console.log(
			problems.length === 0 ? `mutation ${name}: control passed, ${suite.sections.length} sections caught` : "mutation failed",
		)
		return problems.length === 0 ? 0 : 1
	} finally {
		rmSync(runDir, { recursive: true, force: true })
	}
}

if (import.meta.main) process.exit(main())
