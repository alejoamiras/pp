/**
 * Five builds into disposable directories under `~/.cache/pp/`: a stack build of a synthetic local
 * manifest (`PP_STACK_MANIFEST`: adapters behind `#data`, the real connector), one of the same manifest naming the
 * enclave signer, a stack build of a synthetic remote one, a testnet build of the fixture deployment file, and the
 * plain fixture build.
 * It passes only when every build succeeds, the fixture guard reports it ran in each stack-mode build
 * (a guard that silently stopped running fails here too), no output file carries a manifest field the target leaves out (the bot's accounts hold a
 * sentinel each), and the demo sender is in the local stack build alone: its sentinel and address
 * there, neither anywhere else, and the dev account's key and the anvil mnemonic in no build at all. Only the build
 * naming the signer bundles the claims S1's sealing and the discovery pin's policy (its scopes and its refusals), and its
 * connect-src names the signer's front.
 * The testnet build must carry no value of the file's `expected` section and connect to its node and
 * L1 RPC alone. No build carries the mark of the test recipient that only end-to-end specs and tests may load, and
 * the seal guard reports from every build, with the page's workers among what it checked in each stack-mode one.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { ANVIL_MNEMONIC, anvilKey } from "@pp/bridge-core/sandbox"
import { DEMO_SENDER_ADDRESS, DEMO_SENDER_INDEX } from "@pp/local-stack/accounts"
import { TEST_RECIPIENT_MARK } from "@pp/tee-seal"
import { DEV_ENCLAVE_ENC_POINT, DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { securityHeaders } from "../src/build/headers.ts"
import { GUARD_PASSED, sealGuardLine, TARGET_FILE } from "../src/build/plugins.ts"
import { sponsoredFpcAddress } from "../src/build/sponsored-fpc.ts"
import { testnetTarget } from "../src/build/testnet.ts"
import { DEMO_SENDER_SENTINEL } from "../src/data/adapters/demo-sender.ts"
import { CLAIM_S1_SENTINEL } from "../src/data/adapters/claim-s1.ts"
import { DISCOVERY_PIN_SENTINEL } from "../src/data/adapters/discovery-pin.ts"
import { EXIT_COSIGNER_SENTINEL } from "../src/data/adapters/exit-cosigner.ts"
import { APP_ROOT, bunRun, envWithout, scratchDir } from "./proc"

const A20 = (n: string) => `0x${n.repeat(20)}`
const A32 = (n: string) => `0x${n.repeat(32)}`

/** Fields the target never copies; each value appears nowhere else in the manifest. */
const SENTINELS = { poster: A32("2e"), birthIntake: A32("2f") }

/** Loopback only, as the schema requires on 31337; nothing here names a live network. */
const LOCAL_MANIFEST = {
	version: 1,
	chainId: 31337,
	l1Rpc: "http://127.0.0.1:18545",
	aztecNode: "http://127.0.0.1:18080",
	pool: {
		poolVault: A20("01"),
		entrypoint: A20("02"),
		aspRegistry: A20("03"),
		keystore: A20("04"),
		asset: A20("05"),
		deployBlock: "7",
		aspApiUrl: "http://127.0.0.1:18600",
	},
	bridge: {
		factory: A20("06"),
		portal: A20("07"),
		hub: A32("08"),
		token: A32("09"),
		registry: A32("0a"),
		deployBlock: "9",
		decimals: 6,
		nameWord: A32("0b"),
		symbolWord: A32("0c"),
	},
	bot: { url: "http://127.0.0.1:18700", ...SENTINELS },
}

/** A stack that is not the local one: the build must bundle the demo sender's stub. */
const REMOTE_MANIFEST = {
	...LOCAL_MANIFEST,
	chainId: 11155111,
	l1Rpc: "https://rpc.invalid",
	aztecNode: "https://node.invalid",
	pool: { ...LOCAL_MANIFEST.pool, aspApiUrl: "https://asp.invalid" },
	bot: { ...LOCAL_MANIFEST.bot, url: "https://bot.invalid" },
}

/** The local stack's experimental generation: its claims seal an S1 to the enclave signer the manifest names. */
const SEALING_MANIFEST = {
	...LOCAL_MANIFEST,
	bridge: {
		...LOCAL_MANIFEST.bridge,
		teeRegistry: A20("0d"),
		pcr0Hash: A32("0e"),
		teeL2Recipient: A32("1f"),
		registryArgs: { admin: A32("1a"), poster: A32("1b"), birthIntake: A32("1c"), aspSigner: A20("1e"), aspWindowSec: 900 },
		signer: { url: "http://127.0.0.1:18900" },
	},
}

/** Pinned endpoints and made-up contracts; an `expected` value in any output file is a leak. */
const TESTNET_FILE = join(APP_ROOT, "src", "build", "fixtures", "testnet-own.json")

type Kind = "local" | "sealing" | "remote" | "testnet" | "fixture"
/** The builds of a local stack manifest, which carry the demo sender and the exit cosigner. */
const isLocal = (kind: Kind) => kind === "local" || kind === "sealing"
const MANIFESTS = { local: LOCAL_MANIFEST, sealing: SEALING_MANIFEST, remote: REMOTE_MANIFEST }
type Output = { file: string; text: string }

/** Every emitted file, lazy chunks and workers included, as lower-cased text. */
function outputOf(dist: string): Output[] {
	return readdirSync(dist, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile())
		.map((e) => ({ file: join(e.parentPath, e.name), text: readFileSync(join(e.parentPath, e.name), "latin1").toLowerCase() }))
}

const holding = (files: Output[], needle: string) => files.filter((f) => f.text.includes(needle.toLowerCase())).map((f) => f.file)

function checkStackOutput(dist: string, files: Output[], manifest: typeof LOCAL_MANIFEST & { bridge: { signer?: { url: string } } }): void {
	for (const [field, value] of Object.entries(SENTINELS)) {
		const found = holding(files, value.slice(2))
		if (found.length > 0) throw new Error(`bot.${field} leaked into ${found.join(", ")}`)
	}
	const csp = (JSON.parse(readFileSync(join(dist, "security-headers.json"), "utf8")) as Record<string, string>)["Content-Security-Policy"]
	for (const origin of [manifest.bot.url, manifest.pool.aspApiUrl, ...(manifest.bridge.signer ? [manifest.bridge.signer.url] : [])])
		if (!csp?.includes(new URL(origin).origin)) throw new Error(`connect-src does not name ${origin}: ${csp}`)
}

/** The page's claims S1: only the build whose manifest names the enclave signer bundles its sealing, never its stub. */
function checkClaimS1(kind: Kind, files: Output[]): void {
	const found = holding(files, CLAIM_S1_SENTINEL)
	if (kind === "sealing" && found.length === 0) throw new Error("the sealing build lost the claims S1's sealing")
	if (kind !== "sealing" && found.length > 0) throw new Error(`the ${kind} build carries the claims S1's sealing: ${found.join(", ")}`)
}

/** The discovery pin's policy, which carries its scopes and its refusals: in the sealing build only, never its stub. */
function checkDiscoveryPin(kind: Kind, files: Output[]): void {
	const found = holding(files, DISCOVERY_PIN_SENTINEL)
	if (kind === "sealing" && found.length === 0) throw new Error("the sealing build lost the discovery pin")
	if (kind !== "sealing" && found.length > 0) throw new Error(`the ${kind} build carries the discovery pin: ${found.join(", ")}`)
}

/**
 * The demo sender's positive control and its absences: the local stack build carries its sentinel and
 * its address, every other build neither, and no build the dev account's key or the anvil mnemonic.
 */
function checkDemoSender(kind: Kind, files: Output[]): void {
	const key = anvilKey(DEMO_SENDER_INDEX)
	for (const secret of [key, key.slice(2), ANVIL_MNEMONIC]) {
		const found = holding(files, secret)
		if (found.length > 0) throw new Error(`the ${kind} build carries the demo sender's key or the anvil mnemonic: ${found.join(", ")}`)
	}
	const markers = { sentinel: DEMO_SENDER_SENTINEL, address: DEMO_SENDER_ADDRESS.slice(2) }
	for (const [what, needle] of Object.entries(markers)) {
		const found = holding(files, needle)
		if (isLocal(kind) && found.length === 0) throw new Error(`the ${kind} stack build lost the demo sender's ${what}`)
		if (!isLocal(kind) && found.length > 0) throw new Error(`the ${kind} build carries the demo sender's ${what}: ${found.join(", ")}`)
	}
}

/**
 * The exit cosigner's positive control and its absences: only the local stack build carries the dev enclave key and
 * its encryption point.
 */
function checkExitCosigner(kind: Kind, files: Output[]): void {
	const markers = {
		sentinel: EXIT_COSIGNER_SENTINEL,
		"dev enclave key": DEV_ENCLAVE_KEY.slice(2),
		"dev enclave encryption point x": DEV_ENCLAVE_ENC_POINT.x.slice(2),
		"dev enclave encryption point y": DEV_ENCLAVE_ENC_POINT.y.slice(2),
	}
	for (const [what, needle] of Object.entries(markers)) {
		const found = holding(files, needle)
		if (isLocal(kind) && found.length === 0) throw new Error(`the ${kind} stack build lost the exit cosigner's ${what}`)
		if (!isLocal(kind) && found.length > 0)
			throw new Error(`the ${kind} build carries the exit cosigner's ${what}: ${found.join(", ")}`)
	}
}

/** Every string under `v`, hex without its prefix. */
const leaves = (v: unknown): string[] =>
	typeof v === "string" ? [v.replace(/^0x/, "")] : typeof v === "object" && v !== null ? Object.values(v).flatMap(leaves) : []

async function checkTestnetOutput(dist: string, files: Output[]): Promise<void> {
	const d = JSON.parse(readFileSync(TESTNET_FILE, "utf8")) as { description: string; expected: unknown }
	const target = await testnetTarget(TESTNET_FILE, {}, await sponsoredFpcAddress())
	const built = (file: string): unknown => JSON.parse(readFileSync(join(dist, file), "utf8"))
	if (!isDeepStrictEqual(built(TARGET_FILE), JSON.parse(JSON.stringify(target))))
		throw new Error(`the testnet build's ${TARGET_FILE} is not its target`)
	const headers = securityHeaders(target)
	if (!isDeepStrictEqual(built("security-headers.json"), headers)) throw new Error("the testnet build's header set is not its target's")
	const connect = headers["Content-Security-Policy"].split("; ").find((directive) => directive.startsWith("connect-src "))
	const want = `connect-src 'self' data: ${new URL(target.nodeUrl).origin} ${new URL(target.l1RpcUrl).origin}`
	if (connect !== want) throw new Error(`the testnet build's ${connect} is not ${want}`)
	for (const leaf of leaves([d.description, d.expected])) {
		const found = holding(files, leaf)
		if (found.length > 0) throw new Error(`the deployment's ${leaf} leaked into ${found.join(", ")}`)
	}
}

function command(kind: Kind, work: string, dist: string): { args: string[]; env: NodeJS.ProcessEnv } {
	const env = envWithout()
	if (kind === "fixture") return { args: ["build", "--", "--outDir", dist], env }
	if (kind === "testnet")
		return { args: ["build", "--", "--mode", "testnet", "--outDir", dist], env: { ...env, PP_DEPLOYMENT: TESTNET_FILE } }
	const file = join(work, `${kind}.json`)
	writeFileSync(file, JSON.stringify(MANIFESTS[kind]))
	return {
		args: ["build:local", "--", "--outDir", dist],
		env: { ...env, PP_DATA: "stack", PP_STACK_MANIFEST: file, PP_WEB_WALLETS: "http://127.0.0.1:18081/?profile=plain" },
	}
}

async function build(kind: Kind, work: string): Promise<string[]> {
	const dist = join(work, kind, "dist")
	const { args, env } = command(kind, work, dist)
	const run = bunRun(args, { env, capture: true })
	const code = await run.exited
	await run.stop()
	const out = run.output()
	if (code !== 0) throw new Error(`the ${kind} build failed (exit ${code}):\n${out}`)
	const files = outputOf(dist)
	checkDemoSender(kind, files)
	checkExitCosigner(kind, files)
	checkClaimS1(kind, files)
	checkDiscoveryPin(kind, files)
	const recipient = holding(files, TEST_RECIPIENT_MARK)
	if (recipient.length > 0) throw new Error(`the ${kind} build carries the test recipient's mark: ${recipient.join(", ")}`)
	const seal = sealGuardLine(out, kind, kind !== "fixture")
	if (kind === "fixture") return [seal]
	const line = out.split("\n").find((l) => l.includes(GUARD_PASSED))
	if (!line) throw new Error(`the ${kind} stack build passed but the fixture guard never reported:\n${out}`)
	if (kind === "testnet") await checkTestnetOutput(dist, files)
	else checkStackOutput(dist, files, MANIFESTS[kind])
	return [seal, `${kind}: ${line.trim()}`]
}

async function main(): Promise<void> {
	const work = scratchDir("stack-build")
	try {
		// Every build settles before the scratch directory goes, failed ones included.
		const results = await Promise.allSettled((["local", "sealing", "remote", "testnet", "fixture"] as const).map((k) => build(k, work)))
		const failed = results.find((r) => r.status === "rejected")
		if (failed) throw failed.reason
		for (const r of results) if (r.status === "fulfilled") for (const line of r.value) console.log(line)
		console.log("stack-build sentinels: no bot account in the output; connect-src names the ASP API and the bot")
		console.log(
			"testnet build: its receipt and header set are its target's; connect-src names the node and the L1 RPC alone; no expected value or description in the output",
		)
		console.log("demo sender: sentinel and address in the local stack builds only; no build holds its key or the anvil mnemonic")
		console.log("exit cosigner: sentinel, dev enclave key and encryption point in the local stack builds only")
		console.log("claims S1: its sealing in the build whose manifest names the enclave signer only, whose connect-src names it")
		console.log("discovery pin: its policy, scopes and refusals, in the build whose manifest names the enclave signer only")
		console.log("test recipient: its mark in no build; the seal guard passed every build, page and workers")
	} finally {
		rmSync(work, { recursive: true, force: true })
	}
}

await main()
