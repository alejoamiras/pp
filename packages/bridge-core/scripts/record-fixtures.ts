/**
 * `bun run record-fixtures`: records the policy's fixtures into `packages/tee-policy/fixtures/` by running
 * `policy.record.test.ts` on the local stack `PP_STACK_MANIFEST` names, which must be the experimental generation's,
 * or else on one `with-stack.ts` boots and stops for this run.
 */
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseStackManifest, type StackManifest } from "../src/stack-manifest"
import { stackTestsArgv } from "./stack-tests"

const LOCAL_CHAIN_ID = 31337

/**
 * The manifest at `path`, refused unless it is the local chain's; for that chain its schema refuses every URL off
 * this host, so a recording never reads a public node.
 * @throws Error without a path, or for any other chain
 */
export function localStack(path: string | undefined): StackManifest {
	if (!path) throw new Error("PP_STACK_MANIFEST is not set: start a stack with `bun run demo --keep`")
	const m = parseStackManifest(JSON.parse(readFileSync(path, "utf8")))
	if (m.chainId !== LOCAL_CHAIN_ID) throw new Error(`fixtures are recorded on the local chain ${LOCAL_CHAIN_ID} only, not ${m.chainId}`)
	return m
}

if (import.meta.main) {
	const attached = process.env.PP_STACK_MANIFEST
	if (attached) localStack(attached)
	const [cmd, ...args] = stackTestsArgv(["--experimental", "--config", "vitest.record.config.ts"], Boolean(attached))
	const env = { ...process.env, PP_RECORD_FIXTURES: "1" }
	process.exit(spawnSync(cmd!, args, { cwd: join(dirname(fileURLToPath(import.meta.url)), ".."), stdio: "inherit", env }).status ?? 1)
}
