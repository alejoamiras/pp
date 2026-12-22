// fund <deployment file> [--quote] [--max-top-ups <eth>] [--rehearse-fork <url>]
// Tops each address in `expected` up to the summed gas budgets of its roles at twice today's fee, from
// the L1 deployer, the one address the owner funds; the pool deployer only while the file has no pool or bridge.
// Every balance is read at one block, which must hold every transaction of the deployer's either endpoint
// knows; else the run is refused, to be run again. `--quote` loads no key and sends nothing: it prints what
// the deployer must hold, the top-ups' own gas included, and whether the plan fits the run's limits: at
// most 0.8 ETH spent on top-ups and their gas, or the lower `--max-top-ups`, and at least 1.0 ETH kept
// (FUNDING_LIMITS). A live run refuses a plan that does not, before reading its key, and checks the
// deployer's live balance against them again before each send. A fork run funds fresh keys from the
// fork's own ETH, so the limits only show in its quote. Each top-up carries the gas limit and fee caps it
// was checked at, and the nonce the snapshot gives it, so a transaction that lands after the snapshot makes
// it fail rather than repeat. None is signed while the next block's base fee, as the latest block implies
// it, is above those caps; a fee that rises after that check can still leave a top-up waiting, at its caps.
import { createPublicClient } from "viem"
import { l1AddressOf } from "../accounts"
import { topUpLimitOf } from "../funding"
import { GuardError, readKeys } from "../guards"
import { RUN_KEYS } from "../keys"
import { cliArgs, guarded, main } from "./common"
import { fundRun } from "./fund-run"
import { l1Read, sendRpcOf } from "./wallet"

await main(async () => {
	const { file, mode, values, rest } = cliArgs(process.argv.slice(2), { quote: { type: "boolean" }, "max-top-ups": { type: "string" } })
	// A limit typed without its flag would otherwise leave the run at the 0.8 ETH default.
	if (rest.length > 0) throw new GuardError("argv", "fund takes the deployment file as its only positional argument")
	if (mode.kind === "rehearse")
		throw new GuardError("argv", "the local stack's anvil accounts are funded; fund runs live or on a Sepolia fork")
	const topUpLimit = topUpLimitOf(values["max-top-ups"])
	const { d, l1 } = await guarded(file, mode, ["expected"], false)
	const send = createPublicClient({ transport: l1Read(sendRpcOf(d)), ccipRead: false })
	const loadKey = () => readKeys(RUN_KEYS.fund, mode, { env: process.env }, l1AddressOf).L1_DEPLOYER_KEY as `0x${string}`
	await fundRun(d, mode, { quote: values.quote === true, topUpLimit }, { l1, send }, loadKey)
	return 0
})
