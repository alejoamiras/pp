import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import type { Address } from "viem"
import { describe, expect, test, vi } from "vitest"
import { dispatchRefusal } from "./actions"
import { type AztecDeps, sendThroughWallet } from "./adapters/aztec"
import { createBridgeDriver, createOutstanding, type LiveContext } from "./bridge-driver"
import { type BridgeEvent, type BridgeMachine, bridgeReducer, initialBridge } from "./bridge-machine"
import { stageManifest } from "./capabilities"
import type { ClaimHooks, Proved, Sent, Session } from "./ports"
import type { AztecAddress, BridgeRecordView, PoolNoteView } from "./stack-types"
import type { HeldWallet } from "./wallet/connector"
import { parseGrant } from "./wallet/grant"
import { type Eip1193Provider, guardedProvider } from "./wallet/guarded-provider"
import { virtualTimer } from "../test-utils/timer"
import { hubStorage } from "../test-utils/hub-tee"
import { createSendLock } from "./send-lock"

const at = (n: string) => `0x${n.repeat(32)}` as AztecAddress
const [HUB, TOKEN, FPC, ME] = [at("08"), at("09"), at("0c"), at("1c")]
const T = { hub: HUB, token: TOKEN, sponsoredFpc: FPC }
const REQUEST = stageManifest("2a", T)
const OWNER: Address = "0x00000000000000000000000000000000000000a1"
const SENDER: Address = "0x00000000000000000000000000000000000000b2"
const NOTE: PoolNoteView = {
	commitment: 7n,
	label: 3n,
	value: 100n,
	asset: "0x00000000000000000000000000000000000000c3",
	status: "approved",
}
const MINED: BridgeRecordView = { id: "r1", nullifier: 9n, recipient: ME, amount: 70n, step: "mined" }

/** The request echoed back as a wallet's answer, with its `contracts` and its utility scopes as given. */
function answer(contracts: AztecAddress[], dropUtility?: string) {
	return {
		granted: REQUEST.capabilities.map((c) => {
			if (c.type === "accounts") return { ...c, accounts: [{ item: ME }] }
			if (c.type === "contracts") return { ...c, contracts }
			if (c.type === "simulation") return { ...c, utilities: { scope: c.utilities.scope.filter((s) => s.function !== dropUtility) } }
			return c
		}),
	}
}

/**
 * The bridge driver over a grant parsed from `ans`, with the page's claim check, an L1 wallet that
 * records what reaches it, and a claim through the real Aztec send path, registering what the stack
 * session's claim registers.
 */
function rig(ans: unknown) {
	const grant = parseGrant(REQUEST, ans)
	const l1Sent: string[] = []
	const provider: Eip1193Provider = {
		async request({ method }) {
			l1Sent.push(method)
			return `0x${"ab".repeat(32)}`
		},
	}
	const wallet = {
		getAccounts: vi.fn(async () => [{ alias: "me", item: SdkAddress.fromStringUnsafe(ME) }]),
		getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337n), version: new Fr(5n) })),
		registerContract: vi.fn(async () => {}),
		sendTx: vi.fn(async () => ({ txHash: { toString: () => at("dd") } })),
	}
	const held: HeldWallet = { epoch: 1, wallet: wallet as unknown as Wallet, grant, kind: "extension" }
	const node = {
		getContract: vi.fn(async (a: { toString(): string }) => ({ address: a })),
		getTxReceipt: vi.fn(),
		getNodeInfo: vi.fn(async () => ({ l1ChainId: 31337, rollupVersion: 5 })),
		getPublicStorageAt: hubStorage(HUB),
	}
	const aztec: AztecDeps = {
		deployment: { hub: HUB, token: TOKEN, chainId: 31337 },
		node: node as never,
		current: () => held,
		hubTee: NO_HUB_TEE,
	}
	const payload = {
		calls: [
			{ to: FPC, name: "sponsor_unconditionally" },
			{ to: HUB, name: "claim_from_pool" },
		],
	} as unknown as ExecutionPayload
	const session = {
		owner: OWNER,
		notes: async () => [NOTE],
		nullifierOf: async (c: bigint) => c + 1n,
		preflight: async () => {},
		warmUp: async () => {},
		prove: async () => ({ note: NOTE.commitment, label: NOTE.label, amount: 70n, change: 30n }) as Proved,
		cancelProve: () => {},
		submit: vi.fn(async (_p: Proved, a: { sender: Address }, on: { handoff(): void }) => {
			await guardedProvider(provider, on.handoff).request({ method: "eth_sendTransaction", params: [{ from: a.sender }] })
			return MINED
		}),
		waitClaimable: async () => {},
		claim: vi.fn(
			async (_id: string, on: ClaimHooks): Promise<Sent> =>
				sendThroughWallet(aztec, { epoch: on.epoch, from: ME, payload, contracts: ["hub", "token"], handoff: on.handoff }),
		),
		records: async () => [],
		recover: async () => [],
		l1TxState: async () => "unknown",
	}
	const ctx: LiveContext = {
		owner: OWNER,
		account: SENDER,
		selected: SENDER,
		demo: false,
		chainId: 31337,
		deployment: "31337:portal:hub",
		epoch: 1,
		aztecAccounts: [ME],
	}
	const driver = createBridgeDriver({
		session: session as unknown as Session,
		deployment: { id: ctx.deployment, chainId: 31337 },
		timer: virtualTimer(),
		frame: async () => {},
		context: () => ctx,
		claimRefusal: () => dispatchRefusal(grant, "claim", "2a", T),
		sendRefusal: () => null,
		outstanding: createOutstanding(createSendLock()),
	})
	let m: BridgeMachine = initialBridge
	const events: BridgeEvent[] = []
	const dispatch = (e: BridgeEvent) => {
		events.push(e)
		m = bridgeReducer(m, e)
	}
	const signal = new AbortController().signal
	return { grant, l1Sent, wallet, session, driver, dispatch, signal, events, machine: () => m }
}

const STOPPED = { type: "refused", code: "NOT_GRANTED" }

describe.each([
	["leaves the token out of its contracts", answer([HUB])],
	["drops one function on the token", answer([HUB, TOKEN], "private_notes_by_label")],
])("a wallet answer that %s, keeping the hub", (_name, ans) => {
	test("stops the bridge before its Ethereum send", async () => {
		const r = rig(ans)
		expect(r.grant.contracts).toEqual([HUB])
		await r.driver.preflight(ME, r.dispatch, r.signal)
		await r.driver.submit({ note: NOTE, amount: 70n, recipient: ME }, r.dispatch, r.signal)
		expect({ l1Sent: r.l1Sent, submitted: r.session.submit.mock.calls.length }).toEqual({ l1Sent: [], submitted: 0 })
		expect(r.events).toContainEqual(STOPPED)
	})

	test("refuses the claim of a bridge that is already claimable, before its send path", async () => {
		const r = rig(ans)
		await r.driver.claim({ ...MINED, step: "claimable" }, r.dispatch, r.signal)
		expect({ claims: r.session.claim.mock.calls.length, sendTx: r.wallet.sendTx.mock.calls.length }).toEqual({ claims: 0, sendTx: 0 })
		expect(r.events).toContainEqual(STOPPED)
	})
})
