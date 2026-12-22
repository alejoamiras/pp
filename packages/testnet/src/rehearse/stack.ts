/**
 * Rehearsal part 2, on a running local stack (`PP_STACK_MANIFEST`): `addresses`, `deploy`,
 * `verify-deployment` (and `--opened` refused while paused), `bot` stopped and restarted,
 * `verify-deployment --bot`, `open`, `verify-deployment` refused and `--opened --bot` passing on the
 * opened entries. Then a second generation on the same target, as a redeploy runs it: its own file,
 * `deploy` and `verify-deployment` while the first bot runs, its bot beside that one, `open`, a stand-in
 * enclave registered on the registry its portal takes ({@link standIn}), the canary signing with it through
 * each co-signed settle ({@link settleChecks}), and `pause` of the first generation alone. Each `deploy`
 * binds the stack's own enclave registry. All through the real CLIs with
 * `--rehearse` and anvil's well-known keys, never the key file; then each generation's gas against the
 * budgets. The bots and the canary reach the stack's ASP through a recording front, and the run lists
 * every request each made.
 */
import { mkdirSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { getFeeJuiceBalance } from "@aztec-labs/aztec.js/utils"
import { isBotUserAgent } from "@pp/asp-bot/standalone"
import { parseStackManifest } from "@pp/bridge-core"
import { LOCAL_ASP, LOCAL_ASP_KEY } from "@pp/bridge-core/sandbox"
import { claimPort, releaseNamed } from "@pp/run-isolation/ports"
import { CleanupStack, killGroup, type OwnedChild } from "@pp/run-isolation/process"
import { createPublicClient, type Hex, http, parseAbi, toHex } from "viem"
import { mnemonicToAccount } from "viem/accounts"
import type { FundedRole } from "../funding"
import { ASP_SIGNER_KEY, generateKey, KEY_NAMES } from "../keyfile"
import { LOCAL } from "../network"
import { parseDeployment, type TestnetDeployment } from "../schema"
import { aspLines, type Mark } from "./asp-log"
import { birthsRehearsal } from "./births"
import { addGas, budgetCheck, gasBySender } from "./gas"
import { withL2Blocks } from "./l2-blocks"
import { type Recorded, type Recorder, startRecorder } from "./recorder"
import { type Event, startCli, untilEvent } from "./runner"
import { assertNoKeyIn, expectedOf, loadScratch, must, promote, refuses, type Scratch, writeScratch } from "./scratch"
import { burnsOf, canaryToEnd, expectAll, fullRunChecks, settleChecks } from "./settles"
import { signerFlag, type StandIn, standIn } from "./stand-in"
import { STACK_STEPS, stepsOf } from "./steps"

const OWN = fileURLToPath(new URL("../../deployments/testnet-own.json", import.meta.url))
const ANVIL_MNEMONIC = "test test test test test test test test test test test junk"
/**
 * Anvil indices: 0 publishes for the node and 12 to 15 are the stack's actors, so this part signs with 2 to 4.
 * 13, the stack's seeded user with two approved 100-unit notes, is the canary owner; 14 deployed the
 * stack's pool and holds its postman role, so `expected` names it for both and nothing here signs with it.
 * The demo accounts are named here, never signed with: 5 and 6, which neither the stack nor the suites
 * that share its anvil (9 to 12) use. 7, no role's key, sends the stand-in enclaves' registrations.
 */
type L1KeyName = Extract<(typeof KEY_NAMES)[number], { kind: "l1" }>["name"]
const L1_INDEX: Record<L1KeyName, number> = {
	L1_DEPLOYER_KEY: 2,
	GUARDIAN_KEY: 3,
	CANARY_SENDER_KEY: 4,
	DEMO_OWNER_KEY: 5,
	DEMO_SENDER_KEY: 6,
	ASP_POSTMAN_KEY: 14,
	POOL_DEPLOYER_KEY: 14,
	CANARY_OWNER_KEY: 13,
}
const PERMISSIONED_ABI = parseAbi(["function ACCESS_ROUTER() view returns (address)"])
export const AMOUNTS = { debit: 100n, note: 100n, bridge: 10n, shield: 2n }
const BOT_READY_MS = 15 * 60_000

/** The enclave the canary signed with, what its settles paid the owner, and each settle's replay revert. */
/** The canary's signer and settles, and its report's timings: each step's and wait's, and each send's proving, inclusion and checkpoint. */
export type CanarySummary = {
	signer: string
	settled: number
	balanceDelta: string
	replays: string[]
	steps: Record<string, number>
	waits: Record<string, number>
	sends: Record<string, unknown>[]
}

type RoleGas = Partial<Record<FundedRole, bigint>>

export type StackResult = {
	/** Each generation's spend: the second's from its deploy to the first's pause, the first's every other block. */
	gas: { g1: RoleGas; g2: RoleGas }
	firstPost: bigint
	restartPost: bigint
	secondGenerationPost: bigint
	canary: CanarySummary
	/** How many requests the canary itself sent through the ASP front. */
	canaryAsp: number
	/** Two shields and a request payment on a stub token, as the watch's readers count them. */
	births: string
	steps: string[]
}

const anvilKey = (index: number): Hex => {
	const key = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }).getHdKey().privateKey
	if (!key) throw new Error(`no key at anvil index ${index}`)
	return toHex(key)
}

/**
 * Every key a CLI reads in this part, passed as `PP_REHEARSE_<name>` only: anvil's for L1, fresh for L2, and the
 * stacks' public ASP key as the list key the bots sign records with, since `deploy` pins it on the stack's registries.
 */
function rehearsalKeys(): Record<string, Hex> {
	return {
		...Object.fromEntries(
			KEY_NAMES.map(({ name, kind }) => [name, kind === "l1" ? anvilKey(L1_INDEX[name as L1KeyName]) : generateKey("l2")]),
		),
		[ASP_SIGNER_KEY.name]: LOCAL_ASP_KEY,
	}
}

/** The scratch file's network from the stack's manifest and its node, and the stack's pool as `pool`. */
export async function stackFile(s: Scratch, manifestPath: string, runId: string): Promise<void> {
	const m = parseStackManifest(JSON.parse(readFileSync(manifestPath, "utf8")))
	// Chain 31337's manifest holds only loopback URLs, so nothing below reaches another host.
	if (m.chainId !== LOCAL) throw new Error(`${manifestPath} is a chain ${m.chainId} manifest; a stack rehearsal runs on ${LOCAL}`)
	const info = await createAztecNodeClient(m.aztecNode).getNodeInfo()
	const a = info.l1ContractAddresses
	// Claimed then released at once: the bot claims the row itself, under its own run id.
	const botPort = await claimPort(runId, "rehearse-bot")
	await releaseNamed([{ port: botPort, service: "rehearse-bot", owner: runId }])
	const own = parseDeployment(JSON.parse(readFileSync(OWN, "utf8")))
	const l1 = createPublicClient({ transport: http(m.l1Rpc), ccipRead: false })
	const accessRouter = await l1.readContract({ address: m.pool.entrypoint, abi: PERMISSIONED_ABI, functionName: "ACCESS_ROUTER" })
	writeScratch(s, {
		target: "own",
		bundle: own.bundle,
		network: {
			l1ChainId: LOCAL,
			rollup: a.rollupAddress.toString() as Hex,
			l1Registry: a.registryAddress.toString() as Hex,
			inbox: a.inboxAddress.toString() as Hex,
			outbox: a.outboxAddress.toString() as Hex,
			rollupVersion: info.rollupVersion,
			fpc: own.network.fpc,
			l1Rpc: m.l1Rpc,
			aztecNode: m.aztecNode,
			botPort,
			aspPort: Number(new URL(m.pool.aspApiUrl).port),
		},
		pool: { ...m.pool, accessRouter },
	} as unknown as TestnetDeployment)
}

/**
 * Puts a recording front before the scratch file's ASP, the stack's mock ASP, and points the file at it,
 * so the bot and the canary send it what a live run would send an operator's ASP.
 */
async function recordAsp(s: Scratch, runId: string, cleanup: CleanupStack): Promise<Recorder> {
	const d = loadScratch(s)
	const pool = d.pool as NonNullable<TestnetDeployment["pool"]>
	const port = await claimPort(runId, "rehearse-asp-front")
	const front = startRecorder({ port, upstream: pool.aspApiUrl })
	cleanup.push(async () => {
		await front.stop()
		await releaseNamed([{ port, service: "rehearse-asp-front", owner: runId }])
	})
	writeScratch(s, { ...d, network: { ...d.network, aspPort: port }, pool: { ...pool, aspApiUrl: front.url } })
	return front
}

type AspRecord = { front: Recorder; marks: Mark[]; named: Record<string, string>; logged?: true }

/** Logs each request through the front once, and returns the lines of those that carry a named account. */
function logAsp(s: Scratch, asp: AspRecord): string[] {
	if (asp.logged) return []
	asp.logged = true
	const lines = aspLines(s.tag, asp.front.requests, asp.marks, asp.named)
	for (const { line } of lines) s.log(line)
	return lines.filter((l) => l.carried.length > 0).map((l) => l.line)
}

/** The canary's own requests through the front: those in its step that the bot did not send. */
function canaryRequests(requests: readonly Recorded[], marks: readonly Mark[]): Recorded[] {
	const at = marks.findIndex(([step]) => step === "canary")
	const [from, to] = [marks[at]?.[1] ?? 0, marks[at + 1]?.[1] ?? requests.length]
	return requests.slice(from, to).filter((r) => !isBotUserAgent(r.headers["user-agent"]))
}

/** A stop mid-post lets the post drain for up to 10 s before the bot stops its wallet and server. */
const BOT_STOP_GRACE_MS = 30_000

/** The bot up until its first checkpointed post. */
export async function startBot(
	s: Scratch,
	dir: string,
	n: number,
	cleanup: CleanupStack,
): Promise<{ bot: OwnedChild; ready: Event; log: string }> {
	const log = join(dir, `bot-${n}.log`)
	const bot = startCli("bot", [s.file, ...s.modeArgs], s.env, log, { graceMs: BOT_STOP_GRACE_MS })
	cleanup.push(async () => void (await killGroup(bot, BOT_STOP_GRACE_MS)))
	const ready = await untilEvent(log, "bot-ready", bot, BOT_READY_MS)
	s.log(`[${s.tag}] bot ${n} posted sequence ${ready.sequence} (${ready.txHash})`)
	return { bot, ready, log }
}

export async function stopBot(s: Scratch, b: { bot: OwnedChild; log: string }): Promise<void> {
	const stopped = await killGroup(b.bot, BOT_STOP_GRACE_MS)
	const out = readFileSync(b.log, "utf8")
	s.outputs.push(out)
	if (!stopped || b.bot.exitReason() !== "exit code 0" || !out.includes('"bot-stopped"'))
		throw new Error(`the bot did not stop clean (${b.bot.exitReason()})`)
}

/**
 * The scratch file's second generation on its target: `generation: 2`, no bridge, its own bot port, and
 * the same network, pool and accounts. Its runs keep their own directory, so the first generation's
 * deploy journal does not refuse its deploy. Its runs' output joins the first's for the key check.
 */
async function secondGeneration(s: Scratch, dir: string, runId: string): Promise<Scratch> {
	const { bridge: _first, ...file } = loadScratch(s)
	// Claimed then released at once, as `stackFile` does: the bot claims the row under its own run id.
	const botPort = await claimPort(runId, "rehearse-bot-g2")
	await releaseNamed([{ port: botPort, service: "rehearse-bot-g2", owner: runId }])
	const next: Scratch = { ...s, file: join(dir, "testnet-own-g2.json"), tag: `${s.tag}-g2` }
	writeScratch(next, { ...file, generation: 2, network: { ...file.network, botPort } })
	return next
}

/** `verify-deployment --opened --bot` must report open entries and a bot record. */
async function openedWithBot(s: Scratch): Promise<void> {
	const opened = await must(s, "verify-deployment", [s.file, "--opened", "--bot"])
	const bridge = opened.find((e) => e.event === "bridge")
	if (bridge?.paused !== false || !opened.some((e) => e.event === "bot-record"))
		throw new Error(`verify-deployment --opened --bot reported ${JSON.stringify(opened)}, not open entries and a bot record`)
}

/**
 * `verify-deployment --opened --bot` after the canary: open entries, and a list watch that reads both birth histories
 * whole through the live log readers, one shield or request payment per birth. The canary makes no birth, so a reader
 * that finds nothing passes here.
 */
async function openedWithLists(s: Scratch): Promise<void> {
	const opened = await must(s, "verify-deployment", [s.file, "--opened", "--bot"])
	const bridge = opened.find((e) => e.event === "bridge")
	const lists = opened.find((e) => e.event === "bot-lists")
	const [births, shields, payments] = [lists?.birthSize, lists?.shields, lists?.payments].map((v) =>
		/^\d+$/.test(String(v)) ? BigInt(String(v)) : -1n,
	) as [bigint, bigint, bigint]
	const counted = births >= 0n && shields >= 0n && payments >= 0n && shields + payments >= births
	if (bridge?.paused !== false || !counted)
		throw new Error(
			`verify-deployment --opened --bot reported ${JSON.stringify(opened)}, not open entries with each birth's shield or payment counted`,
		)
}

/** `deploy`, then `verify-deployment` on the promoted bridge; returns its factory. */
export async function deployBridge(s: Scratch): Promise<`0x${string}`> {
	promote(s, await must(s, "deploy", [s.file]), "deployed")
	await must(s, "verify-deployment", [s.file])
	await refuses(s, "verify-deployment", [s.file, "--opened"], /failed: entries: paused/)
	return loadScratch(s).bridge?.factory as `0x${string}`
}

const SPONSOR_MINTS = 2
/**
 * What a CLI's L2 wallet logs for each transaction it simulates, the step before any proof or send. The
 * node's block count cannot stand in: the stack's own bot posts on a timer, and empty blocks follow.
 */
const L2_WALLET_RAN = /pxe:service Simulating transaction/

/** How long a landed claim may take to show finalized on the local network, read by reruns that send nothing. */
const FINALIZED_WITHIN_MS = 15 * 60_000

/** Reads the L1 deployer's nonce counting pending transactions, so a send still unmined when a run exits shows. */
function l1DeployerNonce(s: Scratch): () => Promise<number> {
	const d = loadScratch(s)
	const l1 = createPublicClient({ transport: http(d.network.l1Rpc), ccipRead: false })
	const address = d.expected?.l1Deployer as `0x${string}`
	return () => l1.getTransactionCount({ address, blockTag: "pending" })
}

/** Reruns `args`, a top-up whose claim landed, until its `already-claimed` line says finalized, as `--new` needs. */
async function untilFinalized(s: Scratch, l2Secret: Hex, args: string[]): Promise<void> {
	const until = Date.now() + FINALIZED_WITHIN_MS
	const nonce = l1DeployerNonce(s)
	const sent = await nonce()
	await withL2Blocks(s, l2Secret, async () => {
		for (;;) {
			const out = await must(s, "fund-sponsor", args)
			const said = out.map((e) => String(e.event))
			if (!said.includes("already-claimed") || said.some((e) => SENT.includes(e)) || L2_WALLET_RAN.test(String(s.outputs.at(-1))))
				throw new Error(`a rerun on a landed claim did more than say so: ${said.join(", ")}`)
			if ((await nonce()) !== sent) throw new Error("a rerun on a landed claim sent from the L1 deployer")
			if (out.some((e) => e.event === "already-claimed" && e.state === "finalized")) return
			if (Date.now() > until) throw new Error(`the claim did not show finalized within ${FINALIZED_WITHIN_MS / 60_000} min`)
			await new Promise((r) => setTimeout(r, 10_000))
		}
	})
}

/** The report lines of a run that sent something. */
const SENT = ["minted", "approved", "deposited", "claimed"]

const eventField = (events: Event[], name: string, key: string) => BigInt(String(events.find((e) => e.event === name)?.[key]))

/** @throws Error unless the run's deposit moved exactly the amount it quoted into the portal */
function portalGained(events: Event[]): bigint {
	const amount = eventField(events, "sponsor-quote", "amount")
	const gained = eventField(events, "balances-after", "portalFee") - eventField(events, "balances-before", "portalFee")
	if (gained !== amount) throw new Error(`the portal gained ${gained}, not the ${amount} deposited`)
	return amount
}

/** The fee the node charged the claim a run's `claimed` line names. */
async function claimFee(node: ReturnType<typeof createAztecNodeClient>, events: Event[]): Promise<bigint> {
	const hash = events.find((e) => e.event === "claimed")?.claimTx
	if (typeof hash !== "string") throw new Error("fund-sponsor exited 0 without a claimed line naming its claim")
	const fee = (await node.getTxReceipt(TxHash.fromString(hash))).transactionFee
	if (fee === undefined || fee <= 0n) throw new Error(`the node reports no fee for the claim ${hash}, so who paid cannot be read`)
	return fee
}

/**
 * Sender-pays from an L2 deployer holding no Fee Juice, as the README's two steps run it: `--pay sender` to
 * the deployer pays for its own claim and leaves it exactly the amount less that claim's fee; once a rerun
 * shows that claim finalized, `--pay sender --new` to a fresh address is paid from that balance, crediting
 * exactly the amount and costing the deployer exactly the second claim's fee. The second recipient is fresh
 * rather than the SponsoredFPC because the block heartbeat is the SponsoredFPC's to pay, so its balance
 * cannot be read exactly. @returns the second top-up's arguments, without `--new`
 */
async function senderPays(s: Scratch, l2Secret: Hex): Promise<string[]> {
	const d = loadScratch(s)
	const deployer = AztecAddress.fromStringUnsafe(d.expected?.l2Deployer as string)
	const node = createAztecNodeClient(d.network.aztecNode)
	const balance = (a: AztecAddress) => getFeeJuiceBalance(a, node)
	if ((await balance(deployer)) !== 0n) throw new Error("the L2 deployer holds Fee Juice before sender-pays; the step needs a payer at 0")
	const to = await AztecAddress.random()
	const other = [s.file, "--to", to.toString(), "--pay", "sender", "--mints", "1"]
	const nonce = l1DeployerNonce(s)
	const sent = await nonce()
	await refuses(s, "fund-sponsor", other, /refused: funds: the L2 deployer holds 0 Fee Juice, under one claim's fee limit/)
	if ((await nonce()) !== sent) throw new Error("the refused balance-paid run sent from the L1 deployer")
	const self = [s.file, "--to", deployer.toString(), "--pay", "sender", "--mints", "1"]
	const first = await withL2Blocks(s, l2Secret, () => must(s, "fund-sponsor", self))
	const kept = portalGained(first) - (await claimFee(node, first))
	if ((await balance(deployer)) !== kept) throw new Error(`the self-paid claim did not leave the deployer exactly ${kept}`)
	await untilFinalized(s, l2Secret, self)
	const second = await withL2Blocks(s, l2Secret, () => must(s, "fund-sponsor", [...other, "--new"]))
	const amount = portalGained(second)
	if ((await balance(to)) !== amount) throw new Error(`the balance-paid claim did not credit exactly ${amount}`)
	if (kept - (await balance(deployer)) !== (await claimFee(node, second)))
		throw new Error("the balance-paid claim cost the deployer other than its fee")
	return other
}

/**
 * `fund-sponsor` to the L2 deployer, whose claim the SponsoredFPC pays for, then again: the first moves
 * exactly its amount into the portal and credits exactly that much Fee Juice to the recipient, read from
 * the node; the second finds the claim landed and sends nothing from either deployer. The first run's own
 * wallet lines show the rerun's absence of them means something. It starts with `--new` once the journal's
 * last top-up, `previous`, shows finalized.
 */
async function fundSponsor(s: Scratch, l2Secret: Hex, previous: string[]): Promise<void> {
	const d = loadScratch(s)
	const to = AztecAddress.fromStringUnsafe(d.expected?.l2Deployer as string)
	const node = createAztecNodeClient(d.network.aztecNode)
	const args = [s.file, "--to", to.toString(), "--mints", String(SPONSOR_MINTS)]
	await untilFinalized(s, l2Secret, previous)
	const before = await getFeeJuiceBalance(to, node)
	const first = await withL2Blocks(s, l2Secret, () => must(s, "fund-sponsor", [...args, "--new"]))
	if (!L2_WALLET_RAN.test(String(s.outputs.at(-1))))
		throw new Error("the first run's claim left no L2 wallet line, so the rerun's check could not see one")
	const field = (name: string, key: string) => eventField(first, name, key)
	const amount = field("sponsor-quote", "amount")
	if (!first.some((e) => e.event === "claimed")) throw new Error("fund-sponsor exited 0 without a claimed line")
	if (field("balances-after", "portalFee") - field("balances-before", "portalFee") !== amount)
		throw new Error(`the portal did not gain exactly the ${amount} deposited`)
	const credited = (await getFeeJuiceBalance(to, node)) - before
	if (credited !== amount) throw new Error(`the recipient gained ${credited} Fee Juice, not the ${amount} deposited`)
	const nonce = l1DeployerNonce(s)
	const sent = await nonce()
	const again = (await must(s, "fund-sponsor", args)).map((e) => String(e.event))
	if (L2_WALLET_RAN.test(String(s.outputs.at(-1)))) throw new Error("the rerun after a landed claim ran its L2 wallet")
	if (!again.includes("already-claimed") || again.some((e) => SENT.includes(e)))
		throw new Error(`the rerun after a landed claim did more than say so: ${again.join(", ")}`)
	if ((await nonce()) !== sent) throw new Error("the rerun after a landed claim sent from the L1 deployer")
}

/**
 * The canary must run every step to its settle with `signer` and end as {@link settleChecks} holds it: each burn's S1
 * and co-signature the stand-in's. Its report stays in its run dir for a failure. A passing part's run dir is deleted
 * with the rest, so its summary is logged here and returned.
 */
async function canary(s: Scratch, post: Event, signer: StandIn): Promise<CanarySummary> {
	// `--until` two hours out: the wiring of a host's deadline runs, and no wait or burn here comes near it.
	const until = String(Math.floor(Date.now() / 1000) + 2 * 60 * 60)
	const args = [s.file, ...signerFlag(signer), "--until", until, "--min-sequence", String(post.sequence), "--post", String(post.txHash)]
	const run = await canaryToEnd(s, args)
	const bridged = AMOUNTS.bridge
	const expected = { burns: burnsOf(run.report), total: bridged, s1Signer: signer.address, cosigner: signer.address }
	expectAll("the canary", { ...settleChecks(run, expected), ...fullRunChecks(run, bridged) }, run.report)
	const settles = run.report.settles as { replay?: unknown }[]
	const summary = {
		signer: signer.address,
		settled: settles.length,
		balanceDelta: String(run.report.balanceDelta),
		replays: settles.map((t) => String(t.replay)),
		steps: (run.report.steps ?? {}) as Record<string, number>,
		waits: (run.report.waits ?? {}) as Record<string, number>,
		sends: (run.report.sends ?? []) as Record<string, unknown>[],
	}
	s.log(`[stack] canary settled ${summary.settled} burns co-signed by ${signer.address}; the owner gained ${summary.balanceDelta}`)
	return summary
}

export type StackRun = { runId: string; dir: string; keys: Record<string, Hex>; s: Scratch }

/** A part's run directory under `~/.cache/pp`, its keys passed as `PP_REHEARSE_<name>`, and its scratch file's path. */
export function stackRun(tag: string, manifestPath: string, log: (line: string) => void): StackRun {
	const runId = `pp-testnet-rehearse-${tag}-${process.pid}`
	const dir = join(homedir(), ".cache", "pp", "testnet", "rehearse", runId)
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	const keys = rehearsalKeys()
	const env = {
		PATH: process.env.PATH,
		HOME: homedir(),
		PP_TESTNET_RUN_ROOT: join(dir, "runs"),
		...Object.fromEntries(Object.entries(keys).map(([name, v]) => [`PP_REHEARSE_${name}`, v])),
	}
	const s: Scratch = { file: join(dir, "testnet-own.json"), env, modeArgs: ["--rehearse", manifestPath], tag, log, outputs: [] }
	return { runId, dir, keys, s }
}

/** Each generation's L1 spend within its roles' budgets. */
async function generationGas(
	s: Scratch,
	named: Record<string, string>,
	b: Record<"from" | "g2From" | "pauseFrom" | "sponsorFrom", bigint>,
) {
	const addresses = Object.fromEntries(Object.entries(named).filter(([k]) => k !== "event"))
	const url = loadScratch(s).network.l1Rpc
	// Each generation is funded for its own deploy, opening, canary and pause. g1's pause lands after
	// g2's canary, so the blocks from it on are g1's again.
	const g1 = addGas(await gasBySender(url, b.from, b.g2From), await gasBySender(url, b.pauseFrom, b.sponsorFrom))
	return { g1: budgetCheck(g1, addresses), g2: budgetCheck(await gasBySender(url, b.g2From, b.pauseFrom), addresses) }
}

/** No request to the ASP carried a named account, and the canary sent some itself; returns those. */
function aspRequests(s: Scratch, record: AspRecord): Recorded[] {
	const carrying = logAsp(s, record)
	if (carrying.length > 0) throw new Error(`a request to the ASP carried a named account:\n${carrying.join("\n")}`)
	const own = canaryRequests(record.front.requests, record.marks)
	if (own.length === 0) throw new Error("the canary sent no request through the ASP front")
	return own
}

export async function stackRehearsal(manifestPath: string, log: (line: string) => void): Promise<StackResult> {
	const cleanup = new CleanupStack()
	const { runId, dir, keys, s } = stackRun("stack", manifestPath, log)
	let asp: AspRecord | undefined
	const mark = (step: string) => asp?.marks.push([step, asp.front.requests.length])
	const { step, ran } = stepsOf(STACK_STEPS)
	const standIns = { manifestPath, runId, l2Secret: keys.L2_DEPLOYER_SECRET as Hex, cleanup }
	try {
		const front = await step("stack file and ASP front", async () => {
			await stackFile(s, manifestPath, runId)
			return recordAsp(s, runId, cleanup)
		})
		const l1 = createPublicClient({ transport: http(loadScratch(s).network.l1Rpc), ccipRead: false })
		const from = await l1.getBlockNumber()
		const named = await step("addresses", async () => {
			const e = (await must(s, "addresses", [s.file])).find((e) => e.event === "addresses")
			return e as Record<string, string>
		})
		const record: AspRecord = { front, marks: [], named }
		asp = record
		// The owner sets a testnet registry's ASP key and window; a rehearsal on the stack takes the stack's own.
		writeScratch(s, { ...loadScratch(s), expected: { ...expectedOf(named, AMOUNTS), ...LOCAL_ASP } })
		mark("deploy")
		const factory = await step("deploy, verify-deployment", () => deployBridge(s))
		mark("bot 1")
		const first = await step("bot 1 posts and stops", async () => {
			const bot = await startBot(s, dir, 1, cleanup)
			await stopBot(s, bot)
			return bot
		})
		mark("bot 2, verify-deployment --bot, open")
		const second = await step("bot 2 posts", () => startBot(s, dir, 2, cleanup))
		// The record against the registry; the canary itself checks its label at `--min-sequence`.
		await step("verify-deployment --bot", () => must(s, "verify-deployment", [s.file, "--bot"]))
		await step("open", () => must(s, "open", [s.file, "--factory", factory]))
		await step("verify-deployment refused on open entries", () => refuses(s, "verify-deployment", [s.file], /failed: entries: open/))
		await step("verify-deployment --opened --bot", () => openedWithBot(s))
		mark("generation 2")
		const g2From = await l1.getBlockNumber()
		const g2 = await step("generation 2: file, deploy, verify-deployment", async () => {
			const next = await secondGeneration(s, dir, runId)
			return { s: next, factory: await deployBridge(next) }
		})
		const g2Bot = await step("generation 2: bot posts beside bot 2", () => startBot(g2.s, dir, 3, cleanup))
		await step("generation 2: verify-deployment --bot, open, --opened --bot", async () => {
			await must(g2.s, "verify-deployment", [g2.s.file, "--bot"])
			await must(g2.s, "open", [g2.s.file, "--factory", g2.factory])
			await openedWithBot(g2.s)
		})
		const signer = await step("stand-in enclave registered, its key in the L2 tree", () => standIn(g2.s, 1, standIns))
		mark("canary")
		const canaryRun = await step("canary on generation 2, each burn settled co-signed", () => canary(g2.s, g2Bot.ready, signer))
		mark("pause, bots stop")
		const pauseFrom = await l1.getBlockNumber()
		await step("pause generation 1; generation 2 stays open, its lists watched", async () => {
			await must(s, "pause", [s.file, "--factory", factory])
			await refuses(s, "verify-deployment", [s.file, "--opened"], /failed: entries: paused/)
			await openedWithLists(g2.s)
		})
		await step("both bots stop", async () => {
			await stopBot(s, second)
			await stopBot(g2.s, g2Bot)
		})
		// The top-up is the L1 deployer's own spend, outside every role's budget.
		const sponsorFrom = await l1.getBlockNumber()
		const paid = await step("fund-sponsor --pay sender from a deployer at 0: to itself, then to another address", () =>
			senderPays(s, keys.L2_DEPLOYER_SECRET as Hex),
		)
		await step("fund-sponsor to the L2 deployer, credited exactly, then a rerun that sends nothing", () =>
			fundSponsor(s, keys.L2_DEPLOYER_SECRET as Hex, paid),
		)
		await step("no key left", async () => assertNoKeyIn(s.outputs, Object.values(keys)))
		const own = await step("ASP requests", async () => aspRequests(s, record))
		const gas = await step("gas within budgets, per generation", () =>
			generationGas(s, named, { from, g2From, pauseFrom, sponsorFrom }),
		)
		const births = await step("births on a stub token, read back by the watch", () => birthsRehearsal(loadScratch(s).network.aztecNode))
		rmSync(dir, { recursive: true, force: true })
		return {
			gas,
			firstPost: BigInt(String(first.ready.sequence)),
			restartPost: BigInt(String(second.ready.sequence)),
			secondGenerationPost: BigInt(String(g2Bot.ready.sequence)),
			canary: canaryRun,
			canaryAsp: own.length,
			births,
			steps: ran(),
		}
	} catch (e) {
		if (asp) logAsp(s, asp)
		log(`[stack] failed; its logs and scratch files stay in ${dir}`)
		throw e
	} finally {
		await cleanup.run()
	}
}
