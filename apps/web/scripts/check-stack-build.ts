/**
 * Five builds into disposable directories under `~/.cache/pp/`: a stack build of a synthetic local
 * manifest (`PP_STACK_MANIFEST`: adapters behind `#data`, the real connector), one of the same manifest naming the
 * enclave signer, a stack build of a synthetic remote one, a testnet build of the fixture deployment file, and the
 * plain fixture build.
 * It passes only when every build succeeds, the fixture guard reports it ran in each stack-mode build
 * (a guard that silently stopped running fails here too), no output file carries a manifest field the target leaves out (the bot's accounts hold a
 * sentinel each), and each build carries exactly the markers `MARKERS` gives its kind: the demo sender in both local
 * stack builds; the local stack's exit co-signer and its enclave's key in the one without the enclave signer; the
 * policy co-signer, the sealing of the claims S1's, the ragequit, the private send and the private withdrawal, and the checked hub's policy in the one naming the
 * signer, whose connect-src names the signer's front; and no build the demo account's key, the anvil mnemonic or the
 * mark of the test recipient that only end-to-end specs and tests may load.
 * The testnet build must carry no value of the file's `expected` section and connect to its node and
 * L1 RPC alone. The seal guard reports from every build, with the page's workers among what it checked in each
 * stack-mode one.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { securityHeaders } from "../src/build/headers.ts"
import { GUARD_PASSED, sealGuardLine, TARGET_FILE } from "../src/build/plugins.ts"
import { sponsoredFpcAddress } from "../src/build/sponsored-fpc.ts"
import { testnetTarget } from "../src/build/testnet.ts"
import { APP_ROOT, bunRun, envWithout, scratchDir } from "./proc"
import { holding, type Kind, markerFindings, type Output } from "./stack-build-markers"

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

const MANIFESTS = { local: LOCAL_MANIFEST, sealing: SEALING_MANIFEST, remote: REMOTE_MANIFEST }

/** Every emitted file, lazy chunks and workers included, as lower-cased text. */
function outputOf(dist: string): Output[] {
	return readdirSync(dist, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile())
		.map((e) => ({ file: join(e.parentPath, e.name), text: readFileSync(join(e.parentPath, e.name), "latin1").toLowerCase() }))
}

function checkStackOutput(dist: string, files: Output[], manifest: typeof LOCAL_MANIFEST & { bridge: { signer?: { url: string } } }): void {
	for (const [field, value] of Object.entries(SENTINELS)) {
		const found = holding(files, value.slice(2))
		if (found.length > 0) throw new Error(`bot.${field} leaked into ${found.join(", ")}`)
	}
	const csp = (JSON.parse(readFileSync(join(dist, "security-headers.json"), "utf8")) as Record<string, string>)["Content-Security-Policy"]
	for (const origin of [manifest.bot.url, manifest.pool.aspApiUrl, ...(manifest.bridge.signer ? [manifest.bridge.signer.url] : [])])
		if (!csp?.includes(new URL(origin).origin)) throw new Error(`connect-src does not name ${origin}: ${csp}`)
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
	const findings = markerFindings(kind, files)
	if (findings.length > 0) throw new Error(findings.join("\n"))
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
		console.log("local stack's exit co-signer: sentinel, its enclave's key and encryption point in the local build only")
		console.log(
			"the build whose manifest names the enclave signer, alone: the policy co-signer, the sealing of the claims S1's, the ragequit, the private send and the private withdrawal, and the checked hub's policy; its connect-src names the signer",
		)
		console.log("test recipient: its mark in no build; the seal guard passed every build, page and workers")
	} finally {
		rmSync(work, { recursive: true, force: true })
	}
}

await main()
