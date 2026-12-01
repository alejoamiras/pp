/**
 * The wallet internals the suite reads: the proven tx a send hands its node, proving without
 * sending, and the PXE's handshake-secret import. All are protected members of aztec.js's
 * `BaseWallet`, which the `Wallet` interface does not offer: re-check them on every `@aztec-labs` bump.
 */
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { type BatchCall, Contract, type ContractFunctionInteraction } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { waitForTx } from "@aztec-labs/aztec.js/node"
import { ExecutionPayload, type Tx, type TxReceipt } from "@aztec-labs/aztec.js/tx"
import { DefaultMultiCallEntrypoint } from "@aztec-labs/entrypoints/multicall"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import type { L2Base } from "@pp/bridge-core/sandbox"
import type { TxExecutionRequest, TxProvingResult } from "@aztec-labs/stdlib/tx"
import type { Device } from "./token"

type Internals = {
	aztecNode: { sendTx(tx: Tx): Promise<void> }
	pxe: {
		registerTaggingSecretSource(source: { kind: "handshake"; recipient: AztecAddress; ephPk: Fr }): Promise<void>
		sync(): Promise<void>
		proveTx(req: TxExecutionRequest, opts: { scopes: AztecAddress[]; senderForTags?: AztecAddress }): Promise<TxProvingResult>
	}
	completeFeeOptions(config: {
		from: AztecAddress
		feePayer?: AztecAddress
		gasSettings?: unknown
	}): Promise<{ gasSettings: unknown; accountFeePaymentMethodOptions: number }>
	createTxExecutionRequestFromPayloadAndFee(payload: unknown, from: AztecAddress, fee: unknown): Promise<TxExecutionRequest>
	getAccountFromAddress(address: AztecAddress): Promise<{
		wrapExecutionPayload(payload: ExecutionPayload, chain: unknown, options: unknown): Promise<ExecutionPayload>
	}>
	getChainInfo(): Promise<unknown>
}

/** aztec.js's `AccountManager`, as `actorAccount` returns it, for an account not yet deployed. */
export type UndeployedAccount = {
	getAccountContract(): {
		getContractArtifact(): Promise<unknown>
		getInitializationFunctionAndArgs(): Promise<{ constructorName: string; constructorArgs: unknown[] }>
	}
	getInstance(): { address: AztecAddress }
}

const internals = (wallet: Wallet): Internals => wallet as unknown as Internals

/** Records every tx `wallet` sends from now on, exactly as proven. */
export function captureSentTxs(wallet: Wallet): Tx[] {
	const node = internals(wallet).aztecNode
	const send = node.sendTx.bind(node)
	const sent: Tx[] = []
	node.sendTx = (tx) => {
		sent.push(tx)
		return send(tx)
	}
	return sent
}

/** Imports an interactive handshake the account signed, from the `eph_pk.x` the wallet kept. */
export function importHandshake(wallet: Wallet, recipient: AztecAddress, ephX: Fr): Promise<void> {
	return internals(wallet).pxe.registerTaggingSecretSource({ kind: "handshake", recipient, ephPk: ephX })
}

export interface Proven {
	tx: Tx
	anchorBlock: number
	anchorTimestamp: bigint
	expirationTimestamp: bigint
	/** Wall-clock of the PXE's `proveTx` alone: witness generation and, on a proving wallet, the proof. */
	provingMs: number
}

/** Proves `call` as `d` sends it, fee included, without sending it, so the chain can move before the same bytes land. */
export async function prove(d: Device, call: ContractFunctionInteraction | BatchCall): Promise<Proven> {
	const w = internals(d.wallet)
	await w.pxe.sync()
	const payload = (await call.request({ fee: d.fee } as never)) as { feePayer?: AztecAddress }
	const fee = await w.completeFeeOptions({ from: d.from, feePayer: payload.feePayer, gasSettings: d.fee.gasSettings })
	const req = await w.createTxExecutionRequestFromPayloadAndFee(payload, d.from, fee)
	return proveRequest(w, req, d.from)
}

/**
 * Proves `call` as the first transaction of `account`, which `d.from` names and which is registered but
 * not deployed, built as a wallet that deploys on first use builds it (Nulo 1.3.0): the account's
 * constructor, then its entrypoint (non-cancellable) carrying the app's payload, both under the protocol's
 * multicall entrypoint. The constructor adds the account's two initialization nullifiers.
 * @throws the PXE's refusal, as `proveTx` raises it
 */
export async function proveFirst(d: Device, account: UndeployedAccount, call: ContractFunctionInteraction): Promise<Proven> {
	const w = internals(d.wallet)
	await w.pxe.sync()
	const payload = (await call.request({ fee: d.fee } as never)) as ExecutionPayload & { feePayer?: AztecAddress }
	const fee = await w.completeFeeOptions({ from: d.from, feePayer: payload.feePayer, gasSettings: d.fee.gasSettings })
	const chain = await w.getChainInfo()
	const options = { cancellable: false, txNonce: Fr.random(), feePaymentMethodOptions: fee.accountFeePaymentMethodOptions }
	const wrapped = await (await w.getAccountFromAddress(d.from)).wrapExecutionPayload(payload, chain, options)
	const contract = account.getAccountContract()
	const init = await contract.getInitializationFunctionAndArgs()
	const self = await Contract.at(account.getInstance().address, (await contract.getContractArtifact()) as never, d.wallet)
	const ctor = await (self.methods[init.constructorName] as (...a: unknown[]) => ContractFunctionInteraction)(
		...init.constructorArgs,
	).request()
	const both = new ExecutionPayload([...ctor.calls, ...wrapped.calls], wrapped.authWitnesses, wrapped.capsules, wrapped.extraHashedArgs)
	const req = await new DefaultMultiCallEntrypoint().createTxExecutionRequest(both, fee.gasSettings as never, chain as never)
	return proveRequest(w, req, d.from)
}

async function proveRequest(w: Internals, req: TxExecutionRequest, from: AztecAddress): Promise<Proven> {
	const start = performance.now()
	const proven = await w.pxe.proveTx(req, { scopes: [from], senderForTags: from })
	const provingMs = performance.now() - start
	const anchor = proven.publicInputs.constants.anchorBlockHeader
	return {
		tx: await proven.toTx(),
		anchorBlock: Number(anchor.globalVariables.blockNumber),
		anchorTimestamp: anchor.globalVariables.timestamp,
		expirationTimestamp: proven.publicInputs.expirationTimestamp,
		provingMs,
	}
}

/** Sends a proven tx and waits for it to be mined, reverted or not. */
export async function land(node: L2Base["node"], proven: Proven): Promise<TxReceipt> {
	await node.sendTx(proven.tx)
	return waitForTx(node, proven.tx.getTxHash(), { dontThrowOnRevert: true })
}
