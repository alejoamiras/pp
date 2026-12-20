// The cosign-settle command's body, with the measured PCR0 as a parameter so a rehearsal can bind another image's.
import { closeSync, readFileSync } from "node:fs"
import type { Address, Hex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { l1AddressOf } from "../accounts"
import { assertRejectionThenSettle, assertSettled, parseExit, settleTx } from "../cosign-settle"
import { assertRegistryPcr0, GuardError, readKeys } from "../guards"
import { RUN_KEYS } from "../keys"
import { openLedger } from "../sepolia-spend"
import { sendAll } from "../tee-send"
import { checkedTargets, type Full } from "../tee-targets"
import { cliArgs, guarded, logLine, report } from "./common"
import { keyedSendIo, sendReads } from "./keyed-send"

const OPTIONS = { exit: { type: "string" }, ledger: { type: "string" } } as const

/**
 * The command after argv: `measured` is the PCR0 the registry must pin, enclave/measurements.json's for the CLI.
 * @throws GuardError for a refusal, Error for a failure
 */
export async function cosignSettle(argv: string[], measured: Hex, env: NodeJS.ProcessEnv): Promise<number> {
	const { file, mode, values, rest } = cliArgs(argv, OPTIONS)
	if (rest.length) throw new GuardError("argv", `unexpected arguments: ${rest.join(" ")}`)
	if (mode.kind === "rehearse") throw new GuardError("argv", "cosign-settle rehearses on a loopback anvil with --rehearse-fork")
	if (!values.exit) throw new GuardError("argv", "--exit <file> names the exit to settle")
	if (!values.ledger) throw new GuardError("argv", "--ledger <file> names the program's spend ledger; it has no default")
	closeSync(openLedger(values.ledger).fd)
	const exit = parseExit(JSON.parse(readFileSync(values.exit, "utf8")))
	const g = await guarded(file, mode, ["expected", "pool", "bridge"] as const, false)
	const l1 = sendReads(g.d)
	assertRegistryPcr0(mode, measured, measured)
	const targets = await checkedTargets(l1, g.d as Full, measured)
	const deployer = g.d.expected.l1Deployer as Address
	const { rejectedSigner } = await assertRejectionThenSettle(l1, targets, deployer, exit)
	const signer = () => privateKeyToAccount(readKeys(RUN_KEYS["cosign-settle"], mode, { env }, l1AddressOf).L1_DEPLOYER_KEY as Hex)
	const io = keyedSendIo({ d: g.d, l1 }, signer, values.ledger, "cosign-settle", logLine)
	const [receipt] = await sendAll(io, [settleTx(targets.portal, exit)])
	if (!receipt) throw new Error("the settle sent nothing")
	const { replay } = await assertSettled(l1, targets.portal, g.d.pool.asset as Address, deployer, exit, receipt, io.pollMs)
	report("cosign-settled", { tx: receipt.transactionHash, payee: exit.payee, amount: exit.amount, rejectedSigner, replay })
	return 0
}
