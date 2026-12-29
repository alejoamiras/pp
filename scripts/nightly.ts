/**
 * `bun run nightly`: suites too slow for `main`'s required checks. `.github/workflows/nightly.yml`
 * runs this file from the ref it tests, main unless a dispatch names another or a pull request into the
 * integration branch brings its head, as the `JOBS` and `ADVISORY_JOBS` that file plans, so a branch's new deep suite runs in a
 * dispatch of that branch before it lands. A pull request runs only the suites its changes reach. Every suite must pass at
 * least one test: a filter that matches nothing exits 0 and would read as green.
 *
 *   bun run nightly [suite...]   every suite, or only the named ones
 *   bun scripts/nightly.ts --counts   each listed suite's count against its `expected`, running no suite
 *   bun scripts/nightly.ts --plan [suite...]   the workflow's job matrices for those suites: `required=<json>` (`JOBS`),
 *                                              `advisory=<json>` (`ADVISORY_JOBS`), and `matrix=<json>`, both in one,
 *                                              for a workflow that predates the advisory jobs
 */
import { spawn, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")

/**
 * A setup the nightly workflow gives a job only when one of its suites needs it; every job gets Bun and
 * the installed workspace. `aztec`: the Aztec CLI, its nargo and its Node 24. `foundry`: Foundry 1.7.1.
 * `pool`: the pinned pool checkout and its fixtures. `chromium`: Playwright's Chromium.
 */
export const TOOLS = ["aztec", "foundry", "pool", "chromium"] as const
export type Tool = (typeof TOOLS)[number]

export interface Suite {
	name: string
	tools: Tool[]
	/** Commands run from the repository root before the suite, in order; a failure fails the suite. */
	prepare?: string[][]
	/** Repo-relative working directory of `command`. */
	cwd: string
	command: string[]
	env?: Record<string, string>
	/** How many tests the suite's output shows passing. */
	passed: (output: string) => number
	/** The exact count the suite must pass; a skipped or deleted test fails it. */
	expected?: number
	/**
	 * How a pull request reads that count without running the suite: a command run in `cwd` with `env`,
	 * and the count its standard output shows. Every bounded suite has one.
	 */
	list?: { argv: string[]; count: (stdout: string) => number }
}

/** Sums forge's per-contract "Suite result: ok. N passed;" lines. */
export const forgePassed = (output: string): number =>
	[...output.matchAll(/Suite result: \w+\. (\d+) passed;/g)].reduce((n, m) => n + Number(m[1]), 0)

/** Reads vitest's last "Tests  N passed" summary line; a CI environment turns its colors on. */
export const vitestPassed = (output: string): number => {
	const summary = [...Bun.stripANSI(output).matchAll(/^\s*Tests\s+(.*)$/gm)].at(-1)?.[1] ?? ""
	return Number(summary.match(/(\d+) passed/)?.[1] ?? 0)
}

// $0 is the suite's name, $1 the bound in seconds, the rest the command. No `exec`: the shell outlives
// a killed command to print the seed again, and `|| code=$?` keeps it going under an inherited errexit.
const BOUNDED = `case "\${FC_SEED:-random}" in random) FC_SEED=$(( (RANDOM << 15) | RANDOM ));; esac
export FC_SEED
bound=$1
shift
echo "$0: FC_SEED=$FC_SEED, bound \${bound}s"
code=0
timeout -s KILL "$bound" "$@" || code=$?
[ "$code" -eq 0 ] || echo "$0: exited $code (137: the bound or another SIGKILL); replay with FC_SEED=$FC_SEED" >&2
exit "$code"`

/**
 * A suite under one wall-clock bound, `timeout -s KILL`, with `FC_SEED` (the caller's, else a drawn one)
 * printed before it starts and again when it fails. It passes only when exactly `expected` tests pass, so
 * a skipped or deleted test fails it. Only for commands whose cleanup the kill may skip: it reaches
 * `timeout`'s own group alone and runs no teardown. A detached group survives it unless the group ends
 * with its parent, as `@pp/run-isolation`'s owned children do; a booted stack or sandbox would be orphaned.
 * That group is not the terminal's, so a Ctrl-C on a local run leaves the command going until its bound.
 */
export function boundedSuite(s: {
	name: string
	tools?: Tool[]
	cwd: string
	argv: string[]
	minutes: number
	expected: number
	env?: Record<string, string>
	count?: (output: string) => number
	list?: Suite["list"]
}): Suite {
	return {
		name: s.name,
		tools: s.tools ?? [],
		cwd: s.cwd,
		command: ["bash", "-c", BOUNDED, s.name, String(s.minutes * 60), ...s.argv],
		env: s.env,
		passed: s.count ?? vitestPassed,
		expected: s.expected,
		list: s.list ?? vitestList(s),
	}
}

/** Reads `vitest list --json`'s array; anything else lists nothing. */
export const vitestListed = (stdout: string): number => {
	try {
		const tests: unknown = JSON.parse(stdout.slice(stdout.indexOf("[")))
		return Array.isArray(tests) ? tests.length : 0
	} catch {
		return 0
	}
}

/**
 * `vitest list` over the files of a suite run as `bun run test <file>...` in a package whose test script is
 * `bun --bun vitest run`, so it collects what the run collects; under the suite's env, a test `runIf` drops
 * is not listed. Any other suite is refused: it names its own `list`.
 */
function vitestList(s: { name: string; cwd: string; argv: string[]; count?: unknown }): NonNullable<Suite["list"]> {
	const [bun, run, test, ...files] = s.argv
	const shaped =
		s.count === undefined && `${bun} ${run} ${test}` === "bun run test" && files.length > 0 && files.every((f) => !f.startsWith("-"))
	const script = () => JSON.parse(readFileSync(join(ROOT, s.cwd, "package.json"), "utf8")).scripts?.test
	if (!shaped || script() !== "bun --bun vitest run")
		throw new Error(`${s.name}: a bounded suite needs a pull-request listing; give it \`list\``)
	return { argv: ["bun", "--bun", "vitest", "list", ...files, "--json"], count: vitestListed }
}

/** Reads `vectors/fresh.ts`'s closing line. */
const freshPassed = (output: string): number => Number(/^fresh vectors: (\d+) tests passed/m.exec(output)?.[1] ?? 0)

/** Reads `vectors/fresh.ts --list`'s one line. */
const freshListed = (stdout: string): number => Number(/^fresh vectors: (\d+) tests listed/m.exec(stdout)?.[1] ?? 0)

/** Reads the fork runner's closing line, printed only once each named Forge case has passed. */
export const sepoliaForkPassed = (output: string): number => Number(/^sepolia-fork: (\d+) fork cases passed/m.exec(output)?.[1] ?? 0)

/**
 * Reads the one line a count reporter prints: `<suite>: N/<total> passed as expected`, or `<suite>: N passed,
 * expected <total>` when N differs. A second such line, or a total other than `total`, counts 0: the reporter
 * and the suite must agree on how many tests exist.
 */
export const expectedPassed =
	(suite: string, total: number) =>
	(output: string): number => {
		const line = /^(.+): (?:(\d+)\/(\d+) passed as expected|(\d+) passed, expected (\d+))$/gm
		const lines = [...Bun.stripANSI(output).matchAll(line)].filter((m) => m[1] === suite)
		const only = lines.length === 1 ? lines[0] : undefined
		return only && Number(only[3] ?? only[5]) === total ? Number(only[2] ?? only[4]) : 0
	}

type StepsField = "asp" | "cases" | "outcome" | "steps"

/**
 * Counts the steps of the one `rehearsed` line that testnet's `rehearse` prints when `part` passes: the length of
 * its array `field` (pool1 keeps its steps in `asp`, pause its cases in `cases`, tee its outcome lines in `outcome`,
 * the others in `steps`). No such line or more than one, a line of another part, one without that array or one that
 * does not parse counts 0.
 */
export const rehearsedSteps =
	(part: string, field: StepsField) =>
	(output: string): number => {
		const lines = Bun.stripANSI(output)
			.split("\n")
			.filter((l) => l.startsWith('{"event":"rehearsed",'))
		if (lines.length !== 1) return 0
		try {
			const r = JSON.parse(lines[0] as string) as Record<string, unknown>
			const steps = r[field]
			return r.part === part && Array.isArray(steps) ? steps.length : 0
		} catch {
			return 0
		}
	}

/** Reads `rehearse <part> --list`'s one line. */
export const rehearseListed =
	(part: string) =>
	(stdout: string): number =>
		Number(new RegExp(`^rehearse ${part}: (\\d+) steps listed$`, "m").exec(stdout)?.[1] ?? 0)

/**
 * A public Sepolia gateway that needs no key and serves state at every age. Committed on purpose: it is
 * the one endpoint the fork suite gets, and `nightly.test.ts` holds it to a shape no keyed URL fits.
 */
export const SEPOLIA_FORK_ENDPOINT = "https://sepolia.gateway.tenderly.co/"

/** The forge libraries and remappings a build of contracts/bridge/evm needs. */
const L1_LIBS: string[][] = [
	["bash", "contracts/bridge/evm/scripts/install-libs.sh"],
	["bun", "packages/bridge-core/scripts/gen-remappings.ts"],
]

/** The L1 build a local stack deploys the bridge from, the pause rehearsal its factory, and the tee rehearsal its contracts. */
const L1_BUILD: string[][] = [...L1_LIBS, ["forge", "build", "--root", "contracts/bridge/evm", "--skip", "test", "script"]]

/** `real-wallet/count-reporter.ts`'s total; `nightly.test.ts` holds the two equal. */
const REAL_WALLET_TESTS = 8

/** Reads the PCR count the enclave build's `--check` matched against enclave/measurements.json. */
export const enclavePcrsMatched = (output: string): number =>
	Number(/^enclave: (\d+) PCRs match enclave\/measurements\.json$/m.exec(output)?.[1] ?? 0)

// A fresh output directory under the runner's temp, or the repository's cache dir on a local run.
const ENCLAVE_BUILD = `set -eu
root=\${RUNNER_TEMP:-$HOME/.cache/pp/nightly}
mkdir -p "$root"
out=$(mktemp -d "$root/enclave.XXXXXX")
bash scripts/enclave/build-enclave.sh --check "$out"`

/** A rehearsal part on a stack bridge-core's with-stack boots for it, after the L1 build the stack deploys the bridge from. */
function rehearsalOnStack({ name, part, expected }: { name: string; part: string; expected: number }): Suite {
	return {
		name,
		tools: ["aztec", "foundry", "pool"],
		prepare: [...L1_BUILD],
		cwd: "packages/testnet",
		command: ["bun", "run", "rehearse", part],
		passed: rehearsedSteps(part, "steps"),
		expected,
		list: { argv: ["bun", "scripts/rehearse.ts", part, "--list"], count: rehearseListed(part) },
	}
}

/** A part of the pause rehearsal: its cases at once, on bare anvils, after the committed L1 build. */
function pauseRehearsal({ name, part, expected }: { name: string; part: string; expected: number }): Suite {
	return {
		name,
		tools: ["foundry"],
		prepare: [...L1_BUILD],
		cwd: "packages/testnet",
		command: ["bun", "run", "rehearse", part],
		passed: rehearsedSteps(part, "cases"),
		expected,
	}
}

/**
 * The labelled-token network suite's files in two sets, with each set's test count; together they hold every file
 * under packages/labelled-token/test/net exactly once, which nightly.test.ts checks against the directory.
 */
export const LABELLED_TOKEN_NET_SHARDS: Record<string, { files: string[]; expected: number }> = {
	"labelled-token-net-a": { files: ["test/net/batch.test.ts", "test/net/move.test.ts", "test/net/request.test.ts"], expected: 14 },
	"labelled-token-net-b": {
		files: [
			"test/net/births.test.ts",
			"test/net/change.test.ts",
			"test/net/hold.test.ts",
			"test/net/phase.test.ts",
			"test/net/recovery.test.ts",
			"test/net/validity.test.ts",
		],
		expected: 18,
	},
}

export const SUITES: Suite[] = [
	// contracts/bridge/evm owns the script and the Foundry `nightly` profile it runs; the libraries and
	// remappings it assumes are prepared here, as the pull-request job prepares them.
	{
		name: "bridge-l1-fuzz-invariant",
		tools: ["foundry"],
		prepare: [...L1_LIBS],
		cwd: ".",
		command: ["bash", "contracts/bridge/evm/scripts/nightly.sh"],
		passed: forgePassed,
	},
	// packages/local-stack owns the case: a stack left idle for 1920 s moves neither chain. Its stack
	// boots the pool and deploys the bridge from its L1 build.
	{
		name: "local-stack-long-idle",
		tools: ["aztec", "foundry", "pool"],
		prepare: [...L1_BUILD],
		cwd: "packages/local-stack",
		command: ["bun", "run", "test:integration:long"],
		passed: vitestPassed,
	},
	// Property files at ten times their pull-request runs; each bound covers its tests' timeouts at that scale.
	boundedSuite({
		name: "label-paths-properties",
		cwd: "packages/label-paths",
		argv: ["bun", "run", "test", "src/codec.property.test.ts"],
		minutes: 5,
		expected: 4,
		env: { FC_RUNS_SCALE: "10" },
	}),
	boundedSuite({
		name: "bridge-spec-properties",
		cwd: "packages/bridge-spec",
		argv: ["bun", "run", "test", "src/lean-imt.property.test.ts"],
		minutes: 7,
		expected: 4,
		env: { FC_RUNS_SCALE: "10", FC_DEEP: "1" },
	}),
	// The forge and Noir parity suites against four corpora, built from FC_SEED to FC_SEED + 3. Their
	// preparation and the pin check of what nargo fetched run inside the same bound.
	boundedSuite({
		name: "bridge-spec-fresh-vectors",
		tools: ["aztec", "foundry"],
		cwd: ".",
		argv: [
			"bash",
			"-c",
			[
				"bash contracts/bridge/evm/scripts/install-libs.sh",
				"bun packages/bridge-core/scripts/gen-remappings.ts",
				"bun packages/bridge-spec/vectors/fresh.ts",
				"bun scripts/ci-cd/crates.ts check-pins keystone",
			].join(" && "),
		],
		minutes: 8,
		expected: 324,
		env: { FC_RUNS_SCALE: "4" },
		count: freshPassed,
		list: { argv: ["bun", "packages/bridge-spec/vectors/fresh.ts", "--list"], count: freshListed },
	}),
	// The bridge client's model test and properties. The model test's coverage floor runs at the pull-request seed only.
	boundedSuite({
		name: "bridge-client-model",
		cwd: "packages/bridge-core",
		argv: [
			"bun",
			"run",
			"test",
			"src/client/submit.model.test.ts",
			"src/client/attempts.property.test.ts",
			"src/client/boundary.property.test.ts",
			"src/l1-gas.property.test.ts",
			"src/client/chunks.property.test.ts",
			"src/client/exits.property.test.ts",
		],
		minutes: 10,
		expected: 24,
		env: { FC_RUNS_SCALE: "10" },
	}),
	// The ASP answer guard, the incremental birth scan, web's ASP proxy and allowance, and the testnet deployment file, at ten times
	// their pull-request runs. Each bound is three times the local time plus at least 2 minutes, under the
	// tests' summed time limits at that scale: a property that slows toward its limit ends at the bound,
	// which prints the seed again.
	boundedSuite({
		name: "asp-bot-properties",
		cwd: "packages/asp-bot",
		argv: ["bun", "run", "test", "src/asp.property.test.ts", "src/births/incremental.property.test.ts"],
		minutes: 11,
		expected: 11,
		env: { FC_RUNS_SCALE: "10" },
	}),
	boundedSuite({
		name: "web-properties",
		cwd: "apps/web",
		argv: ["bun", "run", "test", "scripts/proxy.property.test.ts", "scripts/asp-allowance.property.test.ts"],
		minutes: 3,
		expected: 2,
		env: { FC_RUNS_SCALE: "10" },
	}),
	boundedSuite({
		name: "testnet-properties",
		cwd: "packages/testnet",
		argv: ["bun", "run", "test", "src/schema.property.test.ts"],
		minutes: 3,
		expected: 6,
		env: { FC_RUNS_SCALE: "10" },
	}),
	// The policy's per-label conservation, its settle check's exit multiset and field binding, its validity check's
	// refusals near a real request, and its answers to changes of the committed recordings, at ten times their
	// pull-request runs, the recordings' sweep over every leaf; about six minutes on a loaded host.
	boundedSuite({
		name: "tee-policy-properties",
		cwd: "packages/tee-policy",
		argv: [
			"bun",
			"run",
			"test",
			"src/conservation.property.test.ts",
			"src/settle.property.test.ts",
			"src/validity.property.test.ts",
			"fixtures/recordings.property.test.ts",
		],
		minutes: 20,
		expected: 24,
		env: { FC_RUNS_SCALE: "10" },
	}),
	// packages/sepolia-fork owns the cases: the bridge's L1 side against the live Sepolia pool and Aztec
	// testnet Inbox, on an anvil fork of a pinned block. Not bounded here: the runner starts its own process
	// group and enforces its own deadline with teardown. The workflow has fetched the pool already.
	{
		name: "sepolia-fork",
		tools: ["foundry", "pool"],
		prepare: [...L1_LIBS, ["forge", "build", "--root", "contracts/bridge/evm"]],
		cwd: "packages/sepolia-fork",
		command: ["bun", "run", "run", "--require-rpc"],
		env: { SEPOLIA_RPC_URL: SEPOLIA_FORK_ENDPOINT },
		passed: sepoliaForkPassed,
		expected: 4,
	},
	// packages/testnet owns the parts below, each on an anvil fork of Sepolia at its last finalized block,
	// forked through the public endpoint testnet-own.json commits, with keys generated into a scratch home
	// and every send to the fork. The fork anvil's group ends with the part, so the kill at the bound ends it
	// too, leaving the run's directory under ~/.cache/pp. The workflow has fetched the pool already.
	// `fork`: the own target's `keys`, `fund`, `deploy-pool`, `verify-deployment --pool-only`, the mock ASP
	// for both owners and three `seed`s; then each key's gas against its budget, and `fund-sponsor`'s
	// deposit and its two reruns, with the fee asset handler the live Aztec node names.
	boundedSuite({
		name: "testnet-fork-rehearsal",
		tools: ["foundry", "pool"],
		cwd: "packages/testnet",
		argv: ["bun", "run", "rehearse", "fork"],
		minutes: 5,
		expected: 11,
		count: rehearsedSteps("fork", "steps"),
		list: { argv: ["bun", "scripts/rehearse.ts", "fork", "--list"], count: rehearseListed("fork") },
	}),
	// `send-faults`: `fund` and `deploy-pool` through fronts that fail as a public gateway does, a deploy
	// stopped past its send budget and one killed mid-deploy. Its timing checks are a refusal span of at
	// least 33 s inside the 35 s send budget and forge's exit within 120 s of the kill. The deploy it kills
	// runs as a group of its own, and forge as another: a kill at the bound leaves both until their next
	// read fails against the fronts that died with the part, at most the relay's 35 s read budget.
	boundedSuite({
		name: "testnet-send-faults-rehearsal",
		tools: ["foundry", "pool"],
		cwd: "packages/testnet",
		argv: ["bun", "run", "rehearse", "send-faults"],
		minutes: 8,
		expected: 7,
		count: rehearsedSteps("send-faults", "steps"),
		list: { argv: ["bun", "scripts/rehearse.ts", "send-faults", "--list"], count: rehearseListed("send-faults") },
	}),
	// `pool1`: the operator target's `fund`, `verify-deployment --pool-only` and `seed` cases, the
	// operator's ASP replaced by a recorded stand-in.
	boundedSuite({
		name: "testnet-pool1-rehearsal",
		tools: ["foundry", "pool"],
		cwd: "packages/testnet",
		argv: ["bun", "run", "rehearse", "pool1"],
		minutes: 5,
		expected: 8,
		count: rehearsedSteps("pool1", "asp"),
		list: { argv: ["bun", "scripts/rehearse.ts", "pool1", "--list"], count: rehearseListed("pool1") },
	}),
	// packages/e2e-kit owns the tier: web's screens against the wallet's pinned release, approved in its
	// own windows, on a local stack the runner boots and reaps. Not bounded here: it starts detached
	// groups. The stack deploys the bridge from its L1 build, which the workflow does not make.
	{
		name: "real-wallet",
		tools: ["aztec", "foundry", "pool", "chromium"],
		prepare: [...L1_BUILD],
		cwd: "packages/e2e-kit",
		command: ["bun", "run", "test:real-wallet"],
		passed: expectedPassed("real-wallet", REAL_WALLET_TESTS),
		expected: REAL_WALLET_TESTS,
	},
	// packages/testnet owns the part `stack`: deploy, verify, the bot and its restart, open, a canary with real proofs,
	// pause, sender-pays from an L2 deployer at 0, a Fee Juice top-up of the L2 deployer and its rerun, births on a stub
	// token read back by the watch; on a stack that bridge-core's with-stack boots, stops and checks for residue. Sandbox
	// keys only. Not bounded here: the stack is a set of detached groups. The stack deploys the bridge from its L1 build,
	// which the workflow does not make.
	rehearsalOnStack({
		name: "testnet-stack-rehearsal",
		part: "stack",
		expected: 22,
	}),
	// The parts `canary-failures-a` and `-b`: part `canary-failures`'s five failure paths in two parts, each with its own
	// deploy, open, bot and stand-in on a stack of its own, as above.
	rehearsalOnStack({
		name: "testnet-canary-failures-a",
		part: "canary-failures-a",
		expected: 6,
	}),
	rehearsalOnStack({
		name: "testnet-canary-failures-b",
		part: "canary-failures-b",
		expected: 5,
	}),
	// packages/bridge-core owns the cases: the policy signer's recovery on one stack that its with-stack boots and stops,
	// each case starting and stopping its own signers. Not bounded here, and unlisted: the stack is a set of detached
	// groups, and `vitest list` runs the setup that attaches to it. The stack deploys the bridge from its L1 build.
	{
		name: "policy-recovery",
		tools: ["aztec", "foundry", "pool"],
		prepare: [...L1_BUILD],
		cwd: "packages/bridge-core",
		command: ["bun", "run", "test:integration:recovery"],
		passed: vitestPassed,
		expected: 5,
	},
	// packages/bridge-core owns the cases: the record cases whose shapes no other live suite sends (`LIVE_CASES`), made
	// again on one stack its with-stack boots and stops, into a folder of their own that `fixtures:check` then reads. Not
	// bounded here, and unlisted, as policy-recovery. Its filter is the cases' names, so a renamed case drops the count.
	{
		name: "policy-recordings",
		tools: ["aztec", "foundry", "pool"],
		prepare: [...L1_BUILD],
		cwd: "packages/bridge-core",
		command: ["bun", "scripts/record-fixtures.ts", "--live"],
		passed: vitestPassed,
		expected: 4,
	},
	// packages/testnet owns the part `pause`, run here as its two parts: `pause-finality`, the case that waits out the
	// CLI's 30-minute finality budget, and `pause-rest`, the guardian's other failure and recovery cases and `deploy`'s
	// stale-build and older-class refusals, all at once, each on a bare local anvil with anvil's well-known keys. Not
	// bounded here: each case runs the CLI as a group of its own. Its factory comes from the L1 build, which must be the
	// committed one.
	pauseRehearsal({
		name: "testnet-pause-finality",
		part: "pause-finality",
		expected: 1,
	}),
	pauseRehearsal({
		name: "testnet-pause-rest",
		part: "pause-rest",
		expected: 7,
	}),
	// packages/testnet owns the cases: deploy-tee-registry, tee-register and cosign-settle through their command bodies
	// on a bare anvil it owns, against a recorded enclave attestation, under the committed L1 build. It keeps no case
	// list: it throws on a failed case, and prints its outcome line only when every case passed. Each case writes a
	// fixed number of lines (tee-register's 14 ledger rows, which it checks, among them), so a dropped case moves 41.
	{
		name: "testnet-tee-rehearsal",
		tools: ["foundry"],
		prepare: [...L1_BUILD],
		cwd: "packages/testnet",
		command: ["bun", "run", "rehearse", "tee"],
		passed: rehearsedSteps("tee", "outcome"),
		expected: 41,
	},
	// packages/labelled-token owns the cases: the token across three PXEs on one local network, from
	// discovery with no registered sender to births, run here as two sets of files, each on a network of its own.
	// Not bounded here: its global setup boots detached groups, stops them and checks nothing is left. No listing
	// either: `vitest list` runs that setup. Owning the network runs its idle and expiry cases, which an attached run skips.
	...Object.entries(LABELLED_TOKEN_NET_SHARDS).map(
		([name, { files, expected }]): Suite => ({
			name,
			tools: ["aztec"],
			cwd: "packages/labelled-token",
			command: ["bun", "run", "test:net", ...files],
			passed: vitestPassed,
			expected,
		}),
	),
	// The enclave image rebuilt from scratch: its base images, Debian snapshots, crates, npm tarballs and RPMs are
	// all fetched again by pin, so a source that stops serving the pinned bytes fails here before a pull request.
	{
		name: "enclave-reproducible",
		tools: [],
		cwd: ".",
		command: ["bash", "-c", ENCLAVE_BUILD],
		passed: enclavePcrsMatched,
		expected: 3,
	},
]

/** A job of the nightly workflow: its suites, run in order on a runner of their own. */
export interface Job {
	name: string
	/** The bound on its `bun run nightly` step. */
	minutes: number
	suites: string[]
}

/**
 * The jobs whose legs `nightly-status` counts on a pull request into oxide, which a merge there requires, and
 * `nightly` on a schedule or a dispatch, run at once, split by measured duration so that each ends in about 16
 * minutes. Every suite is in exactly one job of `JOBS` or `ADVISORY_JOBS`, and no job takes a check's name.
 */
export const JOBS: Job[] = [
	// The seven cases at once; stalled and nonce-gap each wait out the CLI's 10-minute stall budget.
	{ name: "pause-rest", minutes: 25, suites: ["testnet-pause-rest"] },
	// The invariant campaigns about 9 minutes, ProcessorPortalInvariant's two tests most of it.
	{ name: "l1-fuzz", minutes: 20, suites: ["bridge-l1-fuzz-invariant"] },
	// The policy's properties first, with no tool, so a change that reaches only them boots no stack: their 20-minute
	// bound, then 25 for the four record cases, about 6 minutes on a fast host, and their stack's boot, about 2.
	{ name: "policy-recordings", minutes: 45, suites: ["tee-policy-properties", "policy-recordings"] },
	{ name: "policy-recovery", minutes: 30, suites: ["policy-recovery"] },
	{ name: "real-wallet", minutes: 20, suites: ["real-wallet"] },
	// Each about 12 minutes, its stack's boot and the part's own deploy and setup included.
	{ name: "stack", minutes: 30, suites: ["testnet-stack-rehearsal"] },
	{ name: "canary-failures-a", minutes: 30, suites: ["testnet-canary-failures-a"] },
	{ name: "canary-failures-b", minutes: 30, suites: ["testnet-canary-failures-b"] },
	// Each about 11 minutes, its network's boot included.
	{ name: "labelled-token-net-a", minutes: 25, suites: ["labelled-token-net-a"] },
	{ name: "labelled-token-net-b", minutes: 25, suites: ["labelled-token-net-b"] },
	// Two hosted builds took about 3 minutes each; the image needs about 6 GB of the runner's disk.
	{ name: "enclave-reproducible", minutes: 20, suites: ["enclave-reproducible"] },
	{
		name: "short-suites",
		// 65 minutes for the bounded suites' bounds and 5 for what has no bound, the tee rehearsal (161 s on a fast
		// host) and the L1 builds, with a quarter in hand. At their measured times all eleven take about 11.
		minutes: 88,
		suites: [
			"label-paths-properties",
			"bridge-spec-properties",
			"bridge-spec-fresh-vectors",
			"bridge-client-model",
			"asp-bot-properties",
			"web-properties",
			"testnet-properties",
			"testnet-fork-rehearsal",
			"testnet-send-faults-rehearsal",
			"testnet-pool1-rehearsal",
			"testnet-tee-rehearsal",
		],
	},
]

/** A job neither `nightly-status` nor `nightly` waits for, and the one line that names the real clock it waits on. */
export interface AdvisoryJob extends Job {
	reason: string
}

/**
 * The jobs whose legs `nightly advisory` counts, a check nothing requires: advisory because each waits on a real
 * clock past 20 minutes, never because it was red. Whoever merges next into oxide reads the last `nightly advisory`
 * first; on a schedule or a dispatch a red one fails the run as any other. `nightly.test.ts` pins these three.
 */
export const ADVISORY_JOBS: AdvisoryJob[] = [
	{
		name: "long-idle",
		minutes: 50,
		suites: ["local-stack-long-idle"],
		reason: "it watches an idle stack for 32 minutes of real time, the span its slow timers need",
	},
	{
		name: "pause-finality",
		minutes: 45,
		suites: ["testnet-pause-finality"],
		reason: "it waits out the pause CLI's own 30-minute finality budget, which a shorter wait would not prove",
	},
	{
		name: "sepolia-fork",
		// Its own 33-minute deadline and the L1 build.
		minutes: 40,
		suites: ["sepolia-fork"],
		reason: "its pool user syncs 1.26 M blocks of logs through the public gateway, one 1,000-block window at a time",
	},
]

/** Minutes a job gets beyond its step's bound: setup before it, a cold Aztec install the slowest, and the upload after. */
export const JOB_SLACK_MINUTES = 25

/** One entry of the workflow's matrix: a job, its suites as one space-separated string, and a flag per tool. */
export type MatrixJob = { name: string; suites: string; minutes: number; timeout: number } & Record<Tool, boolean>

/**
 * A matrix of the workflow: every job of `jobs` that holds one of `names` (every job when none), with only those of
 * its suites and the tools they need. The pool's fetch takes corepack from the Aztec setup's Node 24, so a job
 * that gets the pool gets Aztec too.
 */
export function plan(names: readonly string[], jobs: readonly Job[] = JOBS): { include: MatrixJob[] } {
	const include: MatrixJob[] = []
	for (const job of jobs) {
		const suites = SUITES.filter((s) => job.suites.includes(s.name) && (!names.length || names.includes(s.name)))
		if (!suites.length) continue
		const tools = new Set(suites.flatMap((s) => s.tools))
		if (tools.has("pool")) tools.add("aztec")
		const flags = Object.fromEntries(TOOLS.map((t) => [t, tools.has(t)])) as Record<Tool, boolean>
		const timeout = job.minutes + JOB_SLACK_MINUTES
		include.push({ name: job.name, suites: suites.map((s) => s.name).join(" "), minutes: job.minutes, timeout, ...flags })
	}
	return { include }
}

/** Why a finished suite failed, or undefined when it passed. */
export function verdict(suite: Suite, status: number | null, output: string): string | undefined {
	if (status !== 0) return `${suite.name}: exited ${status}`
	const n = suite.passed(output)
	if (n === 0) return `${suite.name}: matched no test`
	if (suite.expected !== undefined && n !== suite.expected) return `${suite.name}: ${n} tests passed, expected ${suite.expected}`
	return undefined
}

/** The 1-based line of `expected:` inside the named suite's entry of this file's source. */
export function expectedLine(source: string, name: string): number | undefined {
	const lines = source.split("\n")
	const start = lines.findIndex((l) => l.trim() === `name: "${name}",`)
	if (start < 0) return undefined
	for (let i = start + 1; i < lines.length && !/^\s*name: "/.test(lines[i] ?? ""); i++)
		if (/^\s*expected: \d+,$/.test(lines[i] ?? "")) return i + 1
	return undefined
}

/** Why a suite's listed count fails its `expected`, naming the line to change, or undefined when they agree. */
export function countVerdict(suite: Suite, listed: number, source: string): string | undefined {
	if (listed === suite.expected) return undefined
	const line = expectedLine(source, suite.name)
	const at = line === undefined ? "its `expected` in scripts/nightly.ts" : `scripts/nightly.ts:${line}`
	if (listed === 0) return `${suite.name}: its listing showed no test; ${at} pins ${suite.expected}`
	return `${suite.name}: ${listed} tests listed, expected ${suite.expected}; set \`expected: ${listed},\` at ${at}`
}

/** Lists every suite that has a listing and checks its count; prints the suites it cannot list. */
function checkCounts(): number {
	const source = readFileSync(import.meta.path, "utf8")
	const failures: string[] = []
	for (const suite of SUITES) {
		if (suite.list === undefined) {
			console.log(`- ${suite.name}: not listed here`)
			continue
		}
		const [cmd = "", ...args] = suite.list.argv
		const r = spawnSync(cmd, args, {
			cwd: join(ROOT, suite.cwd),
			env: { ...process.env, ...suite.env },
			encoding: "utf8",
			timeout: 120_000,
			maxBuffer: 64 * 1024 * 1024,
		})
		if (r.status !== 0) process.stderr.write(`${suite.name}: \`${suite.list.argv.join(" ")}\` exited ${r.status}\n${r.stderr}`)
		const failure = countVerdict(suite, r.status === 0 ? suite.list.count(r.stdout) : 0, source)
		console.log(failure === undefined ? `✔ ${suite.name}: ${suite.expected} tests listed` : `✖ ${failure}`)
		if (failure !== undefined) failures.push(failure)
	}
	return failures.length > 0 ? 1 : 0
}

/** Runs a command with its output streamed through and kept. */
function run(command: string[], cwd: string, env: Record<string, string> = {}): Promise<{ status: number | null; output: string }> {
	return new Promise((resolve) => {
		const child = spawn(command[0], command.slice(1), { cwd: join(ROOT, cwd), env: { ...process.env, ...env } })
		let output = ""
		const keep = (sink: NodeJS.WriteStream) => (chunk: Buffer) => {
			output += chunk
			sink.write(chunk)
		}
		child.stdout.on("data", keep(process.stdout))
		child.stderr.on("data", keep(process.stderr))
		child.on("error", (e) => resolve({ status: null, output: `${output}${e.message}` }))
		child.on("close", (status) => resolve({ status, output }))
	})
}

async function runSuite(suite: Suite): Promise<string | undefined> {
	console.log(`\n=== ${suite.name} ===`)
	for (const step of suite.prepare ?? []) {
		const { status } = await run(step, ".")
		if (status !== 0) return `${suite.name}: \`${step.join(" ")}\` exited ${status}`
	}
	const { status, output } = await run(suite.command, suite.cwd, suite.env)
	return verdict(suite, status, output)
}

if (import.meta.main && process.argv[2] === "--counts") {
	if (process.argv.length > 3) {
		console.error("usage: bun scripts/nightly.ts --counts")
		process.exit(2)
	}
	process.exit(checkCounts())
}

/** The named suites, refusing the run when one is unknown. */
function suiteNames(names: string[]): string[] {
	const unknown = names.filter((n) => !SUITES.some((s) => s.name === n))
	if (unknown.length) {
		console.error(`unknown suite: ${unknown.join(", ")}; known: ${SUITES.map((s) => s.name).join(", ")}`)
		process.exit(2)
	}
	return names
}

// A workflow that predates the advisory jobs reads only `matrix`, and counts every leg of it.
if (import.meta.main && process.argv[2] === "--plan") {
	const names = suiteNames(process.argv.slice(3))
	console.log(`matrix=${JSON.stringify(plan(names, [...JOBS, ...ADVISORY_JOBS]))}`)
	console.log(`required=${JSON.stringify(plan(names))}`)
	console.log(`advisory=${JSON.stringify(plan(names, ADVISORY_JOBS))}`)
	process.exit(0)
}

if (import.meta.main) {
	const names = suiteNames(process.argv.slice(2))
	const failures: string[] = []
	for (const suite of SUITES.filter((s) => !names.length || names.includes(s.name))) {
		const failure = await runSuite(suite)
		if (failure) failures.push(failure)
	}
	for (const f of failures) console.error(`✖ ${f}`)
	process.exit(failures.length ? 1 : 0)
}
