// The cosign-settle command's body, with the measured PCR0 as a parameter so a rehearsal can bind another image's.
import { closeSync, readFileSync } from "node:fs"
import { type Address, type Hex, parseAbi } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { l1AddressOf } from "../accounts"
import { assertRejectionThenSettle, parseExit, revertOf, settleData, settleTx } from "../cosign-settle"
import { assertReadsOnSendRpc, assertRegistryPcr0, GuardError, readKeys } from "../guards"
import { RUN_KEYS } from "../keys"
import { openLedger } from "../sepolia-spend"
import { sendAll } from "../tee-send"
import { checkedTargets, type Full } from "../tee-targets"
import { cliArgs, guarded, logLine, report } from "./common"
import { keyedSendIo } from "./keyed-send"

const OPTIONS = { exit: { type: "string" }, ledger: { type: "string" } } as const
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"])

/**
 * The command after argv: `measured` is the PCR0 the registry must pin, enclave/measurements.json's for the CLI.
 * @throws GuardError for a refusal, Error for a failure
 */
export async function cosignSettle(argv: string[], measured: Hex, env: NodeJS.ProcessEnv): Promise<number> {
	const { file, mode, values } = cliArgs(argv, OPTIONS)
	if (mode.kind === "rehearse") throw new GuardError("argv", "cosign-settle rehearses on a loopback anvil with --rehearse-fork")
	if (!values.exit) throw new GuardError("argv", "--exit <file> names the exit to settle")
	if (!values.ledger) throw new GuardError("argv", "--ledger <file> names the program's spend ledger; it has no default")
	closeSync(openLedger(values.ledger).fd)
	const exit = parseExit(JSON.parse(readFileSync(values.exit, "utf8")))
	const g = await guarded(file, mode, ["expected", "pool", "bridge"] as const, false)
	assertReadsOnSendRpc(g.d, mode)
	assertRegistryPcr0(mode, measured, measured)
	const targets = await checkedTargets(g.l1, g.d as Full, measured)
	const deployer = g.d.expected.l1Deployer as Address
	const { rejectedSigner } = await assertRejectionThenSettle(g.l1, targets, deployer, exit)
	const key = readKeys(RUN_KEYS["cosign-settle"], mode, { env }, l1AddressOf).L1_DEPLOYER_KEY as Hex
	const account = privateKeyToAccount(key)
	if (account.address.toLowerCase() !== deployer.toLowerCase())
		throw new GuardError("account", `the deployer key is for ${account.address}, the file expects ${deployer}`)
	const [receipt] = await sendAll(keyedSendIo(g, account, values.ledger, "cosign-settle", logLine), [settleTx(targets.portal, exit)])
	if (!receipt) throw new Error("the settle sent nothing")
	const balance = (blockNumber: bigint) =>
		g.l1.readContract({ address: g.d.pool.asset, abi: ERC20, functionName: "balanceOf", args: [exit.payee as Address], blockNumber })
	const paid = (await balance(receipt.blockNumber)) - (await balance(receipt.blockNumber - 1n))
	if (paid !== BigInt(exit.amount)) throw new Error(`the payee received ${paid}, not the exit's ${exit.amount}`)
	const replay = await revertOf(g.l1, deployer, targets.portal, settleData(exit))
	if (!replay) throw new Error("replaying the settled exit does not revert")
	report("cosign-settled", { tx: receipt.transactionHash, payee: exit.payee, amount: exit.amount, rejectedSigner, replay: replay.name })
	return 0
}
