// fund-sponsor <deployment file> --to <sponsor | L2 address> [--mints <n> [--many]] [--pay sponsor|sender]
//   [--quote] [--deposit-only] [--new] [--fee-asset-handler <address>]
// Credits an L2 address with Fee Juice: mints the fee asset from the rollup's handler to the L1 deployer
// (only what it lacks of the amount), approves the Fee Juice portal once, deposits to the recipient, waits
// for the message and claims it from the L2 deployer, paid by the SponsoredFPC, or under `--pay sender` by
// the L2 deployer: a claim to the deployer pays for itself, any other is paid from its Fee Juice. Every contract comes from a
// getter: the portal from the rollup, the asset from the portal, the handler from the node, each checked
// against the others. The claim secret is journaled, with the nonce the deposit takes, before the deposit is
// sent, and one run at a time holds the journal: a rerun finishes the journal's top-up, never deposits for one
// already on chain, and sends nothing once the node shows its claim consumed at a checkpoint; `--new` starts
// another only once the node shows it finalized, and argv naming another top-up without it is refused. The
// journal is one per chain, portal and deployer. Before the first deposit the payer must be able to pay for
// the claim: the SponsoredFPC must pay for a simulated transaction from the L2 deployer, or the deployer must
// hold one claim's fee limit (two, less the amount, for a claim that pays for itself, so the next can be
// paid from its balance); a deposit-only run off a fork checks only that the sponsor holds some Fee Juice,
// not enough for the claim. `--quote` loads no key and sends nothing. A fork has no node: it runs `--deposit-only`, naming the handler with
// `--fee-asset-handler`.
import { ProtocolContractAddress } from "@aztec-labs/aztec.js/protocol"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { sponsoredFpcAddress } from "@pp/bridge-core"
import { journalTo } from "@pp/pp-env/send-log"
import { createPublicClient, type Hex, isAddress, type PublicClient } from "viem"
import { l1AddressOf } from "../accounts"
import { GuardError, type Mode, readKeys } from "../guards"
import { RUN_KEYS } from "../keys"
import { remember } from "../redact"
import {
	archiveJournal,
	type FeeContracts,
	feeContracts,
	type JournalBinding,
	journalPath,
	mintCount,
	nodeFeeAddresses,
	readJournal,
	recipientOf,
	withJournalLock,
	writeJournal,
} from "../sponsor"
import { assertL2Deployer, assertSponsorFunded, balancesOf, feeReads, l1Io, l2Io, type Payer } from "../sponsor-io"
import { mintsFor, type TopUpIo, topUp } from "../sponsor-run"
import { cliArgs, type Guarded, guarded, main, report, runRoot, sendLogPath } from "./common"
import { l1Read, l1Sender, sendRpcOf } from "./wallet"

const OPTIONS = {
	to: { type: "string" },
	mints: { type: "string" },
	many: { type: "boolean" },
	quote: { type: "boolean" },
	"deposit-only": { type: "boolean" },
	new: { type: "boolean" },
	pay: { type: "string" },
	"fee-asset-handler": { type: "string" },
} as const

type Values = ReturnType<typeof cliArgs<typeof OPTIONS>>["values"]

/** Argv's top-up, checked before any file or network read. */
function requestOf(values: Values, mode: Mode) {
	const mints = mintCount(values.mints, values.many === true)
	const depositOnly = values["deposit-only"] === true
	const handler = values["fee-asset-handler"]
	const fork = mode.kind === "rehearse-fork"
	if (fork && !depositOnly) throw new GuardError("argv", "a fork has no Aztec node to claim on: add --deposit-only")
	if (handler !== undefined && (!fork || !isAddress(handler, { strict: false })))
		throw new GuardError("argv", "--fee-asset-handler names an address, on a fork only; elsewhere the node names the handler")
	const pay = values.pay ?? "sponsor"
	if (pay !== "sponsor" && pay !== "sender") throw new GuardError("argv", `--pay is sponsor or sender, not ${pay}`)
	if (pay === "sender" && depositOnly)
		throw new GuardError("argv", "--pay sender names who pays for the claim, and --deposit-only makes none")
	return { mints, depositOnly, handler: handler as `0x${string}` | undefined, fresh: values.new === true, pay: pay as Payer }
}

/** The fee contracts, from the rollup and, where there is one, the node. */
async function contractsOf(g: Guarded<"expected">, handler: `0x${string}` | undefined): Promise<FeeContracts> {
	const info = g.node ? await g.node.getNodeInfo() : undefined
	const nodeFee = info ? nodeFeeAddresses(info.l1ContractAddresses) : undefined
	return feeContracts(g.l1, g.d.network, ProtocolContractAddress.FeeJuice.toString() as Hex, nodeFee, handler)
}

/** The binding's journal under the run root; every secret it reads or writes is scrubbed from this process's output. */
function journalIo(mode: Mode, bind: JournalBinding): TopUpIo["journal"] & { path: string } {
	const path = journalPath(runRoot(mode), mode.kind === "live" ? "fund-sponsor" : `fund-sponsor-${mode.kind}`, bind)
	return {
		path,
		read: () => {
			const j = readJournal(path)
			if (j) remember([j.secret])
			return j
		},
		write: (j) => {
			remember([j.secret])
			writeJournal(path, j)
		},
		archive: (tag) => archiveJournal(path, `${tag}-${Date.now()}`),
	}
}

/** What the run would do from here, read without a key. */
async function quote(
	l1: PublicClient,
	c: FeeContracts,
	journal: TopUpIo["journal"],
	deployer: `0x${string}`,
	req: { to: Hex; mints: number; pay: Payer },
) {
	const { to, mints, pay } = req
	const amount = BigInt(mints) * c.mintAmount
	const j = journal.read()
	const io = feeReads(l1, c, deployer)
	const [balance, allowance] = await Promise.all([io.feeBalance(), io.allowance()])
	const step = !j ? "fresh" : j.claim?.landed ? "claimed" : j.deposit ? "deposited" : "prepared"
	report("sponsor-quote", {
		to,
		mints,
		pay,
		mintAmount: c.mintAmount,
		amount,
		portal: c.portal,
		fee: c.fee,
		handler: c.handler,
		deployerFee: balance,
		mintsToSend: step === "fresh" ? mintsFor(amount, balance, c.mintAmount) : 0,
		approveNeeded: step === "fresh" && allowance < amount,
		journal: step,
	})
}

await main(async () => {
	const { file, mode, values, rest } = cliArgs(process.argv.slice(2), OPTIONS)
	if (rest.length > 0) throw new GuardError("argv", "fund-sponsor takes the deployment file as its only positional argument")
	const req = requestOf(values, mode)
	// Off a fork the node is the handler's only source, so a deposit-only run reads it too.
	const g = await guarded(file, mode, req.depositOnly ? ["expected"] : ["expected", "bridge"], mode.kind !== "rehearse-fork")
	const { d, l1 } = g
	const to = await recipientOf(values.to, d.network.fpc as Hex, async () => (await sponsoredFpcAddress()).toString())
	const c = await contractsOf(g, req.handler)
	const deployer = d.expected.l1Deployer
	const node = g.node as unknown as AztecNode | undefined
	const balances = () => balancesOf(l1, c, deployer, to, node)
	const bind = { chainId: await l1.getChainId(), portal: c.portal, deployer }
	const journal = journalIo(mode, bind)
	report("balances-before", await balances())
	await quote(l1, c, journal, deployer, { to, mints: req.mints, pay: req.pay })
	if (values.quote) return 0
	// The claim this run leaves to a later one is the sponsor's to pay.
	if (req.depositOnly && node) await assertSponsorFunded(node)
	return withJournalLock(journal.path, async () => {
		const keys = readKeys(
			req.depositOnly ? RUN_KEYS["fund-sponsor-deposit"] : RUN_KEYS["fund-sponsor"],
			mode,
			{ env: process.env },
			l1AddressOf,
		)
		const l2Secret = keys.L2_DEPLOYER_SECRET as Hex | undefined
		if (l2Secret) await assertL2Deployer(l2Secret, d.expected.l2Deployer as Hex)
		const sender = l1Sender(d, keys.L1_DEPLOYER_KEY as Hex, "L1 deployer", deployer, journalTo(sendLogPath(d, "fund-sponsor", mode)))
		const send = createPublicClient({ transport: l1Read(sendRpcOf(d)), ccipRead: false }) as PublicClient
		const l2 = !req.depositOnly && node && l2Secret && d.bridge ? l2Io({ ...d, bridge: d.bridge }, node, l2Secret, req.pay) : undefined
		try {
			const io: TopUpIo = { ...l1Io({ l1, send, sender, deployer, c }), journal, report, ...(l2 && { l2: l2.io }) }
			return await topUp(io, { to, mints: req.mints, mintAmount: c.mintAmount, fresh: req.fresh, bind })
		} finally {
			sender.path.close()
			await l2?.stop()
			// A failed read here must not replace the run's own outcome.
			await balances().then(
				(b) => report("balances-after", b),
				(e: unknown) => report("balances-after-unread", { reason: e instanceof Error ? e.name : "Error" }),
			)
		}
	})
})
