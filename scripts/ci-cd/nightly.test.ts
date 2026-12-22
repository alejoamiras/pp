import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { LIVE_CASES } from "../../packages/bridge-core/scripts/live-cases"
import { REAL_WALLET_TESTS } from "../../packages/e2e-kit/real-wallet/count-reporter"
import { FORK_CASES } from "../../packages/sepolia-fork/src/forge"
import {
	CANARY_FAILURES_SHARDS,
	CANARY_FAILURES_STEPS,
	canaryFailuresSteps,
	FORK_STEPS,
	PAUSE_CASES,
	PAUSE_SHARDS,
	SEND_FAULTS_STEPS,
	STACK_STEPS,
} from "../../packages/testnet/src/rehearse/steps"
import { OPERATOR_FORK_STEPS } from "../../packages/testnet/src/rehearse/operator-steps"
import {
	ADVISORY_JOBS,
	boundedSuite,
	countVerdict,
	enclavePcrsMatched,
	expectedLine,
	expectedPassed,
	forgePassed,
	JOB_SLACK_MINUTES,
	JOBS,
	LABELLED_TOKEN_NET_SHARDS,
	plan,
	SEPOLIA_FORK_ENDPOINT,
	rehearseListed,
	rehearsedSteps,
	SUITES,
	type Suite,
	sepoliaForkPassed,
	verdict,
	vitestListed,
	vitestPassed,
} from "../nightly"

const ROOT = join(import.meta.dir, "..", "..")
const SOURCE = readFileSync(join(ROOT, "scripts", "nightly.ts"), "utf8")

const forgeSuite = SUITES[0]

test("a nightly suite fails when it exits non-zero or passes no test", () => {
	const ran = "Suite result: ok. 3 passed; 0 failed; 0 skipped\nSuite result: ok. 1 passed; 0 failed; 0 skipped"
	expect(forgePassed(ran)).toBe(4)
	expect(verdict(forgeSuite, 0, ran)).toBeUndefined()
	expect(verdict(forgeSuite, 0, "No tests match the provided pattern")).toBe(`${forgeSuite.name}: matched no test`)
	expect(verdict(forgeSuite, 1, ran)).toBe(`${forgeSuite.name}: exited 1`)
})

test("a vitest suite counts only its summary's passed tests, colored or not", () => {
	const colored =
		"\u001b[2m Test Files \u001b[22m \u001b[1m\u001b[32m1 passed\u001b[39m\u001b[22m (1)\n\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m1 passed\u001b[39m\u001b[22m | \u001b[33m3 skipped\u001b[39m (4)"
	expect(vitestPassed(colored)).toBe(1)
	expect(vitestPassed("      Tests  1 failed | 2 passed (3)")).toBe(2)
	expect(vitestPassed("      Tests  4 skipped (4)")).toBe(0)
})

test("suite names are unique", () => {
	expect(new Set(SUITES.map((s) => s.name)).size).toBe(SUITES.length)
})

test("a bounded suite keeps the caller's seed, prints it again on failure, and passes only at its count", () => {
	const list = { argv: ["true"], count: () => 2 }
	const suite = boundedSuite({ name: "probe", cwd: ".", argv: ["bash", "-c", "exit 3"], minutes: 1, expected: 2, list })
	const run = spawnSync(suite.command[0] as string, suite.command.slice(1), {
		env: { ...process.env, FC_SEED: "42", SHELLOPTS: "errexit" },
		encoding: "utf8",
	})
	expect(run.status).toBe(3)
	expect(run.stdout).toContain("probe: FC_SEED=42, bound 60s")
	expect(run.stderr).toContain("probe: exited 3 (137: the bound or another SIGKILL); replay with FC_SEED=42")
	expect(verdict(suite, 0, "      Tests  1 passed | 1 skipped (2)")).toBe("probe: 1 tests passed, expected 2")
	expect(verdict(suite, 0, "      Tests  2 passed (2)")).toBeUndefined()
})

/**
 * A key rides in userinfo, a query, a fragment or a path, so the committed endpoint carries none of them:
 * https, a bare host on the default port, the root path. Checked on the raw text too, since `URL` drops an
 * empty `?` or `#`.
 */
const keylessGateway = (raw: string): boolean => {
	const url = URL.parse(raw)
	return (
		url !== null &&
		url.protocol === "https:" &&
		url.username === "" &&
		url.password === "" &&
		url.port === "" &&
		url.pathname === "/" &&
		!/[@?#]/.test(raw)
	)
}

test("the sepolia-fork suite gets a committed keyless gateway, and counts only its runner's closing line", () => {
	const suite = SUITES.find((s) => s.name === "sepolia-fork")
	expect(suite?.env).toEqual({ SEPOLIA_RPC_URL: SEPOLIA_FORK_ENDPOINT })
	expect(keylessGateway(SEPOLIA_FORK_ENDPOINT)).toBe(true)
	expect(URL.parse(SEPOLIA_FORK_ENDPOINT)?.hostname).toBe("sepolia.gateway.tenderly.co")
	for (const keyed of [
		"https://user:pass@sepolia.gateway.tenderly.co/",
		"https://key@sepolia.gateway.tenderly.co/",
		"https://sepolia.gateway.tenderly.co/?key=abc",
		"https://sepolia.gateway.tenderly.co/?",
		"https://sepolia.gateway.tenderly.co/#abc",
		"http://sepolia.gateway.tenderly.co/",
		"https://sepolia.gateway.tenderly.co/v2/abc",
		"https://sepolia.gateway.tenderly.co:8443/",
	])
		expect(keylessGateway(keyed), keyed).toBe(false)
	expect(suite?.expected).toBe(4)
	expect(sepoliaForkPassed("sepolia-fork: 4 fork cases passed\n")).toBe(4)
	expect(sepoliaForkPassed("Suite result: ok. 4 passed; 0 failed; 0 skipped")).toBe(0)
})

test("the labelled-token network suite runs as two sets of files, unbounded and unlisted, that hold each of its files once", () => {
	const dir = join(ROOT, "packages", "labelled-token")
	// The network config's own include, so a file it would collect is one this test lists.
	expect(readFileSync(join(dir, "vitest.net.config.ts"), "utf8")).toContain('include: ["test/net/**/*.test.ts"]')
	const files = readdirSync(join(dir, "test", "net"), { recursive: true, encoding: "utf8" })
		.filter((f) => f.endsWith(".test.ts"))
		.map((f) => `test/net/${f}`)
	const shards = Object.entries(LABELLED_TOKEN_NET_SHARDS)
	expect(shards.flatMap(([, s]) => s.files).toSorted(), "a new file goes in one set").toEqual(files.toSorted())
	expect(
		shards.reduce((n, [, s]) => n + s.expected, 0),
		"the 32 tests of one run of every file",
	).toBe(32)
	for (const [name, { files, expected }] of shards) {
		const suite = SUITES.find((s) => s.name === name)
		expect(suite).toMatchObject({ cwd: "packages/labelled-token", command: ["bun", "run", "test:net", ...files], expected })
		// Its global setup starts detached groups, which a bounded suite's kill would orphan, and `vitest list` runs it.
		expect(suite?.list).toBeUndefined()
		expect(suite?.env).toBeUndefined()
	}
})

test("the enclave suite passes only on the build's own match line, at all three PCRs", () => {
	const suite = SUITES.find((s) => s.name === "enclave-reproducible")
	expect(suite).toMatchObject({ cwd: ".", expected: 3, passed: enclavePcrsMatched })
	expect(suite?.command.at(-1)).toContain("build-enclave.sh --check")
	// Unbounded: a kill would leave the builder's privileged container running. The job's step bound stops it.
	expect(suite?.command).toHaveLength(3)
	expect(suite?.list).toBeUndefined()
	expect(enclavePcrsMatched("build.log tail\nenclave: 3 PCRs match enclave/measurements.json\n")).toBe(3)
	expect(enclavePcrsMatched("echo 'enclave: 3 PCRs match enclave/measurements.json'\n"), "a quoted echo is not the line").toBe(0)
	expect(enclavePcrsMatched("enclave: PCR1 differs from enclave/measurements.json\n")).toBe(0)
})

test("the real-wallet suite counts only its reporter's one line, at the reporter's total", () => {
	const suite = SUITES.find((s) => s.name === "real-wallet")
	expect(suite).toMatchObject({ cwd: "packages/e2e-kit", command: ["bun", "run", "test:real-wallet"], expected: 8 })
	expect(suite?.expected, "the suite and the kit's reporter agree on the total").toBe(REAL_WALLET_TESTS)
	// It starts detached process groups, which a bounded suite's kill would orphan.
	expect(suite?.command[0]).not.toBe("bash")
	expect(suite?.prepare?.at(-1)).toEqual(["forge", "build", "--root", "contracts/bridge/evm", "--skip", "test", "script"])
	const count = expectedPassed("real-wallet", 8)
	const ran = "  8 passed (2.1m)\nreal-wallet: 8/8 passed as expected\n[real-wallet] state in s; nothing of the run survives\n"
	expect(count(ran)).toBe(8)
	expect(count("\u001b[2mreal-wallet: 8/8 passed as expected\u001b[22m\n")).toBe(8)
	if (suite) {
		expect(verdict(suite, 0, ran)).toBeUndefined()
		expect(verdict(suite, 0, "  1 skipped\n  7 passed (2.1m)\nreal-wallet: 7 passed, expected 8\n")).toBe(
			"real-wallet: 7 tests passed, expected 8",
		)
		expect(verdict(suite, 0, "  9 passed (2.1m)\nreal-wallet: 9 passed, expected 8\n")).toBe("real-wallet: 9 tests passed, expected 8")
	}
	expect(count("  8 passed (2.1m)\n")).toBe(0)
	expect(count("real-wallet: 8/8 passed as expected\nreal-wallet: 8/8 passed as expected\n")).toBe(0)
	expect(count("real-wallet: 8/9 passed as expected\n")).toBe(0)
	expect(count("real-wallet: 8 passed, expected 9\n")).toBe(0)
	expect(count("other: 8/8 passed as expected\n")).toBe(0)
})

test("every bounded suite has a pull-request listing, and one the check cannot derive is refused", () => {
	// boundedSuite's script takes the suite's name as its $0.
	const bounded = SUITES.filter((s) => s.command[0] === "bash" && s.command[1] === "-c" && s.command[3] === s.name)
	expect(bounded.map((s) => s.name)).toEqual([
		"label-paths-properties",
		"bridge-spec-properties",
		"bridge-spec-fresh-vectors",
		"bridge-client-model",
		"asp-bot-properties",
		"web-properties",
		"testnet-properties",
		"tee-policy-properties",
		"testnet-fork-rehearsal",
		"testnet-send-faults-rehearsal",
		"testnet-pool1-rehearsal",
	])
	for (const s of bounded) expect(s.list, s.name).toBeDefined()
	const refused =
		(argv: string[], cwd = "packages/bridge-core") =>
		() =>
			boundedSuite({ name: "probe", cwd, argv, minutes: 1, expected: 1 })
	expect(refused(["bash", "-c", "true"])).toThrow("probe: a bounded suite needs a pull-request listing")
	expect(refused(["bun", "run", "test"])).toThrow("needs a pull-request listing")
	expect(refused(["bun", "run", "test", "--coverage"])).toThrow("needs a pull-request listing")
	expect(refused(["bun", "run", "test", "src/x.test.ts"], "."), "the root's test script is not vitest").toThrow(
		"needs a pull-request listing",
	)
	expect(refused(["bun", "run", "test", "src/x.test.ts"])().list?.argv).toEqual([
		"bun",
		"--bun",
		"vitest",
		"list",
		"src/x.test.ts",
		"--json",
	])
})

/** The files no suite names as an argument, from its `cwd`, while running at ten times their pull-request runs. */
const unrunProperties = (files: string[], suites: Suite[]): string[] =>
	files.filter((f) => !suites.some((s) => s.env?.FC_RUNS_SCALE === "10" && s.command.some((arg) => join(s.cwd, arg) === f)))

test("every tracked property file runs in a nightly suite at ten times its runs", () => {
	const git = spawnSync("git", ["ls-files", "--", "*.property.test.ts"], { cwd: ROOT, encoding: "utf8" })
	expect(git.status).toBe(0)
	const files = git.stdout.split("\n").filter(Boolean)
	expect(files.length).toBeGreaterThan(0)
	expect(unrunProperties(files, SUITES)).toEqual([])
	// Each file counts only through its own suite's argument: taken out of it, that file alone is reported.
	for (const f of files) {
		const without = SUITES.map((s) => ({ ...s, command: s.command.filter((arg) => join(s.cwd, arg) !== f) }))
		expect(unrunProperties(files, without), f).toEqual([f])
	}
	const unscaled = SUITES.map((s) => ({ ...s, env: { ...s.env, FC_RUNS_SCALE: "1" } }))
	expect(unrunProperties(files, unscaled)).toEqual(files)
})

test("a listing counts only vitest's JSON array", () => {
	expect(vitestListed('[{"name":"a","file":"f"},{"name":"b","file":"f"}]\n')).toBe(2)
	expect(vitestListed("(!) a warning\n[]")).toBe(0)
	expect(vitestListed("a 2 passed\n")).toBe(0)
	expect(vitestListed('{"name":"a"}')).toBe(0)
})

test("a count that differs from `expected` names the suite and the line that pins it", () => {
	const suite = SUITES.find((s) => s.name === "bridge-client-model")
	if (!suite?.expected) throw new Error("bridge-client-model has no expected count")
	const line = expectedLine(SOURCE, suite.name) ?? 0
	expect(SOURCE.split("\n")[line - 1]?.trim()).toBe(`expected: ${suite.expected},`)
	expect(countVerdict(suite, suite.expected, SOURCE)).toBeUndefined()
	expect(countVerdict(suite, suite.expected + 1, SOURCE)).toBe(
		`bridge-client-model: ${suite.expected + 1} tests listed, expected ${suite.expected}; set \`expected: ${suite.expected + 1},\` at scripts/nightly.ts:${line}`,
	)
	expect(countVerdict(suite, 0, SOURCE)).toBe(
		`bridge-client-model: its listing showed no test; scripts/nightly.ts:${line} pins ${suite.expected}`,
	)
	for (const s of SUITES.filter((s) => s.list)) expect(expectedLine(SOURCE, s.name), s.name).toBeGreaterThan(0)
})

test("the unit-test workflow checks the counts on every pull request", () => {
	const unit = Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows/_unit-tests.yml"), "utf8")).jobs["unit-tests"]
	expect(unit.if).toBeUndefined()
	expect(unit.steps.map((step: { run?: string }) => step.run)).toContain("bun scripts/nightly.ts --counts")
	const quality = Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows/pr-quick.yml"), "utf8")).jobs
	expect(quality["unit-tests"]).toMatchObject({ uses: "./.github/workflows/_unit-tests.yml" })
	expect(quality["unit-tests"].if).toBeUndefined()
})

test("the sepolia-fork suite expects exactly its runner's named cases", () => {
	expect(SUITES.find((s) => s.name === "sepolia-fork")?.expected).toBe(FORK_CASES.length)
})

test("the policy-recordings suite expects exactly its live record cases", () => {
	expect(SUITES.find((s) => s.name === "policy-recordings")?.expected).toBe(LIVE_CASES.length)
})

test("the pool1 rehearsal counts the steps of its one `rehearsed` line, at the steps the rehearsal lists", () => {
	expect(SUITES.find((s) => s.name === "testnet-pool1-rehearsal")?.expected).toBe(OPERATOR_FORK_STEPS.length)
	const count = rehearsedSteps("pool1", "asp")
	const line = (part: string, steps: number) =>
		`${JSON.stringify({ event: "rehearsed", part, block: "1", asp: Array.from({ length: steps }, (_, i) => ({ step: `s${i}`, requests: [] })) })}\n`
	expect(count(`testnet-pool1-rehearsal: FC_SEED=1, bound 300s\n[pool1] seed exited 2\n${line("pool1", 8)}`)).toBe(8)
	expect(count(`\u001b[2m${line("pool1", 8)}`)).toBe(8)
	expect(count(line("pool1", 8) + line("pool1", 8))).toBe(0)
	expect(count(line("fork", 8))).toBe(0)
	expect(count('{"event":"rehearsed","part":"pool1","asp":[\n')).toBe(0)
	expect(count('{"event":"rehearsed","part":"pool1"}\n')).toBe(0)
	expect(count("[rehearse] pool1 failed: seed exited 1\n")).toBe(0)
	const listed = rehearseListed("pool1")
	expect(listed("rehearse pool1: 8 steps listed\n")).toBe(8)
	expect(listed("rehearse fork: 8 steps listed\n")).toBe(0)
	expect(listed("rehearse pool1: 8 steps listed, and more\n")).toBe(0)
})

test("the fork and send-faults rehearsals count the steps of their one `rehearsed` line, at the steps each lists", () => {
	const line = (part: string, n: number, field = "steps") =>
		`${JSON.stringify({ event: "rehearsed", part, block: "1", [field]: Array.from({ length: n }, (_, i) => `s${i}`) })}\n`
	for (const [part, steps] of [
		["fork", FORK_STEPS],
		["send-faults", SEND_FAULTS_STEPS],
	] as const) {
		expect(SUITES.find((s) => s.name === `testnet-${part}-rehearsal`)?.expected, part).toBe(steps.length)
		const count = rehearsedSteps(part, "steps")
		expect(count(`testnet-${part}-rehearsal: FC_SEED=1, bound 300s\n[${part}] fund 6055 ms\n${line(part, 7)}`)).toBe(7)
		expect(count(line(part, 7) + line(part, 7))).toBe(0)
		expect(count(line("pool1", 7))).toBe(0)
		expect(count(line(part, 7, "asp")), "pool1's field is not theirs").toBe(0)
		expect(count(`[rehearse] ${part} failed: deploy-pool exited 1\n`)).toBe(0)
		const listed = rehearseListed(part)
		expect(listed(`rehearse ${part}: ${steps.length} steps listed\n`)).toBe(steps.length)
		expect(listed(`rehearse pool1: ${steps.length} steps listed\n`)).toBe(0)
	}
})

test("the stack rehearsal's parts each run on a stack of their own, and the canary-failures parts hold each case once", () => {
	const parts: [suite: string, part: string, steps: readonly string[]][] = [
		["testnet-stack-rehearsal", "stack", STACK_STEPS],
		...Object.entries(CANARY_FAILURES_SHARDS).map(
			([part, cases]) => [`testnet-${part}`, part, canaryFailuresSteps(cases)] as [string, string, readonly string[]],
		),
	]
	for (const [name, part, steps] of parts) {
		const suite = SUITES.find((s) => s.name === name)
		expect(suite, name).toMatchObject({ cwd: "packages/testnet", command: ["bun", "run", "rehearse", part], expected: steps.length })
		expect(suite?.list?.argv).toEqual(["bun", "scripts/rehearse.ts", part, "--list"])
		expect(suite?.prepare?.at(-1)).toEqual(["forge", "build", "--root", "contracts/bridge/evm", "--skip", "test", "script"])
		const line = (p: string, n: number) =>
			`${JSON.stringify({ event: "rehearsed", part: p, steps: Array.from({ length: n }, (_, i) => `s${i}`) })}\n`
		expect(suite?.passed(`[${part}] run pp-stack-1 pid 1\n${line(part, steps.length)}`)).toBe(steps.length)
		expect(suite?.passed(line(part, steps.length) + line(part, steps.length))).toBe(0)
		expect(suite?.passed(line("pool1", steps.length)), "another part's line is not its").toBe(0)
	}
	// Every step that is not a shard's case is the setup or the checks each shard repeats, so a new case placed in
	// neither shard fails here rather than running in both.
	const cases = Object.values(CANARY_FAILURES_SHARDS).flat()
	expect(new Set(cases).size).toBe(cases.length)
	expect(CANARY_FAILURES_STEPS.filter((s) => !(cases as readonly string[]).includes(s))).toEqual([
		"deploy, open, bot, stand-in enclave",
		"bot stops",
		"no key left",
	])
	// That case leaves burns unsettled and the entries paused, so nothing may follow it on its stack.
	expect(CANARY_FAILURES_SHARDS["canary-failures-b"].at(-1)).toBe("interrupted at the ragequit, then pause")
})

test("the pause rehearsal runs as two parts that hold each case once, each counting the cases of its `rehearsed` line", () => {
	// The advisory part waits out the 30-minute finality budget and nothing else; every other case stays in a blocking job.
	expect(PAUSE_SHARDS["pause-finality"]).toEqual(["finality-timeout"])
	const shards = Object.entries(PAUSE_SHARDS)
	expect(shards.flatMap(([, cases]) => cases).toSorted()).toEqual([...PAUSE_CASES].toSorted())
	const line = (part: string, n: number, field = "cases") =>
		`${JSON.stringify({ event: "rehearsed", part, [field]: Array.from({ length: n }, (_, i) => ({ case: `c${i}`, ms: 1, outcome: [] })) })}\n`
	for (const [part, cases] of shards) {
		const suite = SUITES.find((s) => s.name === `testnet-${part}`)
		if (suite === undefined) throw new Error(part)
		expect(suite).toMatchObject({ cwd: "packages/testnet", command: ["bun", "run", "rehearse", part], tools: ["foundry"] })
		expect(suite.expected).toBe(cases.length)
		// Each case runs the CLI as a group of its own, which a bounded suite's kill would orphan.
		expect(suite.list).toBeUndefined()
		expect(suite.prepare?.at(-1)).toEqual(["forge", "build", "--root", "contracts/bridge/evm", "--skip", "test", "script"])
		const n = cases.length
		expect(suite.passed(`[${part}] ${n} cases at once, each on its own anvil\n${line(part, n)}`), part).toBe(n)
		expect(suite.passed(line("pause", n)), `${part}: the whole part's line is not its`).toBe(0)
		expect(suite.passed(line(part, n, "steps")), `${part}: the other parts' field is not its`).toBe(0)
		expect(suite.passed(line(part, n) + line(part, n)), part).toBe(0)
		expect(suite.passed(`[rehearse] ${part} failed: cases failed: stalled\n`), part).toBe(0)
	}
})

test("the tee rehearsal counts the outcome lines of its one `rehearsed` line, unbounded, after the L1 build", () => {
	const suite = SUITES.find((s) => s.name === "testnet-tee-rehearsal")
	expect(suite).toMatchObject({ cwd: "packages/testnet", command: ["bun", "run", "rehearse", "tee"], tools: ["foundry"] })
	// It refuses an L1 build other than the committed one. Its step's limit bounds it; the anvil it owns is a
	// `@pp/run-isolation` owned group, which ends with the rehearsal however it stops.
	expect(suite?.prepare?.at(-1)).toEqual(["forge", "build", "--root", "contracts/bridge/evm", "--skip", "test", "script"])
	expect(suite?.list).toBeUndefined()
	expect(suite?.expected).toBe(41)
	expect(JOBS.find((j) => j.suites.includes("testnet-tee-rehearsal"))?.name).toBe("short-suites")
	const count = rehearsedSteps("tee", "outcome")
	const line = (part: string, n: number, field = "outcome") =>
		`${JSON.stringify({ event: "rehearsed", part, [field]: Array.from({ length: n }, (_, i) => `case ${i}`) })}\n`
	expect(count(`[tee] l1Rpc served the commands only the guards' calls\n${line("tee", 41)}`)).toBe(41)
	expect(count(line("tee", 41, "steps")), "another part's field is not its").toBe(0)
	expect(count(line("pause", 7))).toBe(0)
	expect(count("[tee] failed; its logs and files stay in /x\n")).toBe(0)
	// A run whose `rehearsed` line is missing, or lists no outcome, fails as one that passed no test.
	if (suite === undefined) throw new Error("no tee suite")
	expect(verdict(suite, 0, line("tee", 41))).toBeUndefined()
	expect(verdict(suite, 0, line("tee", 40))).toBe("testnet-tee-rehearsal: 40 tests passed, expected 41")
	expect(verdict(suite, 0, "[tee] l1Rpc served the commands only the guards' calls\n")).toBe("testnet-tee-rehearsal: matched no test")
	expect(verdict(suite, 0, line("tee", 0))).toBe("testnet-tee-rehearsal: matched no test")
})

test("every suite runs in exactly one nightly job, required or advisory, whose step bound leaves the job time to set up and upload", () => {
	const jobs = [...JOBS, ...ADVISORY_JOBS]
	expect(jobs.flatMap((j) => j.suites).toSorted(), "a new suite goes in one list").toEqual(SUITES.map((s) => s.name).toSorted())
	expect(new Set(jobs.map((j) => j.name)).size).toBe(jobs.length)
	for (const job of jobs) expect(job.name, "a job name is safe in a check's name").toMatch(/^[a-z0-9][a-z0-9-]*$/)
	expect(JOB_SLACK_MINUTES).toBeGreaterThanOrEqual(20)
})

test("only the three suites that wait on wall-clock budgets are advisory, each with its reason in one line", () => {
	expect(ADVISORY_JOBS.map((j) => [j.name, j.suites])).toEqual([
		["long-idle", ["local-stack-long-idle"]],
		["pause-finality", ["testnet-pause-finality"]],
		["sepolia-fork", ["sepolia-fork"]],
	])
	for (const job of ADVISORY_JOBS) expect(job.reason, job.name).toMatch(/^[^\n]{20,120}$/)
	const out = spawnSync("bun", [join(ROOT, "scripts", "nightly.ts"), "--plan", "sepolia-fork"], { encoding: "utf8" })
	expect(out.status).toBe(0)
	expect(out.stdout.trimEnd().split("\n")).toEqual([
		`matrix=${JSON.stringify(plan(["sepolia-fork"], ADVISORY_JOBS))}`,
		'required={"include":[]}',
		`advisory=${JSON.stringify(plan(["sepolia-fork"], ADVISORY_JOBS))}`,
	])
})

// A dispatch can run a workflow from before the advisory jobs on a ref with them: that workflow reads `matrix` alone, and
// counts every leg of it in `nightly`. behavior-gating.test.ts holds the other pairing, this workflow on an older plan.
test("the plan's `matrix` holds every job of both lists, for a workflow that predates the advisory jobs", () => {
	const out = spawnSync("bun", [join(ROOT, "scripts", "nightly.ts"), "--plan"], { encoding: "utf8" })
	expect(out.status).toBe(0)
	const lines = Object.fromEntries(
		out.stdout
			.trimEnd()
			.split("\n")
			.map((l) => [
				l.slice(0, l.indexOf("=")),
				JSON.parse(l.slice(l.indexOf("=") + 1)) as { include: { name: string; suites: string }[] },
			]),
	)
	expect(Object.keys(lines)).toEqual(["matrix", "required", "advisory"])
	expect(lines.matrix).toEqual(plan([], [...JOBS, ...ADVISORY_JOBS]))
	expect(lines.matrix?.include.flatMap((j) => j.suites.split(" ")).toSorted()).toEqual(SUITES.map((s) => s.name).toSorted())
	expect(lines.required).toEqual(plan([]))
	expect(lines.advisory).toEqual(plan([], ADVISORY_JOBS))
})

test("the plan keeps only the named suites, sets up only the tools they need, and the pool brings Aztec", () => {
	const all = plan([]).include
	expect(all.map((j) => j.name)).toEqual(JOBS.map((j) => j.name))
	expect(all.flatMap((j) => j.suites.split(" "))).toEqual(JOBS.flatMap((j) => j.suites))
	const advisory = plan([], ADVISORY_JOBS).include
	expect(advisory.map((j) => j.name)).toEqual(ADVISORY_JOBS.map((j) => j.name))
	expect(plan(["local-stack-long-idle"]).include, "an advisory suite is in no required leg").toEqual([])
	for (const job of [...all, ...advisory]) {
		expect(job.timeout - job.minutes, job.name).toBe(JOB_SLACK_MINUTES)
		if (job.pool) expect(job.aztec, `${job.name}: ppv2-fetch takes corepack from setup-aztec's Node 24`).toBe(true)
	}
	expect(plan(["real-wallet"]).include).toEqual([
		{ name: "real-wallet", suites: "real-wallet", minutes: 20, timeout: 45, aztec: true, foundry: true, pool: true, chromium: true },
	])
	const short = JOBS.find((j) => j.name === "short-suites")
	expect(plan(["web-properties", "testnet-pool1-rehearsal"]).include).toEqual([
		{
			name: "short-suites",
			suites: "web-properties testnet-pool1-rehearsal",
			minutes: short?.minutes,
			timeout: (short?.minutes ?? 0) + JOB_SLACK_MINUTES,
			aztec: true,
			foundry: true,
			pool: true,
			chromium: false,
		},
	])
	expect(plan(["web-properties"]).include[0]).toMatchObject({ aztec: false, foundry: false, pool: false, chromium: false })
	// The policy's properties share a job with the record cases, and set up nothing the cases' stack needs.
	const recordings = JOBS.find((j) => j.name === "policy-recordings")
	expect(plan(["tee-policy-properties"]).include).toEqual([
		{
			name: "policy-recordings",
			suites: "tee-policy-properties",
			minutes: recordings?.minutes,
			timeout: (recordings?.minutes ?? 0) + JOB_SLACK_MINUTES,
			aztec: false,
			foundry: false,
			pool: false,
			chromium: false,
		},
	])
	expect(plan(["policy-recordings", "tee-policy-properties"]).include[0]).toMatchObject({
		suites: "tee-policy-properties policy-recordings",
		aztec: true,
		foundry: true,
		pool: true,
	})
	expect(plan(["testnet-pause-rest"]).include[0]).toMatchObject({ aztec: false, foundry: true, pool: false, chromium: false })
})
