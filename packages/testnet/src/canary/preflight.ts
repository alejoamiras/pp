/**
 * Everything the canary checks before any key is read and before its first send: the enclave behind `--signer` (its
 * key on the file's pin, its registration in the L2 tree) and, for a run, the bot's signed record (served, signed by
 * the file's ASP key, fresh with margin). A refusal here sends nothing.
 */
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { bridgeNode } from "@pp/bridge-core"
import { rollupEndpointsOf } from "@pp/bridge-core/generation-bindings"
import { SignerUnreachable } from "@pp/bridge-core/policy-signer"
import {
	type AspRecordTrust,
	type SignedAspLists,
	type ValidityLink,
	validityLinkOf,
	verifiedAspRecord,
} from "@pp/bridge-core/validity-request"
import { type Hex, isAddressEqual, type PublicClient } from "viem"
import { GuardError, type Mode } from "../guards"
import { toStackManifest } from "../manifest"
import type { CanaryReport } from "../report"
import { fittingRecord, latestAspRecord, screenedTrustOf } from "./asp"
import type { Full } from "./context"
import type { SettleTarget } from "./cosign-checks"
import { framedSigner } from "./framed"
import { capped } from "./deadline"
import { type CheckedSigner, checkedSigner, pinnedManifest, REGISTRATION_BUDGET_MS } from "./signer"

/** How long the preflight waits out a record only ahead of the tip or stale: the bot signs every 5 min. */
const RECORD_FIT_MS = 6 * 60_000
const RECORD_POLL_MS = 10_000

type Checked = { d: Full; l1: PublicClient; node: AztecNode }

/** The co-signing half every canary command needs: the pinned manifest, the checked signer, and the settle target. */
export type Cosigning = {
	manifest: Awaited<ReturnType<typeof pinnedManifest>>
	signer: CheckedSigner
	target: SettleTarget
}

/**
 * The enclave behind loopback `port`, checked as {@link checkedSigner} checks it against the generation's pin, and what
 * each settle is checked against. Records the signer, the registry and the pin's PCR0 hash in the report.
 * @throws GuardError `enclave`, also when no enclave answers on `port`
 */
export async function cosigning(
	g: Checked,
	mode: Mode,
	measured: Hex | undefined,
	port: number,
	r: CanaryReport,
	log: (l: string) => void,
	until?: number,
): Promise<Cosigning> {
	const manifest = await pinnedManifest(mode, g.l1, g.d, toStackManifest(g.d), measured)
	const transport = framedSigner(port)
	const live = mode.kind !== "rehearse"
	const budgetMs = capped(until, REGISTRATION_BUDGET_MS)
	const signer = await checkedSigner({ transport, manifest, l1: g.l1, node: g.node, live, log, budgetMs }).catch((e: unknown) => {
		if (e instanceof SignerUnreachable) throw new GuardError("enclave", `no enclave answers on 127.0.0.1:${port}`)
		throw e
	})
	r.set("signer", signer.address)
	r.set("teeRegistry", signer.pin.teeRegistry)
	r.set("pcr0Hash", signer.pin.pcr0Hash)
	const { rollup, rollupVersion } = await rollupEndpointsOf(g.node)
	const target: SettleTarget = {
		portal: g.d.bridge.portal,
		asset: g.d.pool.asset,
		hub: g.d.bridge.hub as Hex,
		rollup,
		teeRegistry: signer.pin.teeRegistry,
		rollupVersion,
		chainId: g.d.network.l1ChainId,
		cosigner: signer.address,
	}
	return { manifest, signer, target }
}

/**
 * The validity link every request carries, and the ASP trust a screened request is checked under, once the bot serves
 * a record signed by the file's ASP key that is fresh with margin at the node's tip. A record only ahead of the tip or
 * stale is waited out for `RECORD_FIT_MS`, capped by `--until`.
 * @throws GuardError `bot` naming what the bot does not serve
 */
export async function screenable(
	g: Checked,
	c: Cosigning,
	botUrl: string,
	log: (line: string) => void,
	until?: number,
): Promise<{ link: ValidityLink; aspTrust: AspRecordTrust }> {
	const { rollupVersion } = await rollupEndpointsOf(g.node)
	const link = await validityLinkOf({ manifest: c.manifest, rollupVersion, reader: g.l1, node: bridgeNode(g.d.network.aztecNode) })
	const aspTrust = screenedTrustOf(link)
	const fileSigner = g.d.expected.aspSigner
	if (!fileSigner || !isAddressEqual(fileSigner, aspTrust.signer))
		throw new GuardError("bot", `the ASP registry takes records signed by ${aspTrust.signer}, the file expects ${fileSigner ?? "none"}`)
	const io = {
		record: () => latestAspRecord(botUrl),
		tipTime: async () => (await g.node.getBlockData("latest"))?.header.globalVariables.timestamp,
		verify: (x: SignedAspLists, anchorTime: bigint) => void verifiedAspRecord(x, aspTrust, anchorTime),
	}
	const deadline = Date.now() + capped(until, RECORD_FIT_MS)
	await fittingRecord(io, aspTrust, { deadline, pollMs: RECORD_POLL_MS, log })
	return { link, aspTrust }
}
