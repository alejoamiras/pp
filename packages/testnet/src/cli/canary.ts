// canary <deployment file> --signer 127.0.0.1:<port> [--until <unix s>] --min-sequence <s> --post <txHash> [--rehearse <manifest>]
// canary <deployment file> --signer 127.0.0.1:<port> [--until <unix s>] --settle <l2TxHash>... [--rehearse <manifest>]
// Only on a generation whose portal takes exits co-signed by an enclave registry; any other is refused. `--signer` is
// the enclave's loopback forward. The first form runs the canary with the owner's and the sender's keys: bridge,
// deploy, a claim, a screened private exit of one unit and a ragequit of the rest, each carrying the enclave's S1, and
// the co-signed settle of both burns, whose S1s must be signed by `--signer`'s key. The second settles the listed burns'
// tickets to the canary owner with the sender's key alone; its signer may be another registered boot than the one that
// signed the burns. `--until` caps
// every wait at the time left, extends the epoch-proof wait to it less the settles' reserve, refuses a start with too
// little left and sends no bridge or screened exit too late for both burns. Exits 0 on a pass, 1 on a failure, 2 on a
// refusal, 3 when no epoch proof covered a burn within 75 min (or by `--until`), 4 when `--settle` found every listed
// burn with a ticket paid before it ran. Exit 0 means each payout was in a canonical block when read, not a final one.
// Every non-zero exit lists the burns this command did not settle and check, one the portal paid whose after-settle
// checks then failed included. Once the file loads, each writes `report.json` to its run directory on every outcome, an
// interrupt included.
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { BridgeClientError } from "@pp/bridge-core"
import { type Hex, isAddressEqual, type PublicClient } from "viem"
import { l1AddressOf } from "../accounts"
import { canaryArgs, CANARY_OPTIONS, type CanaryArgs } from "../canary/args"
import { assertBridgeAmount } from "../canary/amounts"
import { bridgeClientOf, type CanaryContext, type ExitContext, type Full, unsettledOf } from "../canary/context"
import { type CosignSeen, checkingSender } from "../canary/cosign-checks"
import { type Burn, epochProofBudgetMs } from "../canary/exits"
import { refuseShortBridge, refuseShortStart } from "../canary/deadline"
import { type Cosigning, cosigning, screenable } from "../canary/preflight"
import { attachKeyless, runCanary } from "../canary/run"
import { settleListed } from "../canary/settle"
import { liveSpendIo } from "../checked-transfer"
import { errorName, firstLine, refusalLine } from "../errors"
import { GuardError, type Mode, readKeys } from "../guards"
import { RUN_KEYS } from "../keys"
import { committedPcr0 } from "../tee-pins"
import { checkOperator } from "../operator"
import { loopback } from "../network"
import { CanaryError, CanaryReport, outcomeOf } from "../report"
import { journalTo } from "@pp/pp-env/send-log"
import { cliArgs, report as emit, guarded, loadDeployment, logLine, main, runDir, sendLogPath } from "./common"
import { l1Wallet } from "./wallet"

type State = { burns: Burn[]; settled: Set<string> }

const SECTIONS = ["expected", "pool", "bridge"] as const

function exitContext(
	g: { d: Full; l1: PublicClient; node: AztecNode },
	mode: Mode,
	co: Cosigning,
	sender: ExitContext["sender"],
	r: CanaryReport,
	s: State,
	until: number | undefined,
): ExitContext {
	const seen = new Map<string, CosignSeen>()
	const refused = new Map<string, unknown>()
	return {
		...g,
		client: bridgeClientOf(co.manifest, co.signer.transport),
		sender: checkingSender(sender, g.l1, co.target, seen, refused),
		signer: co.signer,
		target: co.target,
		seen,
		refused,
		payee: g.d.expected.canaryOwner,
		report: r,
		...s,
		epochProofBudgetMs: epochProofBudgetMs(mode, process.env),
		until,
		log: logLine,
	}
}

/**
 * The file's checks on chain, then, before any key is read, the enclave behind `--signer`. A run checks its two accounts
 * differ, the operator's pool and the bridge amount first, before it asks the enclave anything; once each key is held to
 * its file address, distinct file addresses keep the two keys apart.
 */
async function checkedFile(file: string, mode: Mode, measured: Hex | undefined, a: CanaryArgs, r: CanaryReport) {
	const g = await guarded(file, mode, SECTIONS, true)
	if (!g.node) throw new GuardError("node", "the canary needs the Aztec node")
	const checked = { ...g, node: g.node }
	if (a.kind === "run") {
		if (isAddressEqual(g.d.expected.canarySender, g.d.expected.canaryOwner))
			throw new GuardError("account", "the canary sender is the owner")
		await checkOperator(g.l1, g.d)
		assertBridgeAmount(g.d.expected.amounts)
	}
	const co = await r.step("preflight", () => cosigning(checked, mode, measured, a.signerPort, r, logLine, a.untilMs))
	return { g: checked, co }
}

async function canary(
	file: string,
	mode: Mode,
	measured: Hex | undefined,
	a: Extract<CanaryArgs, { kind: "run" }>,
	r: CanaryReport,
	s: State,
): Promise<void> {
	const { g, co } = await checkedFile(file, mode, measured, a, r)
	const { d } = g
	const botUrl = loopback(d.network.botPort)
	const { link, aspTrust } = await r.step("botRecord", () => screenable(g, co, botUrl, logLine, a.untilMs))
	refuseShortBridge(a.untilMs)
	const spendIo = liveSpendIo({
		node: g.node,
		l1: g.l1,
		aztecNode: d.network.aztecNode,
		registry: d.bridge.registry.toLowerCase() as Hex,
		aspRegistry: d.pool.aspRegistry,
		botUrl,
	})
	const { post, circuits, keys } = await r.step("attach", () =>
		attachKeyless({ ...g, spendIo, until: a.untilMs, postHash: a.post }, () =>
			readKeys(RUN_KEYS.canary, mode, { env: process.env }, l1AddressOf),
		),
	)
	const ownerKey = keys.CANARY_OWNER_KEY as Hex
	const owner = l1AddressOf(ownerKey)
	if (!isAddressEqual(owner, d.expected.canaryOwner))
		throw new GuardError("account", `the owner key is for ${owner}, the file expects ${d.expected.canaryOwner}`)
	const sender = l1Wallet(
		d,
		keys.CANARY_SENDER_KEY as Hex,
		"canary sender",
		d.expected.canarySender,
		journalTo(sendLogPath(d, "canary", mode)),
	)
	const base = exitContext(g, mode, co, sender, r, s, a.untilMs)
	const c: CanaryContext = { ...base, ownerKey, minSequence: a.minSequence, post, circuits, spendIo, link, aspTrust, botUrl }
	await runCanary(c)
}

async function settle(
	file: string,
	mode: Mode,
	measured: Hex | undefined,
	a: Extract<CanaryArgs, { kind: "settle" }>,
	r: CanaryReport,
	s: State,
): Promise<void> {
	// No operator re-read: a settle only finishes burns already sent, which a refusal would strand.
	const { g, co } = await checkedFile(file, mode, measured, a, r)
	const key = readKeys(RUN_KEYS["canary-settle"], mode, { env: process.env }, l1AddressOf).CANARY_SENDER_KEY as Hex
	const sender = l1Wallet(g.d, key, "canary sender", g.d.expected.canarySender, journalTo(sendLogPath(g.d, "canary", mode)))
	await settleListed(exitContext(g, mode, co, sender, r, s, a.untilMs))
}

/** A failure's printable cause: the client's code, the canary's and the guards' own words, else the error's first line. */
function describe(e: unknown): string {
	if (e instanceof BridgeClientError || e instanceof CanaryError || e instanceof GuardError) return e.message
	return e instanceof Error ? `${errorName(e)}: ${firstLine(e)}` : "failed"
}

/** Step 13: the report, on every outcome; exits 1 and 3 list every unsettled burn. */
function finish(r: CanaryReport, s: State, failure: unknown): number {
	const outcome = outcomeOf(failure)
	const unsettled = unsettledOf(s)
	if (outcome.exitCode !== 0 && unsettled.length) {
		r.set("unsettled", unsettled)
		emit("unsettled", { burns: unsettled.join(" ") })
	}
	const path = r.finish(outcome)
	if (failure !== undefined) logLine(failure instanceof GuardError ? refusalLine(failure) : `failed: ${describe(failure)}`)
	emit("canary-report", { path, exitClass: outcome.exitClass, exitCode: outcome.exitCode })
	return outcome.exitCode
}

await main(async () => {
	const { file, mode, values, rest } = cliArgs(process.argv.slice(2), CANARY_OPTIONS)
	const a = canaryArgs(mode, values, rest)
	const command = a.kind === "run" ? "canary" : "canary-settle"
	const { r, measured } = (() => {
		try {
			// The measured image is HEAD's, read before the run dir and any chain read.
			const measured = mode.kind === "rehearse" ? undefined : committedPcr0()
			refuseShortStart(a.untilMs, a.kind)
			const d = loadDeployment(file)
			const dir = runDir(d, `${command}-${new Date().toISOString().replace(/[:.]/g, "-")}`, mode)
			return { r: new CanaryReport(dir, { command, target: d.target, l1ChainId: d.network.l1ChainId }), measured }
		} catch (e) {
			// No report can hold them yet: name the burns still to settle before failing.
			if (a.kind === "settle") emit("unsettled", { burns: a.burns.join(" ") })
			throw e
		}
	})()
	const s: State = { burns: a.kind === "settle" ? a.burns.map((txHash) => ({ txHash })) : [], settled: new Set() }
	for (const signal of ["SIGINT", "SIGTERM"] as const)
		process.once(signal, () => process.exit(finish(r, s, new CanaryError("FAILED", "INTERRUPTED", `stopped by ${signal}`))))
	try {
		await (a.kind === "run" ? canary(file, mode, measured, a, r, s) : settle(file, mode, measured, a, r, s))
	} catch (e) {
		return finish(r, s, e)
	}
	return finish(r, s, undefined)
})
