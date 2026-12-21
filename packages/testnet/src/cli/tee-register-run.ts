// The tee-register command's body, with the measured PCR0 as a parameter so a rehearsal can bind another image's.
import { closeSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Hex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { l1AddressOf } from "../accounts"
import { assertRegistryPcr0, GuardError, readKeys } from "../guards"
import { RUN_KEYS } from "../keys"
import { openLedger } from "../sepolia-spend"
import { attestedEnclave } from "../tee-attestation"
import { assertCaBundle, assertDeadline, isRegistered, planRegistration, registeredConfirmed } from "../tee-register"
import { reconcileOnly, sendAll } from "../tee-send"
import { registrationTargets } from "../tee-targets"
import { cliArgs, guarded, logLine, report } from "./common"
import { keyedSendIo, sendReads } from "./keyed-send"

const OPTIONS = { attestation: { type: "string" }, ledger: { type: "string" } } as const

/**
 * The command after argv: `measured` is the PCR0 the registry must pin, enclave/measurements.json's for the CLI.
 * @throws GuardError for a refusal, Error for a failure
 */
export async function teeRegister(argv: string[], measured: Hex, env: NodeJS.ProcessEnv): Promise<number> {
	const { file, mode, values, rest } = cliArgs(argv, OPTIONS)
	if (rest.length) throw new GuardError("argv", `unexpected arguments: ${rest.join(" ")}`)
	if (mode.kind === "rehearse") throw new GuardError("argv", "tee-register rehearses on a loopback anvil with --rehearse-fork")
	if (!values.attestation) throw new GuardError("argv", "--attestation <dir> names the enclave's attestation.cose and rpc_result.json")
	if (!values.ledger) throw new GuardError("argv", "--ledger <file> names the program's spend ledger; it has no default")
	closeSync(openLedger(values.ledger).fd)
	const g = await guarded(file, mode, ["expected"] as const, false)
	const l1 = sendReads(g.d)
	const e = attestedEnclave(
		JSON.parse(readFileSync(join(values.attestation, "rpc_result.json"), "utf8")),
		new Uint8Array(readFileSync(join(values.attestation, "attestation.cose"))),
	)
	assertCaBundle(e)
	assertRegistryPcr0(mode, e.attestation.pcrs.PCR0, measured)
	const targets = await registrationTargets(l1, g.d, e.attestation.pcrs.PCR0)
	const t = BigInt(Math.floor(e.attestation.timestampMs / 1000))
	const signer = () => privateKeyToAccount(readKeys(RUN_KEYS["tee-register"], mode, { env }, l1AddressOf).L1_DEPLOYER_KEY as Hex)
	const io = keyedSendIo({ d: g.d, l1 }, signer, values.ledger, "tee-register", logLine)
	// Settles an earlier run's sends first, so a registration it left unconfirmed counts before anything is planned, and
	// reads the registry and the plan at one confirmed block at or past every send the ledger holds.
	const floor = await reconcileOnly(io)
	const confirmed = await registeredConfirmed(l1, targets.registry, e.tee, floor.block, io.pollMs)
	if (confirmed.registered) {
		report("tee-registered", { tee: e.tee, registry: targets.registry, sent: 0 })
		return 0
	}
	const txs = await planRegistration(l1, targets, e, confirmed.at, io.pollMs)
	assertDeadline(t, (await l1.getBlock({ blockTag: "latest" })).timestamp, txs.length, true)
	const before = (k: number, left: number, latest: { timestamp: bigint }) => assertDeadline(t, latest.timestamp, left, k === 0)
	const receipts = await sendAll({ ...io, before }, txs, { block: confirmed.block })
	const last = receipts.at(-1)
	if (!last || !(await isRegistered(l1, targets.registry, e.tee, last, io.pollMs)))
		throw new Error(`registerTee mined, yet the registry does not hold ${e.tee}`)
	report("tee-registered", {
		tee: e.tee,
		registry: targets.registry,
		sent: receipts.length,
		last: last.transactionHash,
	})
	return 0
}
