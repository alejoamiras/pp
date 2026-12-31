import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { anvilAccount } from "@pp/pool-client/testing"
import { createPublicClient, createWalletClient, type Hex, http, toHex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import type { TestContext } from "vitest"
import {
	builtFactoryBytecode,
	deployBridgeGeneration,
	type GuardianL1,
	type GuardianWallet,
	openBridgeEntries,
	type PauseResult,
	pauseEntries,
	type UnopenedBridge,
} from "../../../../scripts/deploy"
import { deployLocalTeeRegistry, localTeePin } from "../../../../scripts/deploy/local-tee"
import { LOCAL_ASP } from "../../../../scripts/sandbox/constants"
import { chainOf, fundedIndex } from "../../../../scripts/stack-actors"
import { parseStackManifest, requireBlocks, serializeStackManifest } from "../../../../src/stack-manifest"
import { type AttachedStack, scratch } from "./stack"

const PAUSE_WAITS = { timing: { receiptTimeoutMs: 120_000, pollingIntervalMs: 1_000 }, waits: { stallMs: 120_000, finalityMs: 300_000 } }

export type FreshGeneration = {
	/** The stack's manifest with this generation's bridge block and enclave pin, and no bot: the bot posts to the stack's registry. */
	m: AttachedStack
	/** Pauses entries from the generation's guardian; resolves once the pause is final on L1. */
	pause(): Promise<PauseResult>
}

/**
 * A generation beside the stack's, on its network and pool, with entries open. A fresh funded key deploys it and is its
 * guardian, so it shares no nonce with the stack's deployer, whose nonce predicts the stack's factory. It has its own
 * enclave registry, holding the dev enclave key, which its hub names, so its tokens take protected outputs only under an
 * S1 of its link; and its own ASP registry under the local ASP key, which nothing posts to: its tokens take no checked
 * spend, while claims, ragequits and their S1s read no record. Nothing starts once `t`'s
 * case is aborted, and its finish hooks stop the deployer's PXE and remove its store whatever the body reached.
 */
export async function freshGeneration(stack: AttachedStack, t: Pick<TestContext, "onTestFinished" | "signal">): Promise<FreshGeneration> {
	t.signal.throwIfAborted()
	const dir = scratch("fresh-generation")
	let deploying: Promise<UnopenedBridge> | undefined
	// Registered before the first await: Vitest skips a timed-out body's `finally`.
	t.onTestFinished(async () => {
		try {
			await (await deploying?.catch(() => undefined))?.stop()
		} finally {
			dir.remove()
		}
	})
	const key = toHex(anvilAccount(await fundedIndex(stack)).getHdKey().privateKey as Uint8Array) as Hex
	const chain = { l1Rpc: stack.l1Rpc, aztecNode: stack.aztecNode, deployerKey: key }
	t.signal.throwIfAborted()
	const teeRegistry = await deployLocalTeeRegistry(chain)
	const [poster, birthIntake] = (await Promise.all([AztecAddress.random(), AztecAddress.random()])).map(
		(a) => a.toString().toLowerCase() as Hex,
	) as [Hex, Hex]
	t.signal.throwIfAborted()
	deploying = deployBridgeGeneration({
		...chain,
		chainId: stack.chainId,
		pool: { poolVault: stack.pool.poolVault, asset: stack.pool.asset },
		factoryBytecode: builtFactoryBytecode(),
		teeRegistry,
		hubTee: "checked",
		registry: { poster, birthIntake, ...LOCAL_ASP },
		dataDir: dir.path,
	})
	const u = await deploying
	t.signal.throwIfAborted()
	const block = await openBridgeEntries(u, u.expected)
	await u.stop()
	dir.remove()
	const { bot: _, ...rest } = stack
	const m = requireBlocks(
		parseStackManifest(JSON.parse(serializeStackManifest({ ...rest, bridge: { ...block, ...localTeePin(teeRegistry) } }))),
		["bridge"],
	)
	const l1 = createPublicClient({ chain: chainOf(m), transport: http(m.l1Rpc), ccipRead: false }) as unknown as GuardianL1
	const guardian = createWalletClient({ account: privateKeyToAccount(key), chain: chainOf(m), transport: http(m.l1Rpc), ccipRead: false })
	return {
		m,
		pause: () =>
			pauseEntries({ chainId: m.chainId, l1, factory: m.bridge.factory }, guardian as unknown as GuardianWallet, PAUSE_WAITS),
	}
}
