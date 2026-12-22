// open <deployment file> --factory <address>
// Opens entries with the guardian's own key once checkBeforeOpen passes on the file's expectations, and
// only while the read and the send endpoint both count the guardian's nonce pending, every transaction of
// the guardian's below that nonce is final, and it holds gas for this open and three pauses at its fee caps
// and, after the most this open can cost, for a replacement pause through a 9 gwei estimate, so a fee rise
// to there cannot leave entries open. The open is signed at the nonce its balance was read with, capped at
// its gas estimate and pp-env's l1FeesPerGas under its chain's operational cap.
import type { GuardianWallet } from "@pp/bridge-core/deploy"
import { PUBLIC_CHAIN_TIMING } from "@pp/bridge-core"
import { createPublicClient, isAddress, isAddressEqual } from "viem"
import { GuardError, readKeys } from "../guards"
import { openFunded } from "../open"
import { checkedTeePin } from "../tee-targets"
import { RUN_KEYS } from "../keys"
import { checkOperator } from "../operator"
import { journalTo } from "@pp/pp-env/send-log"
import { cliArgs, guarded, main, report, sendLogPath } from "./common"
import { openContextOf } from "./context"
import { l1AddressOf } from "../accounts"
import { l1Read, l1Wallet, opsPricing, sendRpcOf } from "./wallet"

await main(async () => {
	const { file, mode, values } = cliArgs(process.argv.slice(2), { factory: { type: "string" } })
	const { d, l1, node } = await guarded(file, mode, ["expected", "pool", "bridge"], true)
	await checkOperator(l1, d)
	const factory = values.factory as string | undefined
	if (!factory || !isAddress(factory) || !isAddressEqual(factory, d.bridge.factory))
		throw new GuardError("factory", `--factory must be the file's factory ${d.bridge.factory}`)
	// verify-deployment's check of the bridge's pin, repeated here so no open rests on a file whose pin is off the chain.
	await checkedTeePin(l1, d)
	const { GUARDIAN_KEY } = readKeys(RUN_KEYS.open, mode, { env: process.env }, l1AddressOf)
	const guardian = l1Wallet(d, GUARDIAN_KEY as `0x${string}`, "guardian", d.expected.guardian, journalTo(sendLogPath(d, "open", mode)))
	const send = sendRpcOf(d)
	const readers = { l1, ...(send !== d.network.l1Rpc && { send: createPublicClient({ transport: l1Read(send), ccipRead: false }) }) }
	const hash = await openFunded(
		openContextOf(d, l1, node),
		readers,
		guardian as unknown as GuardianWallet,
		d.bridge.factory,
		opsPricing(d).cap,
		{
			timing: PUBLIC_CHAIN_TIMING,
			onSigned: (s) => report("open-signed", { factory, nonce: s.nonce, hash: s.hash }),
		},
	)
	report("opened", { factory, hash })
	return 0
})
