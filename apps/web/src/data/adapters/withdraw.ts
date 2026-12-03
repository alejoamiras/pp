import { AztecAddress as SdkAddress, EthAddress } from "@aztec-labs/aztec.js/addresses"
import {
	type ContractArtifact,
	encodeArguments,
	type FunctionCall,
	FunctionSelector,
	FunctionType,
	getAllFunctionAbis,
} from "@aztec-labs/aztec.js/abi"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import type { BridgeClient } from "@pp/bridge-core"
import { tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import type { Address } from "viem"
import { registeredBy } from "../capabilities"
import { assertSpendable, inPairs, MAX_EXIT_LABELS_PER_TX } from "../chunks"
import { BridgeFailure } from "../errors"
import { parseAztecAddress } from "../parse"
import type { AztecPort, AztecSendHooks, Sent } from "../ports"
import { checkedBatch } from "../send-plan"
import type { AztecAddress, LabelPath } from "../stack-types"
import { type AztecDeps, boundTo, sendThroughWallet, sponsoredBatch } from "./aztec"
import { checkedSend, labelPart, pathArg, type TokenSendDeps } from "./token-sends"

export interface WithdrawDeps extends Omit<TokenSendDeps, "registry"> {
	/** Builds `exit_public` and `exit_private` with bridge-core's refusals; nothing on it writes. */
	client: Pick<BridgeClient, "exitPublicPayload" | "exitPrivatePayload">
}

const SPONSOR = "sponsor_unconditionally"

/** One expected call: its target, its function in `artifact` (or the sponsor's no-argument call), and its arguments. */
type Expected = { to: AztecAddress; artifact: ContractArtifact | null; name: string; args: unknown[] }

async function expectCall(c: FunctionCall | undefined, e: Expected): Promise<void> {
	const fn = e.artifact && getAllFunctionAbis(e.artifact).find((f) => f.name === e.name)
	if (e.artifact && !fn) throw new BridgeFailure("SPEND_MISMATCH")
	const selector = fn
		? await FunctionSelector.fromNameAndParameters(fn.name, fn.parameters)
		: await FunctionSelector.fromSignature(`${e.name}()`)
	const args = fn ? encodeArguments(fn, e.args) : []
	// The sponsor is a private call; routed as public, it would never pay.
	const type = fn ? fn.functionType : FunctionType.PRIVATE
	const same =
		c !== undefined &&
		parseAztecAddress(c.to.toString()) === e.to &&
		c.name === e.name &&
		c.selector.equals(selector) &&
		c.type === type &&
		!c.hideMsgSender &&
		!c.isStatic &&
		c.args.length === args.length &&
		c.args.every((a, i) => a.equals(args[i] as Fr))
	if (!same) throw new BridgeFailure("SPEND_MISMATCH")
}

/**
 * Checks `p` is the sponsor, then exactly `calls` in order, paid by `fpc`, with no witnesses, capsules or hashed
 * arguments of its own: none of these calls takes any. A wallet grant scopes targets and function names only,
 * so the confirmed arguments are compared here.
 * @throws BridgeFailure `SPEND_MISMATCH` on any other call, order, argument, flag, fee payer or extra input
 */
async function expectPayload(p: ExecutionPayload, fpc: AztecAddress, calls: readonly Expected[]): Promise<void> {
	const bare = p.authWitnesses.length === 0 && p.capsules.length === 0 && p.extraHashedArgs.length === 0
	if (!bare || p.calls.length !== 1 + calls.length || parseAztecAddress(p.feePayer?.toString() ?? "") !== fpc)
		throw new BridgeFailure("SPEND_MISMATCH")
	await expectCall(p.calls[0], { to: fpc, artifact: null, name: SPONSOR, args: [] })
	for (const [i, call] of calls.entries()) await expectCall(p.calls[i + 1], call)
}

type HubExit = "exit_public" | "exit_private" | "exit_private_pair"
type ExitPart = { amount: bigint; label: bigint; path: LabelPath }

/** The hub's exit calls on `deployment`'s token, as `expectCall` compares them. */
function hubCalls({ hub, token }: AztecDeps["deployment"]) {
	const hubCall = (name: HubExit, args: unknown[]): Expected => ({
		to: hub,
		artifact: tokenBridgeHubArtifact,
		name,
		args: [SdkAddress.fromStringUnsafe(token), ...args],
	})
	const exitCall = (payee: Address, a: ExitPart): Expected =>
		hubCall("exit_private", [EthAddress.fromString(payee), a.amount, new Fr(a.label), pathArg(a.path)])
	const pairCall = (payee: Address, parts: readonly [ExitPart, ExitPart]): Expected =>
		hubCall("exit_private_pair", [EthAddress.fromString(payee), parts.map((p) => labelPart(p, p.path))])
	return { hubCall, exitCall, pairCall }
}

/**
 * One transaction's exit calls behind one payment: two parts to each `exit_private_pair`, which publishes one ticket for
 * their total, and a lone last one to `exit_private`. Each part is first refused alone as `exitPrivate` refuses it
 * (no extra call or input, which the batch would drop), so a pair builds only from parts bridge-core would build.
 * @throws as `exitPrivatePayload`, and `SPEND_MISMATCH` as `expectPayload`
 */
async function exitBatchPayload(
	d: WithdrawDeps,
	epoch: AztecSendHooks["epoch"],
	payee: Address,
	parts: readonly ExitPart[],
): Promise<ExecutionPayload> {
	const { exitCall, pairCall } = hubCalls(d.aztec.deployment)
	const alone: ExecutionPayload[] = []
	for (const p of parts) {
		const payload = await d.client.exitPrivatePayload({ payee, ...p })
		await expectPayload(payload, d.sponsoredFpc, [exitCall(payee, p)])
		alone.push(new ExecutionPayload(payload.calls.slice(1), [], []))
	}
	const { hub, token } = d.aztec.deployment
	const { methods } = Contract.at(SdkAddress.fromStringUnsafe(hub), tokenBridgeHubArtifact, boundTo(d.aztec, epoch).wallet)
	const calls: Expected[] = []
	const built: ExecutionPayload[] = []
	for (const [i, [one, two]] of inPairs(parts).entries()) {
		calls.push(two ? pairCall(payee, [one, two]) : exitCall(payee, one))
		built.push(
			two
				? await methods
						.exit_private_pair(
							SdkAddress.fromStringUnsafe(token),
							EthAddress.fromString(payee),
							[one, two].map((p) => labelPart(p, p.path)),
						)
						.request()
				: (alone[2 * i] as ExecutionPayload),
		)
	}
	const payload = await sponsoredBatch(d.sponsoredFpc, built)
	await expectPayload(payload, d.sponsoredFpc, calls)
	return payload
}

export function stackWithdraw(d: WithdrawDeps): Pick<AztecPort, "exitPublic" | "exitPrivate" | "exitPrivateBatch"> {
	const { hubCall, exitCall } = hubCalls(d.aztec.deployment)
	const send = (
		aztec: AztecDeps,
		action: "exitPublic" | "exitPrivate",
		from: AztecAddress,
		payload: ExecutionPayload,
		on: AztecSendHooks & { unmoved?(): Promise<void> },
	): Promise<Sent> =>
		sendThroughWallet(aztec, {
			epoch: on.epoch,
			from,
			payload,
			contracts: registeredBy(action),
			...(on.unmoved ? { unmoved: on.unmoved } : {}),
			handoff: () => on.handoff(),
			sent: () => on.sent?.(),
		})
	return {
		async exitPublic(from, a, on) {
			const { payee, amount } = a
			const payload = await d.client.exitPublicPayload({ payee, amount })
			await expectPayload(payload, d.sponsoredFpc, [hubCall("exit_public", [EthAddress.fromString(payee), amount])])
			// A balance spent since the form fails the wallet's simulation past the handoff, which holds the account.
			if ((await d.publicBalance(from)) < amount) throw new BridgeFailure("OVER_PUBLIC_BALANCE")
			return send(d.aztec, "exitPublic", from, payload, on)
		},
		async exitPrivate(from, a, on) {
			const { payee, amount, label } = a
			return checkedSend(d.allowList, [label], on, async ([path], hooks) => {
				const checked = path as LabelPath
				const payload = await d.client.exitPrivatePayload({ payee, amount, label, path: checked })
				await expectPayload(payload, d.sponsoredFpc, [exitCall(payee, { amount, label, path: checked })])
				// The notes as they are now: one spend takes at most the label's 8 largest.
				assertSpendable(await d.notes(from, label), amount)
				return send(d.aztec, "exitPrivate", from, payload, hooks)
			})
		},
		async exitPrivateBatch(from, { payee, sends }, on) {
			const rows = checkedBatch(sends, MAX_EXIT_LABELS_PER_TX)
			return checkedSend(
				d.allowList,
				rows.map((r) => r.label),
				on,
				async (paths, hooks) => {
					const parts = rows.map((r, i) => ({ ...r, path: paths[i] as LabelPath }))
					const payload = await exitBatchPayload(d, hooks.epoch, payee, parts)
					// As `exitPrivate`, each label's notes as they are now.
					for (const r of rows) assertSpendable(await d.notes(from, r.label), r.amount)
					return send(d.aztec, "exitPrivate", from, payload, hooks)
				},
			)
		},
	}
}
