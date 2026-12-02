// open <deployment file> --factory <address>
// Opens entries with the guardian's own key once checkBeforeOpen passes on the file's expectations, and
// only while the guardian has no unmined transaction on either endpoint and holds gas for this open and
// three pauses at twice today's fee estimate and, after the most this open can cost, for a replacement
// pause through a 9 gwei estimate, so a fee rise to there cannot leave entries open. The open is signed at
// the nonce its balance was read with, capped at its gas estimate and twice the fee estimate.
import { type GuardianWallet, type OpenCaps, openDeployedEntries } from "@pp/bridge-core/deploy"
import { PORTAL_FACTORY_ABI, PUBLIC_CHAIN_TIMING } from "@pp/bridge-core"
import { type Address, createPublicClient, formatEther, formatGwei, isAddress, isAddressEqual, type PublicClient } from "viem"
import { PAUSE_CEILING_WEI, pauseHeadroomShort } from "../funding"
import { GuardError, readKeys } from "../guards"
import { RUN_KEYS } from "../keys"
import { checkOperator } from "../operator"
import type { TestnetDeployment } from "../schema"
import { journalTo } from "@pp/pp-env/send-log"
import { cliArgs, guarded, main, report, sendLogPath } from "./common"
import { openContextOf } from "./context"
import { l1AddressOf } from "../accounts"
import { l1Read, l1Wallet, sendRpcOf } from "./wallet"

/** Sends the guardian must be able to pay for before an open: the open and three pauses. */
const SENDS = 4n

/**
 * The guardian's nonce and balance at one block, with no transaction of its pending past that nonce on the
 * read or the send endpoint, since the balance does not show what one will spend; then the open's caps,
 * once that balance covers them as the header says.
 * @throws GuardError `gas`
 */
async function fundedOpen(
	d: TestnetDeployment,
	l1: PublicClient,
	address: Address,
	factory: Address,
): Promise<OpenCaps & { nonce: number }> {
	const send = sendRpcOf(d)
	const readers = send === d.network.l1Rpc ? [l1] : [l1, createPublicClient({ transport: l1Read(send), ccipRead: false })]
	const { number: blockNumber } = await l1.getBlock({ blockTag: "latest" })
	const [nonce, balance, ...pending] = await Promise.all([
		l1.getTransactionCount({ address, blockNumber }),
		l1.getBalance({ address, blockNumber }),
		...readers.map((r) => r.getTransactionCount({ address, blockTag: "pending" })),
	])
	const ahead = Math.max(...pending) - nonce
	if (ahead > 0)
		throw new GuardError(
			"gas",
			`the guardian has ${ahead} unmined transactions from nonce ${nonce} at block ${blockNumber}; let them land, then run open again`,
		)
	const [gas, fees] = await Promise.all([
		l1.estimateContractGas({
			address: factory,
			abi: PORTAL_FACTORY_ABI,
			functionName: "setEntriesPaused",
			args: [false],
			account: address,
		}),
		l1.estimateFeesPerGas(),
	])
	const caps = { gas, maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas * 2n }
	const need = SENDS * gas * caps.maxFeePerGas
	if (balance < need)
		throw new GuardError("gas", `the guardian holds ${formatEther(balance)} ETH, an open and three pauses need ${formatEther(need)}`)
	const openMax = gas * caps.maxFeePerGas
	const short = pauseHeadroomShort(balance - openMax)
	if (short > 0n)
		throw new GuardError(
			"gas",
			`the guardian holds ${formatEther(balance)} ETH, ${formatEther(short)} ETH short of a replacement pause through a ${formatGwei(PAUSE_CEILING_WEI)} gwei estimate after this open's most of ${formatEther(openMax)} ETH`,
		)
	return { ...caps, nonce }
}

await main(async () => {
	const { file, mode, values } = cliArgs(process.argv.slice(2), { factory: { type: "string" } })
	const { d, l1, node } = await guarded(file, mode, ["expected", "pool", "bridge"], true)
	await checkOperator(l1, d)
	const factory = values.factory as string | undefined
	if (!factory || !isAddress(factory) || !isAddressEqual(factory, d.bridge.factory))
		throw new GuardError("factory", `--factory must be the file's factory ${d.bridge.factory}`)
	const { GUARDIAN_KEY } = readKeys(RUN_KEYS.open, mode, { env: process.env }, l1AddressOf)
	const guardian = l1Wallet(d, GUARDIAN_KEY as `0x${string}`, "guardian", d.expected.guardian, journalTo(sendLogPath(d, "open", mode)))
	const { nonce, ...caps } = await fundedOpen(d, l1, guardian.account.address, d.bridge.factory)
	const hash = await openDeployedEntries(openContextOf(d, l1, node), guardian as unknown as GuardianWallet, {
		caps,
		nonce,
		timing: PUBLIC_CHAIN_TIMING,
		onSigned: (s) => report("open-signed", { factory, nonce: s.nonce, hash: s.hash }),
	})
	report("opened", { factory, hash })
	return 0
})
