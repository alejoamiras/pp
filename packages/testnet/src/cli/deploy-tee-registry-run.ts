// The deploy-tee-registry command's body, with the measured PCR0 as a parameter so a rehearsal can bind another image's.
import { closeSync } from "node:fs"
import { type Address, type Hex, isAddressEqual, parseAbi, type PublicClient } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { l1AddressOf } from "../accounts"
import { deployBuildMismatch } from "../creation"
import { assertRegistryPcr0, GuardError, readKeys } from "../guards"
import { RUN_KEYS } from "../keys"
import { TEE_FIELDS, type TestnetDeployment } from "../schema"
import { type LedgerRow, openLedger } from "../sepolia-spend"
import { planTeeDeploy } from "../tee-deploy"
import { sendAll } from "../tee-send"
import { checkedRegistry } from "../tee-targets"
import { cliArgs, guarded, logLine, report, runDir, writeCandidate } from "./common"
import { keyedSendIo, sendReads } from "./keyed-send"

const OPTIONS = { ledger: { type: "string" } } as const
const RUN = "deploy-tee-registry"
const AZTEC_REGISTRY_ABI = parseAbi([
	"function getRollup(uint256 version) view returns (address)",
	"function getInbox() view returns (address)",
])

/**
 * The file's rollup and Inbox are what its Aztec registry names for its rollup version: TeeRegistry's constructor reads
 * its Inbox there, and the pin check after the deploy holds it to the file's.
 * @throws GuardError `pins`
 */
async function assertInbox(l1: Pick<PublicClient, "readContract">, n: TestnetDeployment["network"]): Promise<void> {
	const rollup = await l1.readContract({
		address: n.l1Registry,
		abi: AZTEC_REGISTRY_ABI,
		functionName: "getRollup",
		args: [BigInt(n.rollupVersion)],
	})
	if (!isAddressEqual(rollup, n.rollup))
		throw new GuardError("pins", `the Aztec registry names rollup ${rollup} for version ${n.rollupVersion}; the file names ${n.rollup}`)
	const inbox = await l1.readContract({ address: rollup, abi: AZTEC_REGISTRY_ABI, functionName: "getInbox" })
	if (!isAddressEqual(inbox, n.inbox)) throw new GuardError("pins", `rollup ${rollup} names Inbox ${inbox}; the file names ${n.inbox}`)
}

/**
 * One deploy per ledger: any row of an earlier run, landed or not, makes another the owner's call.
 * @throws GuardError `journal`
 */
function assertNoEarlierDeploy(rows: readonly LedgerRow[]): void {
	const earlier = rows.find((r) => r.run.startsWith(`${RUN}-`))
	if (earlier) throw new GuardError("journal", `the ledger holds ${earlier.run}'s ${earlier.step}: another deploy is the owner's call`)
}

/**
 * The command after argv: `measured` is the PCR0 the registry pins, enclave/measurements.json's for the CLI.
 * @throws GuardError for a refusal, Error for a failure
 */
export async function deployTeeRegistry(argv: string[], measured: Hex, env: NodeJS.ProcessEnv): Promise<number> {
	const { file, mode, values, rest } = cliArgs(argv, OPTIONS)
	if (rest.length) throw new GuardError("argv", `unexpected arguments: ${rest.join(" ")}`)
	if (mode.kind === "rehearse") throw new GuardError("argv", "deploy-tee-registry rehearses on a loopback anvil with --rehearse-fork")
	if (!values.ledger) throw new GuardError("argv", "--ledger <file> names the program's spend ledger; it has no default")
	const ledger = openLedger(values.ledger)
	closeSync(ledger.fd)
	assertNoEarlierDeploy(ledger.rows)
	const g = await guarded(file, mode, ["expected"] as const, false)
	if (g.d.bridge || g.d.tee)
		throw new GuardError("tee", "the file already names a bridge or a TEE registry; a new registry is a new file")
	const l2Recipient = g.d.expected.teeL2Recipient
	if (!l2Recipient)
		throw new GuardError("expected", "expected.teeL2Recipient names where the registry's registrations go; it has no default")
	assertRegistryPcr0(mode, measured, measured)
	const mismatch = deployBuildMismatch(mode, env)
	if (mismatch) throw new GuardError("build", `the forge build is not the committed one: ${mismatch}`)
	const l1 = sendReads(g.d)
	await assertInbox(l1, g.d.network)
	const from = g.d.expected.l1Deployer as Address
	const nonce = await l1.getTransactionCount({ address: from, blockTag: "latest" })
	const plan = planTeeDeploy({ from, nonce, pcr0: measured, network: g.d.network, l2Recipient })
	const signer = () => privateKeyToAccount(readKeys(RUN_KEYS[RUN], mode, { env }, l1AddressOf).L1_DEPLOYER_KEY as Hex)
	// The lock is what makes the ledger's rows final, so the rule is checked again once it is held.
	const io = { ...keyedSendIo({ d: g.d, l1 }, signer, values.ledger, RUN, logLine), admit: assertNoEarlierDeploy }
	const receipts = await sendAll(io, plan.txs)
	for (const [k, r] of receipts.entries()) {
		const planned = plan.txs[k]?.creates as Address
		if (!r.contractAddress || !isAddressEqual(r.contractAddress, planned))
			throw new Error(`${r.transactionHash} created ${r.contractAddress ?? "nothing"}, not the planned ${planned}`)
	}
	const { registry, certManager, nitroValidator } = plan
	const last = (receipts.at(-1) as { blockNumber: bigint }).blockNumber
	// After the sends a mismatch is a failure, not a refusal: the deploy happened, and its candidate is not written.
	await checkedRegistry(l1, g.d.network, { registry, certManager, nitroValidator }, l2Recipient, measured, last).catch((e) => {
		throw new Error(`the three creations mined, yet at block ${last}: ${e instanceof Error ? e.message : String(e)}`)
	})
	const deployBlock = (receipts[0] as { blockNumber: bigint }).blockNumber
	const candidate = writeCandidate(runDir(g.d, RUN, mode), "tee", { registry, certManager, nitroValidator, deployBlock }, TEE_FIELDS)
	report("tee-registry-deployed", { registry, certManager, nitroValidator, deployBlock, candidate })
	return 0
}
