// The tee-register command's body, with the measured PCR0 as a parameter so a rehearsal can bind another image's.
import { closeSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Hex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { l1AddressOf } from "../accounts"
import { assertReadsOnSendRpc, assertRegistryPcr0, GuardError, readKeys } from "../guards"
import { RUN_KEYS } from "../keys"
import { openLedger } from "../sepolia-spend"
import { attestedEnclave } from "../tee-attestation"
import { assertDeadline, planRegistration } from "../tee-register"
import { sendAll } from "../tee-send"
import { checkedTargets, type Full, TEE_REGISTRY_ABI } from "../tee-targets"
import { cliArgs, guarded, logLine, report } from "./common"
import { keyedSendIo } from "./keyed-send"

const OPTIONS = { attestation: { type: "string" }, ledger: { type: "string" } } as const

/**
 * The command after argv: `measured` is the PCR0 the registry must pin, enclave/measurements.json's for the CLI.
 * @throws GuardError for a refusal, Error for a failure
 */
export async function teeRegister(argv: string[], measured: Hex, env: NodeJS.ProcessEnv): Promise<number> {
	const { file, mode, values } = cliArgs(argv, OPTIONS)
	if (mode.kind === "rehearse") throw new GuardError("argv", "tee-register rehearses on a loopback anvil with --rehearse-fork")
	if (!values.attestation) throw new GuardError("argv", "--attestation <dir> names the enclave's attestation.cose and rpc_result.json")
	if (!values.ledger) throw new GuardError("argv", "--ledger <file> names the program's spend ledger; it has no default")
	closeSync(openLedger(values.ledger).fd)
	const g = await guarded(file, mode, ["expected", "pool", "bridge"] as const, false)
	assertReadsOnSendRpc(g.d, mode)
	const e = attestedEnclave(
		JSON.parse(readFileSync(join(values.attestation, "rpc_result.json"), "utf8")),
		new Uint8Array(readFileSync(join(values.attestation, "attestation.cose"))),
	)
	assertRegistryPcr0(mode, e.attestation.pcrs.PCR0, measured)
	const targets = await checkedTargets(g.l1, g.d as Full, e.attestation.pcrs.PCR0)
	const t = BigInt(Math.floor(e.attestation.timestampMs / 1000))
	assertDeadline(t, (await g.l1.getBlock({ blockTag: "latest" })).timestamp, 1, true)
	const registered = () =>
		g.l1.readContract({ address: targets.registry, abi: TEE_REGISTRY_ABI, functionName: "isTeeRegistered", args: [e.tee] })
	if (await registered()) {
		report("tee-registered", { tee: e.tee, registry: targets.registry, sent: 0 })
		return 0
	}
	const txs = await planRegistration(g.l1, targets, e)
	const key = readKeys(RUN_KEYS["tee-register"], mode, { env }, l1AddressOf).L1_DEPLOYER_KEY as Hex
	const account = privateKeyToAccount(key)
	if (account.address.toLowerCase() !== g.d.expected.l1Deployer.toLowerCase())
		throw new GuardError("account", `the deployer key is for ${account.address}, the file expects ${g.d.expected.l1Deployer}`)
	const io = keyedSendIo(g, account, values.ledger, "tee-register", logLine)
	const receipts = await sendAll({ ...io, before: (k, left, latest) => assertDeadline(t, latest.timestamp, left, k === 0) }, txs)
	if (!(await registered())) throw new Error(`registerTee mined, yet the registry does not hold ${e.tee}`)
	report("tee-registered", {
		tee: e.tee,
		registry: targets.registry,
		sent: receipts.length,
		last: receipts.at(-1)?.transactionHash ?? "",
	})
	return 0
}
