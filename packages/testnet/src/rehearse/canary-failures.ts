/**
 * Rehearsal part `canary-failures`, on a running local stack (`PP_STACK_MANIFEST`): the bot's post of an
 * approval Ethereum has not finalized and the canary's failure exits, through the real CLIs with
 * `--rehearse`, each staged from outside behind a loopback proxy. An approval above the bot's held
 * `finalized`, which the bot still posts; a screened exit the node refuses, which ends the canary red with
 * that exit listed unsettled; an Outbox that shows no root, so the canary exits 3, then `canary --settle`
 * over every burn it listed, co-signed by a second stand-in enclave; a canary interrupted once its screened
 * exit landed, then `canary --settle` over its burns; a canary interrupted once its ragequit landed, then
 * `pause`. Every canary signs with the first stand-in, started with the part ({@link standIn}). Each
 * `--settle` is held to {@link settleChecks}.
 */
import { randomBytes } from "node:crypto"
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { PORTAL_FACTORY_ABI, parseStackManifest, serializeStackManifest } from "@pp/bridge-core"
import { LOCAL_ASP } from "@pp/bridge-core/sandbox"
import { CleanupStack, killGroup, type OwnedChild } from "@pp/run-isolation/process"
import { groupGone, groupMembers } from "@pp/run-isolation/process-group"
import { createPublicClient, type Hex, http, isAddressEqual, type PublicClient, toHex } from "viem"
import type { TestnetDeployment } from "../schema"
import { finalizedAt, outboxWithoutRoots, refuseSendWhile, startRpcProxy } from "./proxy"
import { type Event, eventsOf, startCli, untilEvent } from "./runner"
import { assertNoKeyIn, expectedOf, loadScratch, must, type Scratch, writeScratch } from "./scratch"
import { AMOUNTS, deployBridge, type StackRun, stackFile, stackRun, startBot, stopBot } from "./stack"
import { burnsOf, burnsTotal, type CanaryRun, canaryToEnd, expectAll, sameHashes, settleChecks } from "./settles"
import { signerFlag, type StandIn, standIn, type StandInRun } from "./stand-in"
import { CANARY_FAILURES_STEPS, canaryFailuresSteps, stepsOf } from "./steps"

/** A rehearsal's exit 3: three or so 15 s polls of an Outbox that never shows a root. */
const EXIT_3_BUDGET_MS = 40_000
const CANARY_MS = 20 * 60_000
/** The bot asks the ASP API no sooner than its 5-minute floor, then posts. */
const APPROVAL_POST_MS = 10 * 60_000

export type CanaryFailuresResult = Partial<
	Record<
		"approvalBeforeFinality" | "refusedScreenedExit" | "exit3ThenSettle" | "interruptedExitThenSettle" | "interruptedThenPause",
		number
	>
> & {
	steps: string[]
}

type CaseStep = (typeof CANARY_FAILURES_STEPS)[number]

type Ctx = StackRun & {
	cleanup: CleanupStack
	l1: PublicClient
	factory: Hex
	/** The scratch file with its L1 or node behind a proxy: the bot's, the canary's without Outbox roots, the canary's refusing node. */
	files: { bot: Variant; outbox: Variant; node: Variant }
	bot: { bot: OwnedChild; ready: Event; log: string }
	/** The block the bot's proxy serves as `finalized`; undefined passes the tag through. */
	pin: { at?: bigint }
	/** The run root of the canary whose screened exit the node proxy refuses. */
	refuse: { root?: string }
	/** The stand-in every canary of the part signs with, and what another stand-in needs to start. */
	signer: StandIn
	standIns: StandInRun
}

const listedOf = (events: Event[]) =>
	String(events.find((e) => e.event === "unsettled")?.burns ?? "")
		.split(" ")
		.filter(Boolean)

type Variant = { file: string; modeArgs: readonly string[] }

/**
 * A copy of the scratch file whose `network` points a CLI at a proxy, and a copy of the stack manifest
 * naming the same endpoints, since `--rehearse` refuses a file whose URLs are not its manifest's.
 */
function variant(s: Scratch, manifestPath: string, name: string, network: Partial<TestnetDeployment["network"]>): Variant {
	const file = join(dirname(s.file), `testnet-own-${name}.json`)
	const d = loadScratch(s)
	const n = { ...d.network, ...network }
	writeScratch({ ...s, file }, { ...d, network: n })
	const m = parseStackManifest(JSON.parse(readFileSync(manifestPath, "utf8")))
	const manifest = join(dirname(s.file), `stack-${name}.json`)
	const proxied = parseStackManifest(JSON.parse(serializeStackManifest({ ...m, l1Rpc: n.l1Rpc, aztecNode: n.aztecNode })))
	writeFileSync(manifest, serializeStackManifest(proxied))
	return { file, modeArgs: ["--rehearse", manifest] }
}

/** The step of the last send the canary report under `root` records; the canary flushes it before the broadcast. */
function lastSendStep(root: string): unknown {
	const runs = join(root, "own-rehearse")
	try {
		const run = readdirSync(runs).filter((n) => n.startsWith("canary-"))[0] ?? ""
		const report = JSON.parse(readFileSync(join(runs, run, "report.json"), "utf8")) as { sends?: { step?: string }[] }
		return report.sends?.at(-1)?.step
	} catch {
		return undefined
	}
}

/** `deploy` on the stack, the three proxies and their files, the bot behind its proxy, `open`, and the first stand-in. */
async function setUp(r: StackRun, manifestPath: string, cleanup: CleanupStack): Promise<Ctx> {
	const { s, runId } = r
	await stackFile(s, manifestPath, runId)
	const named = (await must(s, "addresses", [s.file])).find((e) => e.event === "addresses") as Record<string, string>
	// The owner sets a testnet registry's ASP key and window; a rehearsal on the stack takes the stack's own.
	writeScratch(s, { ...loadScratch(s), expected: { ...expectedOf(named, AMOUNTS), ...LOCAL_ASP } })
	const factory = await deployBridge(s)
	const { network } = loadScratch(s)
	const pin: Ctx["pin"] = {}
	const refuse: Ctx["refuse"] = {}
	const proxy = async (service: string, upstream: string, rule: Parameters<typeof startRpcProxy>[0]["rule"]) => {
		const p = await startRpcProxy({ runId, service, upstream, rule })
		cleanup.push(() => p.close())
		return p.url
	}
	const files = {
		bot: variant(s, manifestPath, "bot", {
			l1Rpc: await proxy(
				"rehearse-bot-l1",
				network.l1Rpc,
				finalizedAt(() => pin.at),
			),
		}),
		outbox: variant(s, manifestPath, "outbox", {
			l1Rpc: await proxy("rehearse-canary-l1", network.l1Rpc, outboxWithoutRoots(network.outbox)),
		}),
		node: variant(s, manifestPath, "node", {
			aztecNode: await proxy(
				"rehearse-canary-node",
				network.aztecNode,
				refuseSendWhile(() => refuse.root !== undefined && lastSendStep(refuse.root) === "screenedExit"),
			),
		}),
	}
	const bot = await startBot({ ...s, ...files.bot }, r.dir, 1, cleanup)
	await must(s, "open", [s.file, "--factory", factory])
	const l1 = createPublicClient({ transport: http(network.l1Rpc), ccipRead: false }) as PublicClient
	const standIns: StandInRun = { manifestPath, runId, l2Secret: r.keys.L2_DEPLOYER_SECRET as Hex, cleanup }
	const signer = await standIn(s, 1, standIns)
	return { ...r, cleanup, l1, factory, files, bot, pin, refuse, signer, standIns }
}

const canaryArgs = (c: Ctx) => [
	...signerFlag(c.signer),
	"--min-sequence",
	String(c.bot.ready.sequence),
	"--post",
	String(c.bot.ready.txHash),
]

/** Runs the canary as its own process group until it exits; `during` acts on it meanwhile. Nothing of its group may outlive it. */
async function canaryRun(
	c: Ctx,
	name: string,
	o: { variant: Variant; env?: NodeJS.ProcessEnv; during?: (log: string, child: OwnedChild) => Promise<void> },
): Promise<CanaryRun> {
	const log = join(c.dir, `${name}.log`)
	const child = startCli("canary", [o.variant.file, ...canaryArgs(c), ...o.variant.modeArgs], o.env ?? c.s.env, log)
	c.cleanup.push(async () => void (await killGroup(child)))
	await o.during?.(log, child)
	let timer: ReturnType<typeof setTimeout> | undefined
	const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), CANARY_MS)))
	const ended = await Promise.race([child.exited, late])
	clearTimeout(timer)
	if (ended === "late") throw new Error(`${name} did not end within ${CANARY_MS} ms`)
	const out = readFileSync(log, "utf8")
	c.s.outputs.push(out)
	const pid = child.child.pid as number
	if (!(await groupGone(pid, 5_000)))
		throw new Error(
			`${name} left ${groupMembers(pid)
				.map((m) => m.args)
				.join("; ")} running`,
		)
	const events = eventsOf(out)
	const path = events.find((e) => e.event === "canary-report")?.path
	if (typeof path !== "string") throw new Error(`${name} wrote no report (${child.exitReason()}):\n${out.slice(-3000)}`)
	const text = readFileSync(path, "utf8")
	c.s.outputs.push(text)
	return { code: child.child.exitCode, events, report: JSON.parse(text) as Record<string, unknown> }
}

/** Approves a fresh label through the stack's mock ASP, which publishes the grown root; returns that root and its L1 block. */
async function approve(c: Ctx): Promise<{ root: bigint; block: bigint }> {
	const url = loadScratch(c.s).pool?.aspApiUrl as string
	const label = toHex(randomBytes(31))
	const res = await fetch(`${url}/admin/approve-label`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ label }),
	})
	const body = (await res.json()) as { root?: Hex; txId?: Hex; published?: boolean }
	if (!res.ok || !body.published || !body.txId || !body.root)
		throw new Error(`the mock ASP did not publish an approval: ${JSON.stringify(body)}`)
	const { blockNumber } = await c.l1.waitForTransactionReceipt({ hash: body.txId })
	return { root: BigInt(body.root), block: blockNumber }
}

/** The bot's L1 proxy holds `finalized` below an approval; the bot must still post the approval's root. */
async function approvalBeforeFinality(c: Ctx): Promise<void> {
	const pinned = (await c.l1.getBlock({ blockTag: "finalized" })).number
	c.pin.at = pinned
	const approval = await approve(c)
	const test = (e: Event) => e.event === "posted" && BigInt(String(e.poolRoot)) === approval.root
	const posted = await untilEvent(c.bot.log, { what: "the approval's post", test }, c.bot.bot, APPROVAL_POST_MS)
	c.pin.at = undefined
	expectAll(
		"approval before finality",
		{
			"the approval is above the held finalized block": approval.block > pinned,
			"the post reads a block that holds the approval": BigInt(String(posted.l1Block)) >= approval.block,
		},
		{ pinned, approval, posted },
	)
	c.s.log(`[${c.s.tag}] sequence ${posted.sequence} posted the approval from L1 block ${posted.l1Block}; finalized held at ${pinned}`)
}

/**
 * The node refuses the canary's screened exit, its first burn, after the claim landed: the canary must end red with
 * nothing settled, listing that exit unsettled, since it records each burn before the broadcast.
 */
async function refusedScreenedExit(c: Ctx): Promise<void> {
	c.refuse.root = join(c.dir, "runs-refused")
	const env = { ...c.s.env, PP_TESTNET_RUN_ROOT: c.refuse.root }
	const run = await canaryRun(c, "canary-refused", { variant: c.files.node, env }).finally(() => {
		c.refuse.root = undefined
	})
	const sends = (run.report.sends ?? []) as { step?: string; txHash?: string; outcome?: string }[]
	const [claim, exit] = sends.slice(-2)
	const burns = burnsOf(run.report)
	expectAll(
		"a refused screened exit",
		{
			"exit 1": run.code === 1,
			"error class UNRESOLVED_SEND": run.report.errorClass === "UNRESOLVED_SEND",
			"the claim landed": claim?.step === "claim" && claim.outcome === "checkpointed",
			"the screened exit is the last send, refused": exit?.step === "screenedExit" && exit.outcome === "unresolved-send",
			"the refused exit is the one burn": burns.length === 1 && sameHashes(burns, [exit?.txHash]),
			"its burn listed unsettled":
				sameHashes(listedOf(run.events), burns) && sameHashes((run.report.unsettled ?? []) as string[], burns),
			"nothing settled": run.report.settles === undefined,
		},
		run.report,
	)
	c.s.log(`[${c.s.tag}] the canary exited 1 (UNRESOLVED_SEND) at its screened exit, listing it unsettled`)
}

/** `canary --settle` of `burns` with `signer`, held to {@link settleChecks}: each S1 the first stand-in's. */
async function settledBy(c: Ctx, what: string, signer: StandIn, burns: readonly string[], total: bigint | undefined) {
	const settle = await canaryToEnd(c.s, [c.s.file, ...signerFlag(signer), "--settle", ...burns])
	const expected = { burns, total, s1Signer: c.signer.address, cosigner: signer.address }
	expectAll(what, settleChecks(settle, expected), settle.report)
}

/**
 * No Outbox root within a short budget: exit 3 listing every burn; then `canary --settle` of each on the real Outbox,
 * co-signed by a second stand-in with another key over burns whose S1s the first signed.
 */
async function exit3ThenSettle(c: Ctx): Promise<void> {
	const env = { ...c.s.env, PP_TESTNET_EPOCH_PROOF_BUDGET_MS: String(EXIT_3_BUDGET_MS) }
	const run = await canaryRun(c, "canary-exit-3", { variant: c.files.outbox, env })
	const burns = burnsOf(run.report)
	const listed = listedOf(run.events)
	expectAll(
		"an epoch proof past its budget",
		{
			"exit 3": run.code === 3,
			"exit class EPOCH_PROOF_TIMEOUT": run.report.exitClass === "EPOCH_PROOF_TIMEOUT",
			"a burn": burns.length > 0,
			"every burn listed unsettled": sameHashes(listed, burns) && sameHashes((run.report.unsettled ?? []) as string[], burns),
			"nothing settled": run.report.settles === undefined,
		},
		run.report,
	)
	const second = await standIn(c.s, 2, c.standIns)
	if (isAddressEqual(second.address, c.signer.address)) throw new Error(`the second stand-in holds the first's key ${second.address}`)
	await settledBy(c, "canary --settle co-signed by the second stand-in", second, listed, burnsTotal(run.report))
	c.s.log(`[${c.s.tag}] the canary exited 3 listing ${listed.length} burns; --settle co-signed each by ${second.address}`)
}

/** Runs a canary until the send `step` lands, then interrupts it; returns the run and that send's hash. */
async function interruptedAt(c: Ctx, name: string, step: string): Promise<{ run: CanaryRun; landed: string }> {
	const landed = {
		what: `a landed ${step}`,
		test: (e: Event) => e.event === "l2-sent" && e.step === step && e.outcome === "checkpointed",
	}
	let hash = ""
	const run = await canaryRun(c, name, {
		variant: c.files.outbox,
		during: async (log, child) => {
			hash = String((await untilEvent(log, landed, child, CANARY_MS)).txHash)
			// The canary alone, not its group: the group's leader only waits on it, and its prover child
			// must end with it, which the check that nothing of the group outlives it then shows.
			const leader = child.child.pid as number
			const canary = groupMembers(leader).find((m) => m.pid !== leader && m.args.includes("cli/canary.ts"))
			if (!canary) throw new Error("the canary's process was gone before the interrupt")
			process.kill(canary.pid, "SIGINT")
		},
	})
	return { run, landed: hash }
}

/** SIGINT once the screened exit has landed: the report lists its burn unsettled, then `canary --settle` of the listed burns. */
async function interruptedExitThenSettle(c: Ctx): Promise<void> {
	const { run, landed } = await interruptedAt(c, "canary-interrupted-exit", "screenedExit")
	const burns = burnsOf(run.report)
	const listed = listedOf(run.events)
	expectAll(
		"a canary interrupted at its screened exit",
		{
			"exit 1": run.code === 1,
			"error class INTERRUPTED": run.report.errorClass === "INTERRUPTED",
			"the screened exit is a burn": burns.some((b) => b.toLowerCase() === landed.toLowerCase()),
			"every burn listed unsettled": sameHashes(listed, burns) && sameHashes((run.report.unsettled ?? []) as string[], burns),
			"nothing settled": run.report.settles === undefined,
		},
		run.report,
	)
	await settledBy(c, "canary --settle of the screened exit", c.signer, listed, burnsTotal(run.report))
	c.s.log(`[${c.s.tag}] the canary interrupted at its screened exit listed ${listed.length} burns; --settle settled each`)
}

/** SIGINT once the ragequit has landed: the report lists both burns unsettled; `pause` then pauses the entries. */
async function interruptedThenPause(c: Ctx): Promise<void> {
	const { run, landed } = await interruptedAt(c, "canary-interrupted", "ragequit")
	const burns = burnsOf(run.report)
	expectAll(
		"a canary interrupted at its ragequit",
		{
			"exit 1": run.code === 1,
			"error class INTERRUPTED": run.report.errorClass === "INTERRUPTED",
			"the screened exit and the ragequit are the burns":
				burns.length === 2 && burns.some((b) => b.toLowerCase() === landed.toLowerCase()),
			"every burn listed unsettled":
				sameHashes(listedOf(run.events), burns) && sameHashes((run.report.unsettled ?? []) as string[], burns),
		},
		run.report,
	)
	const paused = (await must(c.s, "pause", [c.s.file, "--factory", c.factory])).find((e) => e.event === "paused")
	const readBack = await c.l1.readContract({ address: c.factory, abi: PORTAL_FACTORY_ABI, functionName: "entriesPaused" })
	expectAll("pause after the interrupt", { paused: paused !== undefined, "entries read back paused": readBack === true }, paused)
	c.s.log(`[${c.s.tag}] the interrupted canary exited 1 (INTERRUPTED) listing ${burns.length} burns; entries read back paused`)
}

/**
 * The part's cases in its order, or only those `selected` (a part of `CANARY_FAILURES_SHARDS`); each run sets up,
 * stops its bot and checks for keys on its own, under the run tag `tag`.
 */
export async function canaryFailuresRehearsal(
	manifestPath: string,
	log: (line: string) => void,
	tag = "canary-failures",
	selected: readonly CaseStep[] = CANARY_FAILURES_STEPS,
): Promise<CanaryFailuresResult> {
	const cleanup = new CleanupStack()
	const r = stackRun(tag, manifestPath, log)
	const { step, ran } = stepsOf(canaryFailuresSteps(selected))
	const timed = async (name: CaseStep, f: () => Promise<void>) =>
		selected.includes(name)
			? step(name, async () => {
					const t0 = performance.now()
					await f()
					const ms = Math.round(performance.now() - t0)
					log(`[${r.s.tag}] ${name} passed in ${ms} ms`)
					return ms
				})
			: undefined
	try {
		const c = await step("deploy, open, bot, stand-in enclave", () => setUp(r, manifestPath, cleanup))
		const cases = {
			approvalBeforeFinality: await timed("approval before finality", () => approvalBeforeFinality(c)),
			refusedScreenedExit: await timed("refused screened exit", () => refusedScreenedExit(c)),
			exit3ThenSettle: await timed("exit 3, then --settle co-signed by a second stand-in", () => exit3ThenSettle(c)),
			interruptedExitThenSettle: await timed("interrupted at the screened exit, then --settle", () => interruptedExitThenSettle(c)),
			interruptedThenPause: await timed("interrupted at the ragequit, then pause", () => interruptedThenPause(c)),
		}
		await step("bot stops", () => stopBot(r.s, c.bot))
		await step("no key left", async () => assertNoKeyIn(r.s.outputs, Object.values(r.keys)))
		rmSync(r.dir, { recursive: true, force: true })
		return { ...cases, steps: ran() }
	} catch (e) {
		log(`[${r.s.tag}] failed; its logs and scratch files stay in ${r.dir}`)
		throw e
	} finally {
		await cleanup.run()
	}
}
