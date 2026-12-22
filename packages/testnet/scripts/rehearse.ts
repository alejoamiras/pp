#!/usr/bin/env bun
// bun run --cwd packages/testnet rehearse [fork | send-faults | pool1 | stack | canary-failures | pause | tee]
// bun run --cwd packages/testnet rehearse <canary-failures-a | canary-failures-b | pause-finality | pause-rest>   (a part's cases split in two)
// bun run --cwd packages/testnet rehearse stack canary-failures   (each in turn on one stack)
// bun run --cwd packages/testnet rehearse <part> --list   (its step count, for every part but the pause ones and tee; loads no part)
// Rehearses the testnet commands, never against a live network and never with the key file. Part `fork`
// runs on an anvil fork of Sepolia this run owns, with keys generated into a scratch home; part
// `send-faults` runs `fund` and `deploy-pool` on such a fork through fronts that inject send faults; part
// `pool1` runs the operator target's `fund`, `verify-deployment` and `seed` cases on such a fork, its ASP
// requests recorded at a loopback front to a stand-in. Parts `stack`
// and `canary-failures` run on the local stack at `PP_STACK_MANIFEST`, or boot one through bridge-core's
// with-stack, which stops it and checks it left nothing behind. Part `pause` runs the guardian's failure
// and recovery cases on bare local anvils with anvil's well-known keys. Part `tee` runs `deploy-tee-registry`,
// `tee-register` and `cosign-settle`, and a portal generation bound to the standalone registry, on a bare anvil at
// Sepolia's chain id against N3a run 3's recorded attestation.
import { spawnSync } from "node:child_process"
import { verifiedCheckout } from "@pp/pp-env/verified-checkout"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
	CANARY_FAILURES_SHARDS,
	CANARY_FAILURES_STEPS,
	canaryFailuresSteps,
	FORK_STEPS,
	PAUSE_SHARDS,
	SEND_FAULTS_STEPS,
	STACK_STEPS,
} from "../src/rehearse/steps"
import { OPERATOR_FORK_STEPS } from "../src/rehearse/operator-steps"

type Part = (log: (line: string) => void) => Promise<object>

const manifest = process.env.PP_STACK_MANIFEST
const ON_STACK = new Set(["stack", "canary-failures", ...Object.keys(CANARY_FAILURES_SHARDS)])
// Parts that run on bare anvils of their own and load no pool checkout.
const BARE = new Set(["pause", ...Object.keys(PAUSE_SHARDS), "tee"])
// The step lists the nightly's pull-request count check reads, without the pool checkout.
const LISTED: Record<string, readonly string[]> = {
	fork: FORK_STEPS,
	"send-faults": SEND_FAULTS_STEPS,
	pool1: OPERATOR_FORK_STEPS,
	stack: STACK_STEPS,
	"canary-failures": CANARY_FAILURES_STEPS,
	...Object.fromEntries(Object.entries(CANARY_FAILURES_SHARDS).map(([part, cases]) => [part, canaryFailuresSteps(cases)])),
}
// Loaded on demand, so `--list` and the parts in `BARE` need no pool checkout.
const PARTS: Record<string, () => Promise<Part>> = {
	fork: async () => (await import("../src/rehearse/fork")).forkRehearsal,
	"send-faults": async () => (await import("../src/rehearse/send-faults")).sendFaultsRehearsal,
	pool1: async () => {
		const { operatorForkRehearsal } = await import("../src/rehearse/operator-fork")
		return (log) => operatorForkRehearsal("pool1", log)
	},
	stack: async () => {
		const { stackRehearsal } = await import("../src/rehearse/stack")
		return (log) => stackRehearsal(manifest as string, log)
	},
	"canary-failures": async () => {
		const { canaryFailuresRehearsal } = await import("../src/rehearse/canary-failures")
		return (log) => canaryFailuresRehearsal(manifest as string, log)
	},
	...Object.fromEntries(
		Object.entries(CANARY_FAILURES_SHARDS).map(([part, cases]) => [
			part,
			async (): Promise<Part> => {
				const { canaryFailuresRehearsal } = await import("../src/rehearse/canary-failures")
				return (log) => canaryFailuresRehearsal(manifest as string, log, part, cases)
			},
		]),
	),
	pause: async () => (await import("../src/rehearse/pause")).pauseRehearsal,
	...Object.fromEntries(
		Object.entries(PAUSE_SHARDS).map(([part, cases]) => [
			part,
			async (): Promise<Part> => {
				const { pauseRehearsal } = await import("../src/rehearse/pause")
				return (log) => pauseRehearsal(log, cases)
			},
		]),
	),
	tee: async () => (await import("../src/rehearse/tee")).teeRehearsal,
}

const bigints = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v)
const [part = "fork", ...rest] = process.argv.slice(2)
const load = PARTS[part]
if (!load) {
	console.error(`unknown part ${part}; parts: ${Object.keys(PARTS).join(", ")}`)
	process.exit(2)
}
if (rest[0] === "--list") {
	const steps = LISTED[part]
	if (!steps || rest.length > 1) {
		console.error(`usage: rehearse <${Object.keys(LISTED).join(" | ")}> --list`)
		process.exit(2)
	}
	console.log(`rehearse ${part}: ${steps.length} steps listed`)
	process.exit(0)
}
// Further parts are on-stack ones that share the first one's stack.
const parts = [part, ...rest]
if (parts.length > 1 && !parts.every((p) => ON_STACK.has(p))) {
	console.error(`usage: rehearse <part>, or several of ${[...ON_STACK].join(", ")} on one stack`)
	process.exit(2)
}
if (process.env.SEED !== undefined) {
	console.error("refused: SEED is set, which makes Aztec's randomness predictable; unset it")
	process.exit(2)
}
// Every part but the bare ones loads pp-env's entries, here or in the stack with-stack boots, and they evaluate the
// fetched SDKs as they load: the checkout is verified before either.
if (!BARE.has(part)) await verifiedCheckout()
const self = fileURLToPath(import.meta.url)
if (ON_STACK.has(part) && !manifest) {
	const withStack = join(dirname(fileURLToPath(import.meta.resolve("@pp/bridge-core"))), "..", "scripts", "with-stack.ts")
	// with-stack runs each argument in turn as one `bash -c` command, which execs a simple one like these,
	// and stops at the first that fails.
	const commands = parts.map((p) => `'${process.execPath}' '${self}' ${p}`)
	const run = spawnSync(process.execPath, [withStack, ...commands], { stdio: "inherit" })
	process.exit(run.status ?? 1)
}
if (parts.length > 1) {
	// On the kept stack at PP_STACK_MANIFEST, as with-stack would run them.
	for (const p of parts) {
		const run = spawnSync(process.execPath, [self, p], { stdio: "inherit" })
		if (run.status !== 0) process.exit(run.status ?? 1)
	}
	process.exit(0)
}
try {
	const result = await (await load())((line) => console.log(line))
	console.log(JSON.stringify({ event: "rehearsed", part, ...result }, bigints))
	process.exit(0)
} catch (e) {
	console.error(`[rehearse] ${part} failed: ${e instanceof Error ? e.message : String(e)}`)
	process.exit(1)
}
