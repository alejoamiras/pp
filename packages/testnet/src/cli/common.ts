/**
 * What every testnet CLI shares: argv (the deployment file, then public arguments only), the mode, the
 * guard order, the clients, the run directory a keyed run writes its candidate to, and the exit path.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { type ParseArgsConfig, parseArgs } from "node:util"
import { createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { PUBLIC_CHAIN_TIMING } from "@pp/bridge-core"
import { NodeMovedError } from "@pp/bridge-core/generation-bindings"
import { FeeCapError } from "@pp/pp-env/l1-fees"
import { createPublicClient, type PublicClient } from "viem"
import { assertForkNode, assertL1Chain, assertNode, assertNoSeed, assertTransport, GuardError, type Mode } from "../guards"
import { firstLine, refusalLine } from "../errors"
import { redact } from "../redact"
import { generationName, MADE_BY_AN_EARLIER_TREE, parseDeployment, requireSections, type Section, type TestnetDeployment } from "../schema"
import { l1Chain, l1Read, type Pricing, sendRpcOf } from "./wallet"

type Options = NonNullable<ParseArgsConfig["options"]>

export type CliArgs<O extends Options> = {
	file: string
	mode: Mode
	values: ReturnType<typeof parseArgs<{ options: O; allowPositionals: true }>>["values"]
	rest: string[]
}

const MODE_OPTIONS = {
	rehearse: { type: "string" },
	"rehearse-fork": { type: "string" },
	"rehearse-fork-send": { type: "string" },
} as const satisfies Options

/**
 * The deployment file first, then `options`; `--rehearse <manifest>` and `--rehearse-fork <url>` exclude each
 * other, and `--rehearse-fork-send <url>`, the endpoint in front of the fork that a fork run sends to, needs
 * `--rehearse-fork`.
 * @throws GuardError `argv`
 */
export function cliArgs<O extends Options>(argv: string[], options: O): CliArgs<O> {
	let parsed: ReturnType<typeof parseArgs>
	try {
		parsed = parseArgs({ args: argv, options: { ...options, ...MODE_OPTIONS }, allowPositionals: true, strict: true })
	} catch (e) {
		throw new GuardError("argv", e instanceof Error ? e.message : String(e))
	}
	const [file, ...rest] = parsed.positionals
	if (!file) throw new GuardError("argv", "the deployment file comes first")
	const v = parsed.values as { rehearse?: string; "rehearse-fork"?: string; "rehearse-fork-send"?: string }
	const [rehearse, fork, send] = [v.rehearse, v["rehearse-fork"], v["rehearse-fork-send"]]
	if (rehearse !== undefined && fork !== undefined) throw new GuardError("argv", "--rehearse and --rehearse-fork exclude each other")
	if (send !== undefined && fork === undefined) throw new GuardError("argv", "--rehearse-fork-send needs --rehearse-fork")
	const mode: Mode =
		rehearse !== undefined
			? { kind: "rehearse", manifest: rehearse }
			: fork !== undefined
				? { kind: "rehearse-fork", url: fork, ...(send !== undefined && { sendUrl: send }) }
				: { kind: "live" }
	return { file, mode, values: parsed.values as CliArgs<O>["values"], rest }
}

/**
 * @throws GuardError `file` for a file an earlier tree made ({@link MADE_BY_AN_EARLIER_TREE}), else Error naming the file
 * and every offending field
 */
export function loadDeployment(path: string): TestnetDeployment {
	try {
		return parseDeployment(JSON.parse(readFileSync(path, "utf8")))
	} catch (e) {
		if (e instanceof Error && e.message === MADE_BY_AN_EARLIER_TREE) throw new GuardError("file", e.message)
		throw e
	}
}

/**
 * Clients over the file's endpoints; L1 reads outlast a lagging backend at the public chain's polling
 * interval, and its fee estimates are {@link l1Chain}'s under `pricing`. CCIP-read is off: a contract the
 * operator controls could otherwise answer a read with an `OffchainLookup` revert and have this process
 * fetch a URL of its choosing.
 */
export function clientsOf(d: TestnetDeployment, pricing?: Pricing) {
	const l1 = createPublicClient({
		chain: l1Chain(d, pricing),
		transport: l1Read(d.network.l1Rpc),
		pollingInterval: PUBLIC_CHAIN_TIMING.pollingIntervalMs,
		ccipRead: false,
	}) as PublicClient
	return { l1, node: () => createAztecNodeClient(d.network.aztecNode) }
}

/**
 * The file's send endpoint serves the mode's chain, as its read endpoint must, and on a fork is the pinned
 * anvil too.
 * @throws GuardError `chain` or `fork`
 */
export async function assertSendChain(d: TestnetDeployment, mode: Mode): Promise<void> {
	const send = sendRpcOf(d)
	if (send === d.network.l1Rpc) return
	const client = createPublicClient({ transport: l1Read(send), ccipRead: false })
	await assertL1Chain(client, mode)
	await assertForkNode(client, mode)
}

export type Guarded<K extends Section> = {
	d: TestnetDeployment & Required<Pick<TestnetDeployment, K>>
	l1: PublicClient
	node: ReturnType<typeof createAztecNodeClient> | undefined
}

/**
 * The guard order of every keyed CLI but `pause` and `addresses`: the file and `sections` parse, the
 * transport is the mode's, the L1 and its send endpoint serve the mode's chain (mainnet refused by name),
 * on a fork the L1 is the pinned anvil, and, for a CLI that uses L2, the node follows the file's rollup. Keys are read only
 * after this returns.
 * @throws GuardError, or Error from the file's parse
 */
export async function guarded<K extends Section>(file: string, mode: Mode, sections: readonly K[], usesL2: boolean): Promise<Guarded<K>> {
	return guardedOnChain(guardedFile(file, mode, sections, usesL2), mode, usesL2)
}

/**
 * {@link guarded}'s checks that read no chain, for a CLI with file checks of its own to run before the chain's: the
 * file and `sections` parse, and the transport is the mode's.
 * @throws GuardError `transport`, or Error from the file's parse
 */
export function guardedFile<K extends Section>(file: string, mode: Mode, sections: readonly K[], usesL2: boolean): Guarded<K>["d"] {
	const d = requireSections(loadDeployment(file), sections)
	assertTransport(d, mode, usesL2)
	return d
}

/** {@link guarded}'s chain checks on a file {@link guardedFile} returned. */
export async function guardedOnChain<K extends Section>(d: Guarded<K>["d"], mode: Mode, usesL2: boolean): Promise<Guarded<K>> {
	const { l1, node } = clientsOf(d)
	await assertL1Chain(l1, mode)
	await assertForkNode(l1, mode)
	await assertSendChain(d, mode)
	if (!usesL2) return { d, l1, node: undefined }
	const n = node()
	await assertNode(n as never, d)
	return { d, l1, node: n }
}

/** Where a keyed run named `run` appends one JSON line per send attempt and answer: hashes, nonces, never a key or raw bytes. */
export const sendLogPath = (d: TestnetDeployment, run: string, mode: Mode): string => join(runDir(d, run, mode), "send-path.jsonl")

/**
 * `~/.cache/pp/testnet/<generation name>/<run>/`, readable by this user only: a keyed run writes its
 * candidate and forge's logs here, never to the checkout. Each generation has its own, so a finished
 * deploy's journal never refuses the next generation's.
 */
export function runDir(d: TestnetDeployment, run: string, mode: Mode): string {
	const name = generationName(d)
	const target = mode.kind === "live" ? name : `${name}-${mode.kind}`
	const dir = join(runRoot(mode), target, run)
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	chmodSync(dir, 0o700)
	return dir
}

/**
 * Where a run keeps its files. A rehearsal keeps them under its own root, `PP_TESTNET_RUN_ROOT`, so a
 * finished rehearsal's journal never reads as a deploy to resume, two rehearsals never share one, and its
 * cleanup removes what a killed run left; a live run ignores it. A relative root is taken from the working
 * directory, as `deploy-pool` hands forge's copy under it to pp-env, which takes absolute paths only.
 */
export function runRoot(mode: Mode): string {
	const rehearsalRoot = mode.kind === "live" ? undefined : process.env.PP_TESTNET_RUN_ROOT
	return rehearsalRoot ? resolve(rehearsalRoot) : join(homedir(), ".cache", "pp", "testnet")
}

const bigints = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v)

/** Writes a candidate section for the agent to validate and promote; `fields` is the allowlist of what it may hold. */
export function writeCandidate(dir: string, section: Section, value: Record<string, unknown>, fields: readonly string[]): string {
	const extra = Object.keys(value).filter((k) => !fields.includes(k))
	if (extra.length) throw new Error(`candidate ${section} carries fields outside its allowlist: ${extra.join(", ")}`)
	const path = join(dir, `candidate-${section}.json`)
	writeFileSync(path, `${JSON.stringify({ [section]: value }, bigints, "\t")}\n`, { mode: 0o600 })
	return path
}

/** One JSON line on stdout, built from `fields` alone: no signature, salt, secret or key ever reaches a report. */
export function report(event: string, fields: Record<string, string | number | bigint | boolean>): void {
	process.stdout.write(`${redact(JSON.stringify({ event, ...fields }, bigints))}\n`)
}

/** One progress line on stderr, scrubbed of every key value this process loaded. */
export function logLine(line: string): void {
	process.stderr.write(`${redact(line)}\n`)
}

/** Runs `sends`, which may send: a failure is followed by where every hash it sent is, then rethrown as it was. */
export async function withSendLog<T>(sendLog: string, sends: () => Promise<T>): Promise<T> {
	try {
		return await sends()
	} catch (e) {
		logLine(`if this run sent any transaction before it failed, the send log ${sendLog} holds its hash`)
		throw e
	}
}

/** The most lines of a failure's own detail {@link logDetail} logs. */
const DETAIL_LINES = 40

/**
 * Logs the lines after the first of `e`'s message, each as {@link firstLine} prints it: a tool's output tail or
 * a second failure, which `main`'s one `failed:` line leaves out.
 */
export function logDetail(e: unknown): void {
	let text: unknown
	try {
		text = e instanceof Error ? e.message : undefined
	} catch {
		return
	}
	if (typeof text !== "string") return
	for (const line of text.split(/\r\n|\r|\n/, DETAIL_LINES + 1).slice(1)) logLine(`  ${firstLine(line)}`)
}

/**
 * The first refusal in `e`'s cause chain, which viem wraps around a transport's: a guard's own; pp-env's fee cap, whose
 * send was not signed; or bridge-core's moved node, from whose answer nothing was sent.
 */
export function refusalIn(e: unknown): GuardError | undefined {
	for (let c = e, depth = 0; c instanceof Error && depth < 16; c = c.cause, depth++) {
		if (c instanceof GuardError) return c
		if (c instanceof FeeCapError) return new GuardError("fees", `${c.message}; that send was not signed, and the command stopped there`)
		if (c instanceof NodeMovedError) return new GuardError("node", `${c.message}; nothing derived from that answer was sent`)
	}
	return undefined
}

/** Runs a CLI body: a guard refusal exits 2 with its reason, any other failure 1, and `body`'s code otherwise. */
export async function main(body: () => Promise<number | undefined>): Promise<never> {
	try {
		assertNoSeed(process.env)
		process.exit((await body()) ?? 0)
	} catch (e) {
		const refusal = refusalIn(e)
		logLine(refusal ? refusalLine(refusal) : `failed: ${firstLine(e)}`)
		process.exit(refusal ? 2 : 1)
	}
}
