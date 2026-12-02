import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { keccak256, type PublicClient } from "viem"
import { SENDER, signed } from "../send-path.fixtures.ts"
import type { Checkout } from "./checkout.ts"
import { deployPool, ensureFixtures } from "./deploy.ts"
import type { RelayedScriptOptions } from "./relayed-script.ts"
import { assertFfiDisabled, installConfiguredSolc } from "./tools.ts"

const KEY = `0x${"11".repeat(32)}` as const
const RAW = await signed(0)
const DEPLOYER = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A" as const

let dir: string
let co: Checkout
let prevForge: string | undefined
// A forge that logs each subcommand and whether PRIVATE_KEY reached it; `build` compiles when `stale` exists.
beforeAll(async () => {
	const parent = join(homedir(), ".cache/pp/pp-env")
	await mkdir(parent, { recursive: true })
	dir = await mkdtemp(join(parent, "deploy-test-"))
	const forge = join(dir, "forge")
	await writeFile(
		forge,
		`#!/usr/bin/env bash
echo "$1 key=\${PRIVATE_KEY:+set}" >> '${dir}/forge.log'
case "$1" in
	config) echo '{"ffi":false}' ;;
	build) if [ -e '${dir}/stale' ]; then echo "Compiling 3 files with Solc 0.8.32"; fi ;;
	script)
		case " $* " in *" --skip-simulation "*) echo skip-simulation >> '${dir}/forge.log' ;; esac
		# With \`hang\` present, the key on both streams, its pid, then no exit. With \`probe\`, the key on both streams,
		# its parent's pid, one send to the script's --rpc-url with its answer logged (and with \`receipt\`, a read of
		# its receipt), then an exit with the code \`probe\` holds, else 3.
		prev=""; for a in "$@"; do [ "$prev" = "--rpc-url" ] && url="$a"; prev="$a"; done
		if [ -e '${dir}/hang' ]; then
			echo "pk=$PRIVATE_KEY"; echo "pk=$PRIVATE_KEY" >&2
			echo $$ > '${dir}/hang.pid'
			exec sleep 60
		fi
		if [ -e '${dir}/probe' ]; then
			echo "pk=$PRIVATE_KEY"; echo "pk=$PRIVATE_KEY" >&2
			echo "parent=$PPID" >> '${dir}/forge.log'
			curl -s -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","params":["${RAW}"]}' "$url" >> '${dir}/forge.log'
			echo >> '${dir}/forge.log'
			if [ -e '${dir}/receipt' ]; then
				curl -s -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":2,"method":"eth_getTransactionReceipt","params":["${keccak256(RAW)}"]}' "$url" > /dev/null
			fi
			code=$(cat '${dir}/probe'); exit "\${code:-3}"
		fi ;;
esac
`,
		{ mode: 0o755 },
	)
	const contracts = join(dir, "contracts")
	await mkdir(join(contracts, "cache"), { recursive: true })
	await writeFile(join(contracts, "cache/solidity-files-cache.json"), "{}")
	co = { src: dir, contracts, circuits: dir, target: dir }
	prevForge = process.env.PP_FORGE
	process.env.PP_FORGE = forge
})
afterEach(() => rm(join(dir, "forge.log"), { force: true }))
afterAll(async () => {
	if (prevForge === undefined) delete process.env.PP_FORGE
	else process.env.PP_FORGE = prevForge
	await rm(dir, { recursive: true, force: true })
})

const deploy = (checkBuild: () => void, skipSimulation?: boolean, relay?: RelayedScriptOptions, scrub?: (text: string) => string) =>
	deployPool({
		rpcUrl: "http://127.0.0.1:1",
		co,
		deployerKey: KEY,
		deployer: DEPLOYER,
		workDir: join(dir, "run"),
		client: {} as PublicClient,
		forge: join(dir, "forge"),
		checkBuild,
		skipSimulation,
		relay,
		...(scrub && { scrub }),
	})
const calls = async () => (await readFile(join(dir, "forge.log"), "utf8")).trim().split("\n")

test("a failed build check stops the deploy before the key reaches forge", async () => {
	await expect(
		deploy(() => {
			throw new Error("pins differ")
		}),
	).rejects.toThrow("pins differ")
	expect(await calls()).toEqual(["config key=", "build key="])
})

test("a keyless build that recompiles stops the deploy before the check and the key", async () => {
	await writeFile(join(dir, "stale"), "")
	let checked = false
	try {
		await expect(
			deploy(() => {
				checked = true
			}),
		).rejects.toThrow("forge recompiled the pool before the deploy")
	} finally {
		await rm(join(dir, "stale"))
	}
	expect([checked, await calls()]).toEqual([false, ["config key=", "build key="]])
})

test.each([
	[true, ["config key=", "build key=", "script key=set", "skip-simulation"]],
	[false, ["config key=", "build key=", "script key=set"]],
])("the keyed script leaves forge's own gas replay out only when asked (%p)", async (skip, want) => {
	// The fake script prints no deployment, so the deploy fails after it ran.
	await expect(deploy(() => {}, skip)).rejects.toThrow()
	expect(await calls()).toEqual(want)
})

test("with no forge named, the deploy, the fetch's forge steps and the fixture build refuse an unpinned PP_FORGE before it runs", async () => {
	const o = { rpcUrl: "http://127.0.0.1:1", co, deployerKey: KEY, deployer: DEPLOYER, workDir: join(dir, "run") }
	const refused = `${join(dir, "forge")} has sha256`
	await expect(deployPool({ ...o, client: {} as PublicClient })).rejects.toThrow(refused)
	await expect(ensureFixtures()).rejects.toThrow(refused)
	await expect(installConfiguredSolc(co.contracts)).rejects.toThrow(refused)
	await expect(assertFfiDisabled(co.contracts)).rejects.toThrow(refused)
	expect(existsSync(join(dir, "forge.log"))).toBe(false)
})

test("the fixture build runs the forge it is given, once per binary", async () => {
	const named = join(dir, "fixtures-forge")
	await writeFile(named, `#!/usr/bin/env bash\necho "fixtures $1" >> '${dir}/forge.log'\n`, { mode: 0o755 })
	await Promise.all([ensureFixtures(named), ensureFixtures(named)])
	expect(await calls()).toEqual(["fixtures build"])
})

/** A loopback node that answers a raw send with its hash, recording it, and a receipt read as mined. */
function startUpstream() {
	const sends: unknown[] = []
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const body = (await req.json()) as { id: number; method: string; params: [`0x${string}`] }
			if (body.method === "eth_getTransactionReceipt")
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: { transactionHash: body.params[0], blockNumber: "0x1", status: "0x1" },
				})
			sends.push(body.params[0])
			return Response.json({ jsonrpc: "2.0", id: body.id, result: keccak256(body.params[0]) })
		},
	})
	return { url: `http://127.0.0.1:${server.port}`, sends, stop: () => server.stop(true) }
}

test("the keyed script, a direct child that alone holds the key, sends through the relay, which is gone after", async () => {
	const upstream = startUpstream()
	const sends = upstream.sends
	const prevRegistry = process.env.PP_PORTS_REGISTRY
	process.env.PP_PORTS_REGISTRY = join(dir, "ports.md")
	await writeFile(join(dir, "probe"), "")
	try {
		const journalPath = join(dir, "send-path.jsonl")
		const relay = { sendUrl: upstream.url, chainId: 11155111, senders: [SENDER.address], journalPath }
		// The fake script prints the key on both streams and fails after its one send, so the failure quotes its log.
		const scrub = (text: string) => text.replaceAll(KEY, "[scrubbed]")
		const failed = await deploy(() => {}, true, relay, scrub).then(
			() => "deployed",
			(e: Error) => e.message,
		)
		const log = await readFile(join(dir, "run/forge-script.log"), "utf8")
		expect([
			/ended with exit code 3/.test(failed),
			failed.includes(KEY.slice(2)),
			failed.endsWith("pk=[scrubbed]\npk=[scrubbed]"),
			log,
		]).toEqual([true, false, true, "pk=[scrubbed]\npk=[scrubbed]\n"])
		expect(await calls()).toContain(JSON.stringify({ jsonrpc: "2.0", id: 1, result: keccak256(RAW) }))
		expect(await calls()).toContain(`parent=${process.pid}`)
		expect(sends).toEqual([RAW])
		expect(await readFile(journalPath, "utf8")).toContain(
			`"hash":"${keccak256(RAW)}","nonce":0,"endpoint":"send","event":"attempt 1: admitted"`,
		)
		expect(await readFile(join(dir, "ports.md"), "utf8")).not.toContain("send-relay")
	} finally {
		if (prevRegistry === undefined) delete process.env.PP_PORTS_REGISTRY
		else process.env.PP_PORTS_REGISTRY = prevRegistry
		await rm(join(dir, "probe"), { force: true })
		upstream.stop()
	}
})

test("SIGINT to the deploy while its script runs ends the script's group, then scrubs its log", async () => {
	await writeFile(join(dir, "hang"), "")
	const workDir = join(dir, "run-signal")
	const log = join(workDir, "forge-script.log")
	const relay = { sendUrl: "http://127.0.0.1:1", chainId: 11155111, senders: [SENDER.address], journalPath: join(dir, "signal.jsonl") }
	const options = JSON.stringify({
		rpcUrl: "http://127.0.0.1:1",
		co,
		deployerKey: KEY,
		deployer: DEPLOYER,
		workDir,
		forge: join(dir, "forge"),
		relay,
	})
	const script = `const { deployPool } = await import(${JSON.stringify(join(import.meta.dir, "deploy.ts"))})
await deployPool({ ...${options}, client: {}, checkBuild: () => {}, scrub: (t) => t.replaceAll(${JSON.stringify(KEY)}, "[scrubbed]") })`
	const child = Bun.spawn([process.execPath, "-e", script], {
		env: { ...process.env, PP_PORTS_REGISTRY: join(dir, "ports.md") },
		stdout: "ignore",
		stderr: "ignore",
	})
	const pidFile = join(dir, "hang.pid")
	try {
		// The script writes its pid after both key lines, then sleeps as that pid.
		const deadline = Date.now() + 30_000
		while (!existsSync(pidFile) && Date.now() < deadline) await Bun.sleep(50)
		const script = Number(await readFile(pidFile, "utf8"))
		child.kill("SIGINT")
		await child.exited
		const running = (pid: number) => {
			try {
				process.kill(pid, 0)
				return true
			} catch {
				return false
			}
		}
		expect([child.signalCode, running(script), await readFile(log, "utf8")]).toEqual([
			"SIGINT",
			false,
			"pk=[scrubbed]\npk=[scrubbed]\n",
		])
	} finally {
		child.kill("SIGKILL")
		await rm(join(dir, "hang"), { force: true })
		await rm(pidFile, { force: true })
	}
}, 60_000)

test("a scrub that fails fails even a clean exit, still reporting what landed and quoting nothing the script printed", async () => {
	const upstream = startUpstream()
	const prevRegistry = process.env.PP_PORTS_REGISTRY
	process.env.PP_PORTS_REGISTRY = join(dir, "ports.md")
	// The script prints the key on both streams, sends once, reads that send's receipt and exits 0.
	await writeFile(join(dir, "probe"), "0")
	await writeFile(join(dir, "receipt"), "")
	const workDir = await mkdtemp(join(dir, "unscrubbed-"))
	const journalPath = join(workDir, "send-path.jsonl")
	try {
		const failed = await deployPool({
			rpcUrl: upstream.url,
			co,
			deployerKey: KEY,
			deployer: DEPLOYER,
			workDir,
			client: {} as PublicClient,
			forge: join(dir, "forge"),
			checkBuild: () => {},
			skipSimulation: true,
			relay: { sendUrl: upstream.url, chainId: 11155111, senders: [SENDER.address], journalPath },
			scrub: () => {
				throw new Error("scrub broke")
			},
		}).then(
			() => "deployed",
			(e: Error) => e.message,
		)
		const log = join(workDir, "forge-script.log")
		expect([(await readFile(log, "utf8")).includes(KEY.slice(2)), failed]).toEqual([
			true,
			`forge script exited 0; its log ${log} could not be scrubbed (error) and may hold what it printed; 1 transactions landed; send log ${journalPath}\n`,
		])
	} finally {
		if (prevRegistry === undefined) delete process.env.PP_PORTS_REGISTRY
		else process.env.PP_PORTS_REGISTRY = prevRegistry
		await rm(join(dir, "probe"), { force: true })
		await rm(join(dir, "receipt"), { force: true })
		upstream.stop()
	}
})
