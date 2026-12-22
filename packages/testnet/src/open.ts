/**
 * What `open` reads of the guardian before it signs, and the one open it then sends: signed at the nonce
 * its balance was read with, capped at its gas estimate and the fees pp-env's `l1FeesPerGas` prices under
 * its chain's operational cap.
 */
import { PORTAL_FACTORY_ABI } from "@pp/bridge-core"
import { type GuardianWallet, type OpenCaps, openDeployedEntries } from "@pp/bridge-core/deploy"
import { FeeCapError, l1FeesPerGas } from "@pp/pp-env/l1-fees"
import { type Address, formatEther, formatGwei, type Hash, type PublicClient } from "viem"
import { GuardError } from "./errors"
import { PAUSE_CEILING_WEI, pauseHeadroomShort } from "./funding"

/** Sends the guardian must be able to pay for before an open: the open and three pauses. */
const SENDS = 4n

/** The read endpoint, and the send endpoint when it is another. */
export type OpenReaders = { l1: PublicClient; send?: PublicClient }

/**
 * The guardian's nonce and balance at one block, once the read and the send endpoint both count exactly
 * that nonce pending: none past it, since the balance does not show what one will spend, and none short of
 * it; and once the read endpoint counts that nonce at its finalized block's hash too. Then the open's caps, once
 * that balance covers them and a replacement pause after the most this open can cost, priced under `cap`.
 * @throws GuardError `gas`, also when the price with its headroom passes `cap`
 */
export async function fundedOpen(r: OpenReaders, address: Address, factory: Address, cap: bigint): Promise<OpenCaps & { nonce: number }> {
	const [{ number: blockNumber }, { number: finalBlock, hash: finalHash }] = await Promise.all([
		r.l1.getBlock({ blockTag: "latest" }),
		r.l1.getBlock({ blockTag: "finalized" }),
	])
	const [nonce, balance, final, ...pending] = await Promise.all([
		r.l1.getTransactionCount({ address, blockNumber }),
		r.l1.getBalance({ address, blockNumber }),
		// By hash, canonical only: a backend still on a discarded fork answers another block for that number.
		r.l1.getTransactionCount({ address, blockHash: finalHash, requireCanonical: true }),
		...[r.l1, ...(r.send ? [r.send] : [])].map((c) => c.getTransactionCount({ address, blockTag: "pending" })),
	])
	const ahead = Math.max(...pending) - nonce
	if (ahead > 0)
		throw new GuardError(
			"gas",
			`the guardian has ${ahead} unmined transactions from nonce ${nonce} at block ${blockNumber}; let them land, then run open again`,
		)
	// A count below the nonce means the endpoints disagree; signed at a nonce the send endpoint has not
	// reached, the open would wait there and could land after a later pause.
	const behind = Math.min(...pending)
	if (behind < nonce)
		throw new GuardError(
			"gas",
			`the read endpoint has the guardian at nonce ${nonce} at block ${blockNumber}, an endpoint counts ${behind} pending; they must agree, run open again`,
		)
	// Above a transaction a reorg can still drop, the open could outlive a pause that later takes that lower
	// nonce and becomes final. A finalized count past the checked one means the reads disagree.
	if (final < nonce)
		throw new GuardError(
			"gas",
			`the guardian's transactions from nonce ${final} are not final at block ${finalBlock}; run open again once they are`,
		)
	if (final > nonce)
		throw new GuardError(
			"gas",
			`the read endpoint has the guardian at nonce ${nonce} at block ${blockNumber}, ${final} at finalized block ${finalBlock}; they must agree, run open again`,
		)
	const [gas, fees] = await Promise.all([
		r.l1.estimateContractGas({
			address: factory,
			abi: PORTAL_FACTORY_ABI,
			functionName: "setEntriesPaused",
			args: [false],
			account: address,
		}),
		l1FeesPerGas(r.l1, cap).catch((e: unknown) => {
			throw e instanceof FeeCapError ? new GuardError("gas", `${e.message}; wait for it to fall, then run open again`) : e
		}),
	])
	const caps = { gas, ...fees }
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

type Open = typeof openDeployedEntries

/**
 * Opens entries through `open` (bridge-core's) once {@link fundedOpen} passes under `cap`, at the nonce and caps it read.
 * @throws GuardError `gas` with nothing signed, as {@link fundedOpen} does
 */
export async function openFunded(
	ctx: Parameters<Open>[0],
	readers: OpenReaders,
	guardian: GuardianWallet,
	factory: Address,
	cap: bigint,
	o: Omit<NonNullable<Parameters<Open>[2]>, "caps" | "nonce">,
	open: Open = openDeployedEntries,
): Promise<Hash> {
	const { nonce, ...caps } = await fundedOpen(readers, guardian.account.address, factory, cap)
	return open(ctx, guardian, { ...o, caps, nonce })
}
