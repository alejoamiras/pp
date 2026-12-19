import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { requireToolchain } from "@pp/run-isolation/aztec-toolchain"
import { checkedForge } from "./toolchain.ts"

export { checkedForge, forgeBin } from "./toolchain.ts"

// Upstream code runs in subprocesses with only these variables: no agent sockets, tokens or ambient FOUNDRY_*.
const ENV_KEEP = ["PATH", "HOME", "LANG", "TMPDIR", "COREPACK_HOME"] as const

export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = {}
	for (const key of ENV_KEEP) {
		const value = process.env[key]
		if (value !== undefined) env[key] = value
	}
	return { ...env, ...extra }
}

const ANVIL = "bin/aztec-anvil"

/** `PP_ANVIL`, else the anvil in `@pp/run-isolation/aztec-toolchain`'s root, which must hold it. */
export function anvilBin(): string {
	return process.env.PP_ANVIL ?? join(requireToolchain([ANVIL]), ANVIL)
}

export type RunOptions = { cwd?: string; env?: Record<string, string> }

export function tail(text: string, lines = 30): string {
	return text.trimEnd().split("\n").slice(-lines).join("\n")
}

/** Runs a command to completion; non-zero exit throws with the tail of its output. */
export async function run(cmd: string[], opts: RunOptions = {}): Promise<{ stdout: string; stderr: string }> {
	const proc = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env ?? cleanEnv(), stdout: "pipe", stderr: "pipe", stdin: "ignore" })
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
	if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} exited ${code}\n${tail(stderr || stdout)}`)
	return { stdout, stderr }
}

export function forgeEnv(extra: Record<string, string> = {}): Record<string, string> {
	return cleanEnv({ FOUNDRY_PROFILE: "default", ...extra })
}

/**
 * Puts the solc that `contractsRoot` is configured for into Foundry's compiler store by compiling an
 * empty project online. Later `--offline` deploys need it, and a tree restored from a cache brings none.
 */
export async function installConfiguredSolc(contractsRoot: string): Promise<string> {
	const forge = await checkedForge()
	const { stdout } = await run([forge, "config", "--json", "--root", contractsRoot], { env: forgeEnv() })
	const version = (JSON.parse(stdout) as { solc?: unknown }).solc
	if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${contractsRoot} pins no exact solc: ${version}`)
	const parent = join(homedir(), ".cache/pp/pp-env")
	await mkdir(parent, { recursive: true })
	const dir = await mkdtemp(join(parent, "solc-"))
	try {
		await mkdir(join(dir, "src"))
		await writeFile(
			join(dir, "src/Empty.sol"),
			`// SPDX-License-Identifier: UNLICENSED\npragma solidity ${version};\ncontract Empty {}\n`,
		)
		await run([forge, "build", "--root", dir, "--use", version], { env: forgeEnv() })
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
	return version
}

/**
 * Upstream's foundry.toml enables ffi, and Forge ignores FOUNDRY_FFI=false when the file sets it,
 * so the fetch patches the file and every forge call re-checks the effective value first.
 */
export async function assertFfiDisabled(contractsRoot: string, forge?: string): Promise<void> {
	const bin = forge ?? (await checkedForge())
	const { stdout } = await run([bin, "config", "--json", "--root", contractsRoot], { env: forgeEnv() })
	const ffi = (JSON.parse(stdout) as { ffi?: unknown }).ffi
	if (ffi !== false)
		throw new Error(`forge reports ffi=${String(ffi)} for ${contractsRoot}; refusing to run upstream Solidity with shell access`)
}
