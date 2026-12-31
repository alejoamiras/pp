/** The token and its minter stub on a live network, and the reads a device makes of them. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { type ContractArtifact, loadContractArtifact } from "@aztec-labs/aztec.js/abi"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract, type ContractFunctionInteraction, type ContractInstanceWithAddress } from "@aztec-labs/aztec.js/contracts"
import { TxStatus } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { outputSeedCapsule } from "@pp/bridge-core"
import { toWord, utf8, wordToNoirString } from "@pp/bridge-spec/aztec"
import { labelledTokenArtifact } from "../../src/index"

export const stubArtifact: ContractArtifact = loadContractArtifact(
	JSON.parse(
		readFileSync(
			join(import.meta.dirname, "../../../../contracts/bridge/aztec/bridge_stub/target/bridge_stub-BridgeStub.json"),
			"utf8",
		),
	),
)

export interface Deployed {
	stub: ContractInstanceWithAddress
	token: ContractInstanceWithAddress
}

export interface Device {
	wallet: Wallet
	from: AztecAddress
	fee: Record<string, unknown>
}

export const sendOpts = (d: Device) => ({ from: d.from, fee: d.fee, wait: { waitForStatus: TxStatus.PROPOSED } })

export const deployOpts = (d: Device) => ({ from: d.from, fee: d.fee, wait: { waitForStatus: TxStatus.CHECKPOINTED } })

/**
 * `call` with a fresh output seed for `token`: a transaction that writes the token's protected outputs, directly or
 * through the stub, carries exactly one, however many of its calls write them.
 */
export const seeded = (call: ContractFunctionInteraction, token: AztecAddress): ContractFunctionInteraction =>
	call.with({ capsules: [outputSeedCapsule(token)] })

/**
 * A minter stub that holds zero for the hub's TEE registry and recipient, so the token's discovery reads it as a hub
 * that checks no S1 and stores every protected output as a note; a stub that holds neither fails every such sync.
 */
export async function deployStub(d: Device): Promise<ContractInstanceWithAddress> {
	const { instance } = await Contract.deploy(d.wallet, stubArtifact, [], undefined).send(deployOpts(d) as never)
	await Contract.at(instance.address, stubArtifact, d.wallet)
		.methods.set_tee(EthAddress.ZERO, AztecAddress.ZERO)
		.send(deployOpts(d) as never)
	return instance
}

/** With a zero `registry`, checked spends and shields fail with "registry unset". */
export async function deployStage(d: Device, registry: AztecAddress = AztecAddress.ZERO): Promise<Deployed> {
	const stub = { instance: await deployStub(d) }
	const word = (s: string) => wordToNoirString(toWord(utf8(s)))
	const token = await Contract.deploy(
		d.wallet,
		labelledTokenArtifact,
		[word("Labelled USD"), word("lUSD"), 6, stub.instance.address, registry],
		"constructor",
	).send(deployOpts(d) as never)
	return { stub: stub.instance, token: token.instance }
}

export async function attach(d: Device, deployed: Deployed): Promise<{ stub: Contract; token: Contract }> {
	await d.wallet.registerContract(deployed.stub, stubArtifact)
	await d.wallet.registerContract(deployed.token, labelledTokenArtifact)
	return {
		stub: Contract.at(deployed.stub.address, stubArtifact, d.wallet),
		token: Contract.at(deployed.token.address, labelledTokenArtifact, d.wallet),
	}
}

/** A simulation's value, whether or not the wallet wraps it in `{ result }`. */
export const resultOf = <T>(r: unknown): T => (r && typeof r === "object" && "result" in r ? (r as { result: T }).result : (r as T))

const entries = (v: unknown): unknown[] => {
	const { storage, len } = v as { storage: unknown[]; len: bigint | number }
	return storage.slice(0, Number(len))
}

export async function balance(token: Contract, owner: AztecAddress): Promise<bigint> {
	return BigInt(resultOf<bigint>(await token.methods.balance_of_private(owner).simulate({ from: owner } as never)))
}

export async function publicBalance(token: Contract, owner: AztecAddress): Promise<bigint> {
	return BigInt(resultOf<bigint>(await token.methods.balance_of_public(owner).simulate({ from: owner } as never)))
}

/** `(label, balance)` per label, as the first page of the view returns them. */
export async function labels(token: Contract, owner: AztecAddress): Promise<[bigint, bigint][]> {
	const page = resultOf<unknown>(await token.methods.private_balances_by_label(owner, 0).simulate({ from: owner } as never))
	return entries(page).map((e) => {
		const [label, sum] = Object.values(e as object) as [bigint, bigint]
		return [BigInt(label), BigInt(sum)]
	})
}

export async function values(token: Contract, owner: AztecAddress, label: bigint): Promise<bigint[]> {
	const page = resultOf<unknown>(await token.methods.private_notes_by_label(owner, label, 0).simulate({ from: owner } as never))
	return entries(page).map((v) => BigInt(v as bigint))
}

/** `labels` over `owner`'s public notes: shield births and paid requests. */
export async function publicNoteLabels(token: Contract, owner: AztecAddress): Promise<[bigint, bigint][]> {
	const page = resultOf<unknown>(await token.methods.public_note_balances_by_label(owner, 0).simulate({ from: owner } as never))
	return entries(page).map((e) => {
		const [label, sum] = Object.values(e as object) as [bigint, bigint]
		return [BigInt(label), BigInt(sum)]
	})
}

/** `values` over `owner`'s public notes. */
export async function publicNoteValues(token: Contract, owner: AztecAddress, label: bigint): Promise<bigint[]> {
	const page = resultOf<unknown>(await token.methods.public_notes_by_label(owner, label, 0).simulate({ from: owner } as never))
	return entries(page).map((v) => BigInt(v as bigint))
}
