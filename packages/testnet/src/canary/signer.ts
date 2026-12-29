/**
 * The enclave the canary asks for S1s and co-signatures. It is reached on loopback only, in the enclave's own framed
 * protocol: an SSH forward to the parent instance's vsock relay, or the stand-in's host on the local stack. A relay has
 * no host archive guard in front of the enclave, so the canary asks for a co-signature only once the ticket reads ready
 * at L1's finalized block: an earlier request would fix the enclave's answer for that exit at an early checkpoint.
 */
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { PROCESSOR_PORTAL_ABI } from "@pp/bridge-core"
import { type SignerTransport, signerAddress } from "@pp/bridge-core/policy-signer"
import { parseStackManifest, type StackManifest } from "@pp/bridge-core/stack-manifest"
import { readTeePin, type TeeKey, type TeePin, teePinInputOf, teePinOf } from "@pp/bridge-core/tee-pin"
import { rollupEndpointsOf } from "@pp/bridge-core/generation-bindings"
import { registrationMessageOf, S1_ANCHOR_MARGIN } from "@pp/bridge-core/validity-request"
import { readFileSync } from "node:fs"
import { type Address, type Hex, isAddressEqual, type PublicClient } from "viem"
import { GuardError, type Mode, teeRegistryFor } from "../guards"
import type { TestnetDeployment } from "../schema"
import { sleep } from "./poll"

/** The enclave the run signs with: its transport, its signing address, and its key as the file's pin reads it. */
export type CheckedSigner = { transport: SignerTransport; address: Address; key: TeeKey; pin: TeePin }

/**
 * The manifest the canary's client and requests read, carrying the generation's enclave pin: the file's on a live run,
 * the stack manifest's on a rehearsal, whose deploy records none. Either way the portal must take that registry.
 * `measured` is a live run's measured image (`committedPcr0()`), read before any chain read; a rehearsal ignores it.
 * @throws GuardError `enclave` for a generation that binds no registry, or a portal bound to another
 */
export async function pinnedManifest(
	mode: Mode,
	l1: PublicClient,
	d: TestnetDeployment,
	m: StackManifest,
	measured: Hex | undefined,
): Promise<StackManifest & { bridge: NonNullable<StackManifest["bridge"]> & TeePin }> {
	if (!m.bridge) throw new GuardError("enclave", "the file names no bridge")
	const live = mode.kind !== "rehearse"
	if (live && !d.tee) throw new GuardError("enclave", "the generation binds no enclave registry: the canary co-signs every exit")
	const binding = await teeRegistryFor(mode, l1, d, live ? measured : undefined)
	const pin = binding.pin ?? stackPin(mode)
	const bound = await l1.readContract({ address: m.bridge.portal as Address, abi: PROCESSOR_PORTAL_ABI, functionName: "TEE_REGISTRY" })
	if (!isAddressEqual(bound, pin.teeRegistry))
		throw new GuardError("enclave", `the portal takes co-signatures from ${bound}, the file's pin names ${pin.teeRegistry}`)
	return { ...m, bridge: { ...m.bridge, ...pin } }
}

/** The pin the local stack's manifest records for its generation's registry, which a rehearsal's deploy binds too. */
function stackPin(mode: Mode): TeePin {
	if (mode.kind !== "rehearse") throw new GuardError("enclave", "only a rehearsal reads the stack's pin")
	const pin = teePinOf(parseStackManifest(JSON.parse(readFileSync(mode.manifest, "utf8"))))?.pin
	if (!pin) throw new GuardError("enclave", `the stack manifest ${mode.manifest} records no enclave pin`)
	return pin
}

/** How long the preflight waits for the key's registration to reach the L2 tree. */
export const REGISTRATION_BUDGET_MS = 20 * 60_000
const REGISTRATION_POLL_MS = 15_000

type Preflight = {
	transport: SignerTransport
	manifest: StackManifest & { bridge: TeePin }
	l1: Pick<PublicClient, "readContract">
	node: Pick<AztecNode, "getBlockNumber" | "getBlockData" | "getNodeInfo">
	live: boolean
	log(line: string): void
	budgetMs?: number
	pollMs?: number
}

/**
 * The enclave behind `p.transport`, once its key is the one the file's pin reads on L1 and its registration message is
 * in the L2 tree a spend anchored now proves it in: the tree of the block before an S1 anchor `S1_ANCHOR_MARGIN` behind
 * the tip. A live run refuses a key the local stack's allowances let through.
 * @throws GuardError `enclave` naming the cause; `SignerUnreachable` when the signer does not answer
 */
export async function checkedSigner(p: Preflight): Promise<CheckedSigner> {
	const address = await signerAddress(p.transport)
	const input = teePinInputOf(p.manifest, await rollupEndpointsOf(p.node))
	if (!input) throw new GuardError("enclave", "the manifest carries no enclave pin")
	const key = await readTeePin(input, address)
	if (!key.ok) throw new GuardError("enclave", `the file's pin refuses the signer ${address}: ${key.refusal}`)
	if (p.live && key.local) throw new GuardError("enclave", `the signer ${address} passes only the local stack's allowances`)
	const { index } = await registrationMessageOf(p.l1, input.pin.teeRegistry, address)
	await registrationInTree(p, index)
	return { transport: p.transport, address, key, pin: input.pin }
}

async function registrationInTree(p: Preflight, index: bigint): Promise<void> {
	const end = Date.now() + (p.budgetMs ?? REGISTRATION_BUDGET_MS)
	for (let logged = false; ; logged = true) {
		const tip = await p.node.getBlockNumber()
		const at = Math.max(1, tip - S1_ANCHOR_MARGIN - 1)
		const header = (await p.node.getBlockData({ number: BlockNumber(at) }))?.header
		if (header && BigInt(header.state.l1ToL2MessageTree.nextAvailableLeafIndex) > index) return
		if (Date.now() >= end)
			throw new GuardError("enclave", `the signer's registration (L1→L2 leaf ${index}) is not in the L2 tree at block ${at} in time`)
		if (!logged) p.log(`waiting for the signer's registration (L1→L2 leaf ${index}) to reach the L2 tree`)
		await sleep(p.pollMs ?? REGISTRATION_POLL_MS)
	}
}
