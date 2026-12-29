/**
 * The enclave a rehearsal's canary names with `--signer`: bridge-core's stand-in behind its framed host, its fresh key
 * registered on the enclave registry the generation's portal takes. Each call starts another enclave with another key.
 * It runs as bridge-core's `stand-in-signer.ts` in a watched process group of its own: the local-tee fence keeps the
 * stand-in, its HTTP front and the dev key out of every testnet source. Registrations are sent from anvil account 7,
 * which no funded role is, so no role's gas budget carries them.
 */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { type CleanupStack, killGroup, spawnOwned } from "@pp/run-isolation/process"
import { type Address, createPublicClient, getAddress, type Hex, http, isAddress, isAddressEqual, type PublicClient } from "viem"
import { framedSigner } from "../canary/framed"
import { sleep } from "../canary/poll"
import { checkedSigner, pinnedManifest } from "../canary/signer"
import { toStackManifest } from "../manifest"
import { withL2Blocks } from "./l2-blocks"
import { loadScratch, type Scratch } from "./scratch"

const SCRIPT = join(dirname(fileURLToPath(import.meta.resolve("@pp/bridge-core"))), "..", "scripts", "stand-in-signer.ts")
const REGISTRANT_INDEX = 7
/** Its start and its registration's receipt; the enclave's own boot takes seconds. */
const READY_MS = 3 * 60_000
/** Its close ends the enclave's own group first, which gets 5 s of its own. */
const GRACE_MS = 15_000
/** With a block every few seconds, a registration reaches the tree an S1 anchor proves in within a handful of blocks. */
const IN_TREE_MS = 5 * 60_000
const IN_TREE_POLL_MS = 2_000

/** A running stand-in: its framed host's loopback port and its enclave's signing address. */
export type StandIn = { port: number; address: Address }

/** The part's stack, the owner its port rows go under, the L2 deployer that builds blocks, and the teardown. */
export type StandInRun = { manifestPath: string; runId: string; l2Secret: Hex; cleanup: CleanupStack }

/** `--signer` naming `signer`'s framed host. */
export const signerFlag = (signer: Pick<StandIn, "port">): string[] => ["--signer", `127.0.0.1:${signer.port}`]

const tail = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").slice(-20).join("\n") : "")

/** What the script wrote to `ready`, once it has: it writes only after the registration's receipt. */
function readyOf(ready: string): StandIn {
	const r = JSON.parse(readFileSync(ready, "utf8")) as { port?: unknown; address?: unknown }
	if (!Number.isInteger(r.port) || typeof r.address !== "string" || !isAddress(r.address))
		throw new Error(`the stand-in wrote ${JSON.stringify(r)} to ${ready}`)
	return { port: r.port as number, address: getAddress(r.address) }
}

/** Stand-in `n`'s process, closed with `o.cleanup`, once it reports its key registered on `teeRegistry`. */
async function started(s: Scratch, n: number, o: StandInRun, teeRegistry: Address): Promise<StandIn> {
	const d = loadScratch(s)
	const dir = dirname(s.file)
	const ready = join(dir, `stand-in-${n}.json`)
	const log = join(dir, `stand-in-${n}.log`)
	const args = [
		...["--l1-rpc", d.network.l1Rpc, "--aztec-node", d.network.aztecNode, "--tee-registry", teeRegistry],
		// Its own owner: `close` releases every row of the owner it was given.
		...["--run-id", `${o.runId}-signer-${n}`, "--account", String(REGISTRANT_INDEX), "--ready", ready],
	]
	const child = spawnOwned(process.execPath, [SCRIPT, ...args], log, process.env, { graceMs: GRACE_MS })
	// The cleanup stack collects what a step throws, so a group that outlives SIGKILL fails the rehearsal's teardown.
	o.cleanup.push(async () => {
		if (!(await killGroup(child, GRACE_MS))) throw new Error(`stand-in ${n}'s process group survived SIGKILL; see ${log}`)
	})
	const t0 = Date.now()
	while (!existsSync(ready)) {
		if (child.hasExited()) throw new Error(`stand-in ${n} ended (${child.exitReason()}) before it registered:\n${tail(log)}`)
		if (Date.now() - t0 > READY_MS) throw new Error(`stand-in ${n} did not register within ${READY_MS} ms:\n${tail(log)}`)
		await sleep(500)
	}
	return readyOf(ready)
}

/**
 * Stand-in `n`, registered on the registry `s`'s portal takes, once the canary's own signer check passes on it: its key
 * on the stack's local pin and its registration in the L2 tree at an S1 anchor behind the tip. An idle stack builds no
 * block for that registration, so the L2 deployer builds them until then. It closes with `o.cleanup`.
 * @throws Error when the stand-in cannot start or register; GuardError `enclave` when the check does not pass in time
 */
export async function standIn(s: Scratch, n: number, o: StandInRun): Promise<StandIn> {
	const d = loadScratch(s)
	const l1 = createPublicClient({ transport: http(d.network.l1Rpc), ccipRead: false }) as PublicClient
	const manifest = await pinnedManifest({ kind: "rehearse", manifest: o.manifestPath }, l1, d, toStackManifest(d), undefined)
	const signer = await started(s, n, o, manifest.bridge.teeRegistry)
	const node = createAztecNodeClient(d.network.aztecNode)
	const log = (line: string) => s.log(`[${s.tag}] stand-in ${n}: ${line}`)
	const checked = await withL2Blocks(s, o.l2Secret, () =>
		checkedSigner({
			transport: framedSigner(signer.port),
			manifest,
			l1,
			node,
			live: false,
			log,
			budgetMs: IN_TREE_MS,
			pollMs: IN_TREE_POLL_MS,
		}),
	)
	if (!isAddressEqual(checked.address, signer.address))
		throw new Error(`stand-in ${n} attests ${checked.address}, it registered ${signer.address}`)
	log(`${signer.address} registered on ${manifest.bridge.teeRegistry}, its key in the L2 tree`)
	return signer
}
