/** The checks every testnet CLI runs before it reads a key, and the one place that reads keys. */
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { dirname } from "node:path"
import { PORTAL_FACTORY_ABI, PROCESSOR_PORTAL_ABI, parseStackManifest, registeredTee, type TeeRegistryReader } from "@pp/bridge-core"
import { teePinOf } from "@pp/bridge-core/tee-pin"
import { type SigningSchedule, scheduleSec, standaloneSchedule } from "@pp/asp-bot/schedule"
import { ASP_RECORD_MARGIN_SEC } from "@pp/bridge-core/asp-record"
import { ANVIL_CLIENT_VERSION } from "@pp/sepolia-fork/anvil"
import { type Address, type Hex, isAddressEqual, type PublicClient } from "viem"
import { mnemonicToAccount, privateKeyToAddress } from "viem/accounts"
import { BOT_SCHEDULE } from "./bot-schedule"
import { firstLine, GuardError, markKeysRead } from "./errors"
import { ASP_SIGNER_KEY, isKeyValue, type KeySpec, keyFilePath, listKeyPath, loadKeys } from "./keyfile"
import { isLoopbackUrl, isPinned, LOCAL, MAINNET, SEPOLIA } from "./network"
import { remember } from "./redact"
import { generationName, LOCAL_ASP_SIGNER, type TestnetDeployment } from "./schema"
import { pcr0Hash, TEST_ONLY_PCR0S } from "./tee-pins"
import { checkedRegistry, stackRegistryPin } from "./tee-targets"

export { GuardError } from "./errors"
export { TEST_ONLY_PCR0S } from "./tee-pins"
export type { KeySpec } from "./keyfile"

/**
 * Where a run signs: the public chains, the local stack, or a loopback fork of Sepolia this run started,
 * whose sends go to `sendUrl` when argv names one in front of the fork, else to `url`.
 */
export type Mode = { kind: "live" } | { kind: "rehearse"; manifest: string } | { kind: "rehearse-fork"; url: string; sendUrl?: string }

const isLoopback = isLoopbackUrl

/** The chain every guard of `mode` expects. */
export const chainOf = (mode: Mode): number => (mode.kind === "rehearse" ? LOCAL : SEPOLIA)

/**
 * The file's endpoints are the mode's. Live: pinned URLs on Sepolia, a send endpoint required. A
 * rehearsal's send endpoint, when it names one, is loopback, and a fork's is the send URL argv names, else
 * the fork's own, so the file alone cannot send elsewhere. Rehearse: chain 31337 on loopback,
 * at exactly the L1 and node URLs of the stack manifest named in argv. Rehearse-fork: Sepolia's id on
 * the loopback URL named in argv, for L1 commands only: a fork has no Aztec node of its own, so an L2
 * command would reach the real testnet. That the URL serves the pinned anvil is {@link assertForkNode}'s
 * check, which needs the network.
 * @throws GuardError `transport`
 */
export function assertTransport(d: TestnetDeployment, mode: Mode, usesL2: boolean): void {
	const n = d.network
	if (n.l1ChainId !== chainOf(mode))
		throw new GuardError("transport", `the file names chain ${n.l1ChainId}, this mode signs on ${chainOf(mode)}`)
	assertOperatorAsp(d, mode)
	if (mode.kind === "live") {
		assertPinned(n)
		return
	}
	if (n.l1SendRpc !== undefined && !isLoopback(n.l1SendRpc))
		throw new GuardError("transport", `a rehearsal's L1 send endpoint must be loopback, not ${n.l1SendRpc}`)
	if (mode.kind === "rehearse-fork") {
		assertForkEndpoints(n, mode, usesL2)
		return
	}
	if (!isLoopback(n.l1Rpc)) throw new GuardError("transport", `a rehearsal's L1 must be loopback, not ${n.l1Rpc}`)
	if (usesL2 && !isLoopback(n.aztecNode)) throw new GuardError("transport", `a rehearsal's node must be loopback, not ${n.aztecNode}`)
	assertStackEndpoints(n, mode.manifest)
}

/** A fork's L1 reads and sends go to exactly the loopback URLs argv names; it has no Aztec node. */
function assertForkEndpoints(n: TestnetDeployment["network"], mode: Mode & { kind: "rehearse-fork" }, usesL2: boolean): void {
	if (usesL2)
		throw new GuardError(
			"transport",
			"a fork rehearsal has no Aztec node of its own; L2 commands rehearse on the local stack with --rehearse",
		)
	if (n.l1Rpc !== mode.url || !isLoopback(mode.url))
		throw new GuardError("transport", `a fork rehearsal signs only on the loopback anvil it started, not ${n.l1Rpc}`)
	const send = mode.sendUrl ?? mode.url
	if ((n.l1SendRpc ?? n.l1Rpc) !== send || !isLoopback(send))
		throw new GuardError("transport", `a fork rehearsal sends only to ${send}, which argv names, not ${n.l1SendRpc ?? n.l1Rpc}`)
}

/** An operator's ASP is its pinned API in a live run, and a loopback stand-in in a rehearsal. */
function assertOperatorAsp(d: TestnetDeployment, mode: Mode): void {
	if (d.target === "own" || !d.pool) return
	const url = d.pool.aspApiUrl
	if (mode.kind === "live" && !isPinned("aspApi", url)) throw new GuardError("transport", `${url} is not the operator's pinned ASP API`)
	if (mode.kind !== "live" && !isLoopback(url))
		throw new GuardError("transport", `a rehearsal reaches the operator's ASP through a loopback stand-in, not ${url}`)
}

/** A live run's endpoints are each exactly a pinned URL, the send endpoint included. */
function assertPinned(n: TestnetDeployment["network"]): void {
	if (!isPinned("l1Rpc", n.l1Rpc)) throw new GuardError("transport", `${n.l1Rpc} is not a pinned L1 URL`)
	if (n.l1SendRpc === undefined || !isPinned("l1SendRpc", n.l1SendRpc))
		throw new GuardError("transport", `${n.l1SendRpc ?? "no l1SendRpc"} is not the pinned L1 send URL`)
	if (!isPinned("aztecNode", n.aztecNode)) throw new GuardError("transport", `${n.aztecNode} is not a pinned node URL`)
}

function assertStackEndpoints(n: TestnetDeployment["network"], manifest: string): void {
	let m: { l1Rpc: string; aztecNode: string }
	try {
		m = parseStackManifest(JSON.parse(readFileSync(manifest, "utf8")))
	} catch (e) {
		throw new GuardError("transport", `the stack manifest ${manifest} cannot be read: ${e instanceof Error ? e.message : String(e)}`)
	}
	if (n.l1Rpc !== m.l1Rpc) throw new GuardError("transport", `the file's L1 ${n.l1Rpc} is not the stack's ${m.l1Rpc}`)
	if (n.aztecNode !== m.aztecNode) throw new GuardError("transport", `the file's node ${n.aztecNode} is not the stack's ${m.aztecNode}`)
}

/**
 * On a fork, the endpoint answers `web3_clientVersion` with exactly the pinned anvil's version, so a
 * loopback proxy to a public chain is refused before a key is read; the send endpoint is asked too when it
 * is another URL. A no-op in any other mode.
 * @throws GuardError `fork`
 */
export async function assertForkNode(l1: { request(args: { method: "web3_clientVersion" }): Promise<unknown> }, mode: Mode): Promise<void> {
	if (mode.kind !== "rehearse-fork") return
	const version = await l1.request({ method: "web3_clientVersion" })
	if (version !== ANVIL_CLIENT_VERSION)
		throw new GuardError(
			"fork",
			`the L1 answers ${firstLine(JSON.stringify(version)).slice(0, 80)}, not the pinned ${ANVIL_CLIENT_VERSION}`,
		)
}

/**
 * The endpoint's chain id is the mode's; mainnet is refused by name first.
 * @throws GuardError `chain`
 */
export async function assertL1Chain(l1: { getChainId(): Promise<number> }, mode: Mode): Promise<void> {
	const id = await l1.getChainId()
	if (id === MAINNET) throw new GuardError("chain", "the endpoint is Ethereum mainnet; testnet runs never sign there")
	if (id !== chainOf(mode)) throw new GuardError("chain", `the endpoint serves chain ${id}, not ${chainOf(mode)}`)
}

type NodeInfoLike = {
	l1ChainId: number
	rollupVersion: number
	l1ContractAddresses: Record<"rollupAddress" | "registryAddress" | "inboxAddress" | "outboxAddress", { toString(): string }>
}

/**
 * The Aztec node follows the file's rollup: its L1 chain, version and the four L1 contracts.
 * @throws GuardError `node`
 */
export async function assertNode(node: { getNodeInfo(): Promise<NodeInfoLike> }, d: TestnetDeployment): Promise<void> {
	const info = await node.getNodeInfo()
	const n = d.network
	const same = (name: string, got: string, want: Address) => {
		if (!isAddressEqual(got as Address, want)) throw new GuardError("node", `${name} is ${got}, the file names ${want}`)
	}
	if (info.l1ChainId !== n.l1ChainId) throw new GuardError("node", `the node follows chain ${info.l1ChainId}, not ${n.l1ChainId}`)
	if (info.rollupVersion !== n.rollupVersion) throw new GuardError("node", `rollup version ${info.rollupVersion}, not ${n.rollupVersion}`)
	const a = info.l1ContractAddresses
	same("rollup", a.rollupAddress.toString(), n.rollup)
	same("registry", a.registryAddress.toString(), n.l1Registry)
	same("inbox", a.inboxAddress.toString(), n.inbox)
	same("outbox", a.outboxAddress.toString(), n.outbox)
}

type DeployInputs = { aspSigner?: Address | undefined; aspWindowSec?: number | undefined; lifetimeCap?: bigint | undefined }

/**
 * The shortest ASP window the wallet and the bot accept, and what sets it: the wallet refuses every record under a
 * window no longer than its margin (`ASP_RECORD_MARGIN_SEC`), and the bot `bot-run` starts refuses to sign under one
 * no longer than its schedule (asp-bot's default cadence and checkpoint lag with `BOT_SCHEDULE`'s inclusion margin, as
 * the bot's own start check reads it). The page's read interval is not in it: just above it, the page can hold a record
 * too old between reads (the README's `deploy` row).
 */
export function aspWindowFloor(bot: SigningSchedule = standaloneSchedule(BOT_SCHEDULE)): {
	minSec: bigint
	setBy: string
} {
	const botSec = scheduleSec(bot)
	if (botSec < ASP_RECORD_MARGIN_SEC)
		return { minSec: ASP_RECORD_MARGIN_SEC + 1n, setBy: `the wallet's ${ASP_RECORD_MARGIN_SEC} s margin` }
	const parts = `cadence ${bot.cadenceSec} s + margin ${bot.inclusionMarginSec} s + checkpoint lag ${bot.checkpointLagSec} s`
	return { minSec: botSec + 1n, setBy: `the bot's signing schedule (${parts} = ${botSec} s)` }
}

/**
 * A file `deploy` may act on: no bridge yet; no `expected.lifetimeCap`, which only records what a generation built
 * before the cap's removal was deployed with, as this build's factory takes none; and the ASP key and window its
 * registry is deployed with, which no default stands in for, the key never the local stacks' public one off chain 31337,
 * the window at least {@link aspWindowFloor}'s, which the registry then holds for good.
 * The schema refuses that key at parse too; this holds for a caller that builds `d` itself.
 * @returns that key and window
 * @throws GuardError `bridge`, `expected`
 */
export function assertDeployable(d: { bridge?: unknown; network: { l1ChainId: number }; expected: DeployInputs }): {
	aspSigner: Address
	aspWindowSec: number
} {
	if (d.bridge) throw new GuardError("bridge", "the file already has a bridge; a new generation is a new file")
	const { aspSigner, aspWindowSec, lifetimeCap } = d.expected
	if (lifetimeCap !== undefined)
		throw new GuardError("expected", "expected.lifetimeCap names a cap this build's factory does not take; remove it")
	if (aspSigner === undefined || aspWindowSec === undefined)
		throw new GuardError(
			"expected",
			"expected.aspSigner and expected.aspWindowSec are not set: the registry's ASP key and window are set under the owner's ASP key decision",
		)
	const floor = aspWindowFloor()
	if (BigInt(aspWindowSec) < floor.minSec)
		throw new GuardError(
			"expected",
			`expected.aspWindowSec ${aspWindowSec} s is too short: the shortest window the wallet and the bot accept is ${floor.minSec} s, set by ${floor.setBy}`,
		)
	if (d.network.l1ChainId !== LOCAL && aspSigner.toLowerCase() === LOCAL_ASP_SIGNER)
		throw new GuardError(
			"expected",
			`expected.aspSigner is the local stacks' ASP key, whose private key is public; it signs on chain ${LOCAL} only`,
		)
	return { aspSigner, aspWindowSec }
}

/**
 * The registry a generation binds, whether `deploy` must find a key on it before any send, and the pin the bridge
 * section records for it: the hub is deployed with the pin's registry and recipient (`hubTeeOf`), and the web's
 * validity link reads the pin.
 */
export type TeeBinding = { registry: Address; keyRequired: boolean; pin: { teeRegistry: Address; pcr0Hash: Hex; teeL2Recipient: Hex } }

/**
 * The enclave registry a generation's portals take exit co-signatures from.
 * - A live run or a fork rehearsal binds the file's standalone registry (`tee`, from `deploy-tee-registry`), after its
 *   three contracts pass their pins: the file's Inbox, rollup version and `expected.teeL2Recipient`, and the hash of
 *   `measured`, the image's PCR0. It need hold no key yet: on Sepolia an enclave's key lives as long as its instance,
 *   so the run that co-signs an exit registers its own, and until then every exit of the generation, a ragequit
 *   included, waits.
 * - A `--rehearse` run binds the one the stack's own generation binds, read from that generation's implementation,
 *   under the pin the stack's manifest records for it, and refuses it when it holds no key. It refuses a file with a
 *   `tee` section.
 * Either way this CLI never deploys a registry or a key of its own.
 * @throws GuardError `enclave`; GuardError `pins` for a standalone registry off its pins
 */
export async function teeRegistryFor(
	mode: Mode,
	l1: TeeRegistryReader & Pick<PublicClient, "getCode">,
	d: Pick<TestnetDeployment, "network" | "expected" | "tee">,
	measured: Hex | undefined,
): Promise<TeeBinding> {
	if (mode.kind !== "rehearse") {
		if (!d.tee)
			throw new GuardError(
				"enclave",
				`on chain ${chainOf(mode)} a generation binds the standalone registry its file names; run deploy-tee-registry and promote its tee section first`,
			)
		const recipient = d.expected?.teeL2Recipient
		if (!recipient) throw new GuardError("enclave", "the file's tee section has no expected.teeL2Recipient to pin")
		if (measured === undefined)
			throw new GuardError("enclave", `no measured PCR0 for chain ${chainOf(mode)}: enclave/measurements.json must name the image`)
		assertRegistryPcr0(mode, measured, measured)
		const { registry, certManager, nitroValidator } = d.tee
		await checkedRegistry(l1, d.network, { registry, certManager, nitroValidator }, recipient as Hex, measured)
		return {
			registry,
			keyRequired: false,
			pin: { teeRegistry: registry, pcr0Hash: pcr0Hash(measured), teeL2Recipient: recipient as Hex },
		}
	}
	if (d.tee)
		throw new GuardError(
			"enclave",
			"a local-stack rehearsal binds its stack's own registry, and a file with a standalone tee section deploys only on Sepolia or a fork of it",
		)
	const stack = parseStackManifest(JSON.parse(readFileSync(mode.manifest, "utf8")))
	const bridge = stack.bridge
	if (!bridge) throw new GuardError("enclave", `the stack manifest ${mode.manifest} has no generation whose enclave registry to bind`)
	const implementation = await l1.readContract({ address: bridge.factory, abi: PORTAL_FACTORY_ABI, functionName: "IMPLEMENTATION" })
	const registry = await l1.readContract({ address: implementation, abi: PROCESSOR_PORTAL_ABI, functionName: "TEE_REGISTRY" })
	try {
		await registeredTee(l1, registry)
	} catch (e) {
		throw new GuardError("enclave", firstLine(e))
	}
	const pin = teePinOf(stack)?.pin
	if (!pin) throw new GuardError("enclave", `the stack manifest ${mode.manifest} records no pin for its enclave registry`)
	if (!isAddressEqual(pin.teeRegistry, registry))
		throw new GuardError("enclave", `the stack manifest pins ${pin.teeRegistry}, its generation's portals bind ${registry}`)
	await stackRegistryPin(l1, registry, pin.pcr0Hash, pin.teeL2Recipient)
	return { registry, keyRequired: true, pin }
}

const PCR0 = /^0x[0-9a-fA-F]{96}$/

/**
 * Refuses a PCR0 a TEE registry deployed by a run of `mode` may not pin. A rehearsal on the local stack takes any
 * well-formed one; a live run or a fork rehearsal takes exactly `measured`, the image's PCR0 as
 * `enclave/measurements.json` records it, and never a TEST-ONLY one.
 * @throws GuardError `enclave`
 */
export function assertRegistryPcr0(mode: Mode, pcr0: Hex, measured: Hex | undefined): void {
	if (!PCR0.test(pcr0)) throw new GuardError("enclave", `the registry's PCR0 ${pcr0} is not 48 bytes of hex`)
	if (mode.kind === "rehearse") return
	const chainId = chainOf(mode)
	const pinned = pcr0.toLowerCase()
	if (TEST_ONLY_PCR0S.includes(pinned as Hex))
		throw new GuardError("enclave", `PCR0 ${pcr0} is a TEST-ONLY image's; no registry on chain ${chainId} may pin it`)
	if (measured === undefined || !PCR0.test(measured))
		throw new GuardError("enclave", `no measured PCR0 for chain ${chainId}: enclave/measurements.json must name the image`)
	if (pinned !== measured.toLowerCase())
		throw new GuardError("enclave", `the registry's PCR0 ${pcr0} is not the measured image's ${measured}`)
}

/**
 * `SEED` turns Aztec's foundation randomness (secrets, salts, note randomness in its wallet) into a
 * seeded PRNG, so no testnet command runs with it set. Its value is never read into a message.
 * @throws GuardError `env`
 */
export function assertNoSeed(env: NodeJS.ProcessEnv): void {
	if (env.SEED !== undefined) throw new GuardError("env", "SEED is set, which makes Aztec's randomness predictable; unset it")
}

/** Anvil's well-known accounts, the only L1 keys a local rehearsal accepts. */
export const ANVIL_MNEMONIC = "test test test test test test test test test test test junk"
const ANVIL_ACCOUNTS = 32

let anvilAddresses: Set<string> | undefined
const isAnvilKey = (address: Address) => {
	anvilAddresses ??= new Set(
		Array.from({ length: ANVIL_ACCOUNTS }, (_, i) => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: i }).address.toLowerCase()),
	)
	return anvilAddresses.has(address.toLowerCase())
}

const real = (path: string) => {
	try {
		return realpathSync(path)
	} catch {
		return path
	}
}

/**
 * This account's home from the password database. Bun's `os.userInfo().homedir` follows `$HOME`, so it
 * cannot tell a scratch home from the real one.
 * @throws GuardError `keys` when the database has no entry for this uid
 */
export function accountHome(uid: number = process.getuid?.() ?? -1): string {
	const r = spawnSync("getent", ["passwd", String(uid)], { encoding: "utf8" })
	const home = r.status === 0 ? r.stdout.trim().split(":")[5] : undefined
	if (!home) throw new GuardError("keys", `the password database has no home for uid ${uid}`)
	return home
}

/**
 * A fork rehearsal's key file is in neither directory a live run may read: `$HOME`'s, which `keyFilePath`
 * defaults to, and the password database's home, which `$HOME` can differ from. It is not a link either;
 * the directories are compared before the file is looked at, so the real one is never looked at here.
 * @throws GuardError `keys`
 */
export function assertScratchKeyFile(file: string, home: string = accountHome()): void {
	const dir = real(dirname(file))
	if ([homedir(), home].some((h) => dir === real(dirname(keyFilePath(h)))))
		throw new GuardError(
			"keys",
			"a fork rehearsal reads a scratch key file; set PP_TESTNET_SCRATCH_HOME to a scratch directory, never $HOME or this account's home",
		)
	if (isLink(file)) throw new GuardError("keys", `${file} is a link; a fork rehearsal reads a scratch key file itself`)
}

const isLink = (path: string): boolean => {
	try {
		return lstatSync(path).isSymbolicLink()
	} catch {
		return false
	}
}

/** Where a CLI's keys come from: the key file (live, fork) and the environment (local stack). */
export type KeySources = { env: NodeJS.ProcessEnv; file?: string; accountHome?: string }

/**
 * Reads exactly `specs`. Live: the key file. Fork rehearsal: a scratch key file, never the account's.
 * Local stack: `PP_REHEARSE_<name>` from the environment, each L1 key one of anvil's; it never opens
 * the key file.
 * @throws GuardError `keys` naming the file or the first missing or malformed variable, never a value
 */
export function readKeys(
	specs: readonly KeySpec[],
	mode: Mode,
	sources: KeySources,
	addressOf: (key: Hex) => Address,
): Record<string, Hex> {
	const keys = mode.kind === "rehearse" ? envKeys(specs, sources.env, addressOf) : fileKeys(specs, mode, sources)
	remember(Object.values(keys))
	return keys
}

/**
 * A fork rehearsal's key file sits under `PP_TESTNET_SCRATCH_HOME`, never `$HOME`'s, which a live run reads;
 * the command keeps `$HOME` for its tools, port registry and compiler store.
 * @throws GuardError `keys` when it is unset or empty
 */
function forkHome(env: NodeJS.ProcessEnv): string {
	if (!env.PP_TESTNET_SCRATCH_HOME)
		throw new GuardError("keys", "a fork rehearsal reads its key files under PP_TESTNET_SCRATCH_HOME; set it to a scratch directory")
	return env.PP_TESTNET_SCRATCH_HOME
}

function fileKeys(specs: readonly KeySpec[], mode: Mode, sources: KeySources): Record<string, Hex> {
	const file = sources.file ?? keyFilePath(mode.kind === "rehearse-fork" ? forkHome(sources.env) : undefined)
	if (mode.kind === "rehearse-fork") assertScratchKeyFile(file, sources.accountHome)
	return loadKeys(specs, file)
}

/** A file whose registry may pin an ASP key: the generation it belongs to and the registry's arguments. */
export type ListKeyHolder = {
	target: string
	generation?: number | undefined
	bridge: { registryArgs?: { aspSigner?: string | undefined } | undefined }
}

/**
 * The list key a generation's bot signs records with, or undefined, read from nowhere, when its registry pins no
 * ASP key. Live: the generation's own list-key file under `sources.home` (default `$HOME`). Fork rehearsal: that
 * file under the scratch home, never the account's. Local stack: `PP_REHEARSE_ASP_SIGNER_KEY`, which may be the
 * stacks' public key; it opens no file.
 * @throws GuardError `keys` naming the file or the variable, never a value; `account` when the key's address is not
 *   the registry's `aspSigner`
 */
export function readListKey(
	d: ListKeyHolder,
	mode: Mode,
	sources: { env: NodeJS.ProcessEnv; home?: string; accountHome?: string },
): Hex | undefined {
	const signer = d.bridge.registryArgs?.aspSigner
	if (signer === undefined) return undefined
	const key = mode.kind === "rehearse" ? envListKey(sources.env) : fileListKey(d, mode, sources)
	remember([key])
	if (!isAddressEqual(privateKeyToAddress(key), signer as Address))
		throw new GuardError("account", `the list key's address is not the file's bridge.registryArgs.aspSigner ${signer}`)
	return key
}

function fileListKey(d: ListKeyHolder, mode: Mode, sources: { env: NodeJS.ProcessEnv; home?: string; accountHome?: string }): Hex {
	const file = listKeyPath(generationName(d), mode.kind === "rehearse-fork" ? forkHome(sources.env) : sources.home)
	if (mode.kind === "rehearse-fork") assertScratchKeyFile(file, sources.accountHome)
	return loadKeys([ASP_SIGNER_KEY], file, undefined, `gen-list-key ${generationName(d)}`)[ASP_SIGNER_KEY.name] as Hex
}

// Not held to anvil's keys: the local stacks' ASP key is none of them, and a local-stack run signs on chain 31337 only.
function envListKey(env: NodeJS.ProcessEnv): Hex {
	markKeysRead()
	const variable = `PP_REHEARSE_${ASP_SIGNER_KEY.name}`
	const v = env[variable]
	if (v === undefined || !isKeyValue(ASP_SIGNER_KEY.kind, v)) throw new GuardError("keys", `${variable} is not set to a valid l1 key`)
	return v
}

function envKeys(specs: readonly KeySpec[], env: NodeJS.ProcessEnv, addressOf: (key: Hex) => Address): Record<string, Hex> {
	markKeysRead()
	const out: Record<string, Hex> = {}
	for (const { name, kind } of specs) {
		const variable = `PP_REHEARSE_${name}`
		const v = env[variable]
		if (v === undefined || !isKeyValue(kind, v)) throw new GuardError("keys", `${variable} is not set to a valid ${kind} key`)
		if (kind === "l1" && !isAnvilKey(addressOf(v))) throw new GuardError("keys", `${variable} is not one of anvil's well-known keys`)
		out[name] = v
	}
	return out
}
