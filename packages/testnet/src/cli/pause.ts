// pause <deployment file> --factory <address> [--nonce <n> [--replace --pending <hash>]] [--estimate-ceiling-gwei <n>]
// Pauses the factory's entries and exits 0 only once the pause is final. Its guards are the chain id of both
// pinned L1 URLs, the factory and the guardian's address alone: no build, node or other endpoint check can block it.
// Before each signature it refuses, exit 2, a pause that could not land or that the guardian could not pay for
// (`../pause-fees`).
import { type GuardianL1, type GuardianWallet, PauseError, PauseRefusedError, pauseEntries } from "@pp/bridge-core/deploy"
import { PUBLIC_CHAIN_TIMING } from "@pp/bridge-core"
import { l1Quote } from "@pp/pp-env/l1-fees"
import { type Address, formatGwei, isAddress, isAddressEqual } from "viem"
import { l1AddressOf } from "../accounts"
import { assertForkNode, assertL1Chain, assertTransport, GuardError, readKeys } from "../guards"
import { PAUSE_LIVE_GAS } from "../funding"
import { estimateCeiling, pauseCheck, signedLimits } from "../pause-fees"
import { RUN_KEYS } from "../keys"
import { PINNED_URLS } from "../network"
import { pendingToReplace, replaceArgs, type TxReader } from "../pending"
import { requireSections, type TestnetDeployment } from "../schema"
import { journalTo } from "@pp/pp-env/send-log"
import { assertSendChain, cliArgs, clientsOf, loadDeployment, main, report, sendLogPath } from "./common"
import { l1Readers, l1Wallet, type Pricing } from "./wallet"

/**
 * The file's endpoint, then, live, every other pinned L1 URL, with redirects refused: a backend may not
 * have seen the pending transaction.
 */
function readersOf(d: TestnetDeployment, l1: TxReader, live: boolean): TxReader[] {
	const others = live ? PINNED_URLS.l1Rpc.filter((u) => u !== d.network.l1Rpc) : []
	return [l1, ...l1Readers(others)]
}

await main(async () => {
	const { file, mode, values } = cliArgs(process.argv.slice(2), {
		factory: { type: "string" },
		nonce: { type: "string" },
		replace: { type: "boolean" },
		pending: { type: "string" },
		"estimate-ceiling-gwei": { type: "string" },
	})
	const d = requireSections(loadDeployment(file), ["bridge", "expected"])
	assertTransport(d, mode, false)
	const ceiling = estimateCeiling(values["estimate-ceiling-gwei"] as string | undefined)
	// A safety pause is not refused at the operational cap: its estimate is held to the estimate ceiling, before
	// pauseEntries' own factor, and the check before signing keeps out only a pause that could not land.
	const pricing: Pricing = { cap: ceiling, over: "clamp" }
	const { l1 } = clientsOf(d, pricing)
	await assertL1Chain(l1, mode)
	await assertForkNode(l1, mode)
	await assertSendChain(d, mode)
	const factory = values.factory as string | undefined
	if (!factory || !isAddress(factory) || !isAddressEqual(factory, d.bridge.factory))
		throw new GuardError("factory", `--factory must be the file's factory ${d.bridge.factory}`)
	const { nonce, pending } = replaceArgs(values as { nonce?: string; replace?: boolean; pending?: string })
	const replace =
		pending === undefined || nonce === undefined
			? undefined
			: await pendingToReplace({
					readers: readersOf(d, l1, mode.kind === "live"),
					hash: pending,
					guardian: d.expected.guardian,
					nonce,
					chainId: d.network.l1ChainId,
				})
	const { GUARDIAN_KEY } = readKeys(RUN_KEYS.pause, mode, { env: process.env }, l1AddressOf)
	const journal = journalTo(sendLogPath(d, "pause", mode))
	const guardian = l1Wallet(d, GUARDIAN_KEY as `0x${string}`, "guardian", d.expected.guardian, journal, pricing)
	const limits = signedLimits(ceiling)
	report("pause-limits", {
		estimateCeilingGwei: formatGwei(ceiling),
		plainMaxGwei: formatGwei(limits.plain),
		replacementMaxGwei: formatGwei(limits.replacement),
	})
	const beforeSign = pauseCheck({
		ceiling,
		// Read when the check runs, after the estimate and the prepare: a block in between moves the next base fee.
		quote: () => l1Quote(l1, ceiling, "clamp"),
		balance: () => l1.getBalance({ address: d.expected.guardian as Address, blockTag: "latest" }),
	})
	try {
		const r = await pauseEntries(
			{ chainId: d.network.l1ChainId, l1: l1 as unknown as GuardianL1, factory: factory as Address },
			guardian as unknown as GuardianWallet,
			{
				...(nonce === undefined ? {} : { nonce }),
				...(replace ? { replace } : {}),
				timing: PUBLIC_CHAIN_TIMING,
				beforeSign,
				// The funding's own figure for a pause that writes the slot afresh, which an estimate on paused entries misses.
				minGas: PAUSE_LIVE_GAS,
				onSigned: (s) => report("pause-signed", { factory, estimateCeilingGwei: formatGwei(ceiling), ...s }),
			},
		)
		report("paused", { factory, nonce: r.nonce, hash: r.hash, wasPaused: r.wasPaused })
		return 0
	} catch (e) {
		if (e instanceof PauseRefusedError) throw new GuardError("fees", e.message)
		if (!(e instanceof PauseError)) throw e
		report("pause-failed", failedLine(factory, e))
		return 1
	}
})

/** The `pause-failed` line: what the owner acts on, and, for a run that gave up, every hash it signed. */
function failedLine(factory: string, e: PauseError): Record<string, string | number> {
	return {
		factory,
		code: e.code,
		nonce: e.nonce,
		...(e.hash ? { hash: e.hash } : {}),
		...(e.reason ? { reason: e.reason } : {}),
		...(e.signed?.length ? { signed: e.signed.join(" ") } : {}),
	}
}
