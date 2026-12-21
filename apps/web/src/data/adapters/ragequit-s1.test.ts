import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { parseStackManifest, sponsoredFpcAddress, withOneOutputSeed } from "@pp/bridge-core"
import { PolicySignerRefused, SignerUnreachable, signerAddress } from "@pp/bridge-core/policy-signer"
import { ragequitCalls } from "@pp/bridge-core/ragequit-payload"
import type { TeePinResult } from "@pp/bridge-core/tee-pin"
import { type ValidityLink, ValidityRequestError } from "@pp/bridge-core/validity-request"
import { SealSpendResultSchema, SPEND_WALLET_REFUSALS, SpendIntentV1Schema } from "@pp/bridge-core/wallet-schema"
import { linkHashV1 } from "@pp/bridge-spec/aztec/link"
import type { Address, Hex } from "viem"
import { describe, expect, test, vi } from "vitest"
import { A20, A32, MANIFEST } from "../../build/fixtures/stack-manifest"
import { type CapabilityTargets, stageManifest } from "../capabilities"
import { anyPageMessageOf, BridgeFailure, codeOf, NothingSent, SPEND_REFUSAL_MESSAGES, spendRefusalCode } from "../errors"
import type { AztecAddress } from "../stack-types"
import type { HeldWallet } from "../wallet/connector"
import { parseGrant } from "../wallet/grant"
import type { Grant, WalletKind } from "../wallet/types"
import { claimSealer } from "./claim-s1"
import { type RagequitSeams, ragequitS1 } from "./ragequit-s1"

const PIN = { teeRegistry: A20("1e"), pcr0Hash: A32("3c"), teeL2Recipient: A32("1d") }
const REGISTRY_ARGS = { admin: A32("1a"), poster: A32("1b"), birthIntake: A32("1c"), aspSigner: A20("1f"), aspWindowSec: 900 }
const SEALING = parseStackManifest({
	...MANIFEST,
	bridge: { ...MANIFEST.bridge, ...PIN, registryArgs: REGISTRY_ARGS, signer: { url: "http://127.0.0.1:40109" } },
})
const TARGETS = {
	hub: A32("08") as AztecAddress,
	token: A32("09") as AztecAddress,
	sponsoredFpc: (await sponsoredFpcAddress()).toString() as AztecAddress,
	portal: A20("07") as Address,
	claimS1: true,
}
const CORE = { chainId: 31337n, rollupVersion: 7n, ...PIN, hub: TARGETS.hub, token: TARGETS.token, portal: TARGETS.portal }
const LINK = { registerIndex: 3n, core: CORE } as unknown as ValidityLink
const NODE_INFO = {
	l1ChainId: 31337,
	rollupVersion: 7,
	l1ContractAddresses: { rollupAddress: A20("61"), inboxAddress: A20("62"), outboxAddress: A20("63") },
}
/** The front's answer to `getAttestation`: the key whose address the page's check gives as `tee`. */
const ATTESTED = JSON.stringify({ ok: true, result: { userData: { publicKeyX: A32("4a"), publicKeyY: A32("4b") } } })
const TEE = await signerAddress(async () => ATTESTED)
const KEY: TeePinResult = {
	ok: true,
	encKey: { x: A32("5a") as Hex, y: A32("5b") as Hex },
	at: { number: 1n, hash: A32("5c") as Hex },
	local: true,
}
const FROM = A32("1c") as AztecAddress
const OTHER_ACCOUNT = A32("2c") as AztecAddress
const EXIT = { payee: A20("be") as Address, label: 0x1234n, amount: 50n }
const ANCHOR = { number: 5, hash: A32("0e") as Hex }
const S1 = { kind: "ragequit" } as never

/** What a wallet answers that grants `targets`' request in full, for `accounts`. */
function grantOf(targets: CapabilityTargets, accounts = [FROM, OTHER_ACCOUNT]): Grant {
	const request = stageManifest("2a", targets)
	const granted = request.capabilities.map((c) => (c.type === "accounts" ? { ...c, accounts: accounts.map((item) => ({ item })) } : c))
	return parseGrant(request, { granted })
}

type RigOptions = {
	pin?: TeePinResult
	/** The live connection's epoch at each read of it, the last one from then on. */
	epochs?: readonly number[]
	grant?: Grant
	/** The SponsoredFPC's fee-juice balance. */
	balance?: bigint
	/** What the wallet answers `sealSpendRequest`, before the SDK's schema reads it; it builds the intent's payload else. */
	seal?: (intent: string) => Promise<unknown>
	/** The hash the page's node gives the block at the anchor's number. */
	anchorHash?: Hex
	kind?: WalletKind
	/** What the wallet's `sendTx` throws: the real send runs; without it, a seam does. */
	sendTx?: unknown
} & RagequitSeams

/** The wallet's honest answer: the payload `sealSpendRequest` builds for `intent`, as the test wallet builds it. */
async function honest(intent: string): Promise<unknown> {
	const i = SpendIntentV1Schema.parse(JSON.parse(intent))
	const [exit] = i.exits
	const calls = await ragequitCalls(TARGETS, { payee: exit.payee, amount: exit.amount, label: BigInt(exit.label) })
	const tx = withOneOutputSeed(calls, SdkAddress.fromStringUnsafe(TARGETS.token), Fr.fromHexString(i.outputSeed))
	return { ok: true, payload: `0x${"ab".repeat(80)}`, responseKey: `0x${"cd".repeat(16)}`, anchor: ANCHOR, tx: { ...tx } }
}

/**
 * The page's ragequit over fakes that log each step: the claims sealer's signer check (`signer`), each read of the live
 * connection (`epoch`), each registration, the fee payer's read (`sponsor`), the wallet's seal, the anchor's read, the
 * signing request (`sign`), the S1's check (`check`) and the send.
 */
function rig(o: RigOptions = {}) {
	const events: string[] = []
	const log =
		<A extends unknown[], R>(name: string, f: (...a: A) => R) =>
		(...a: A): R => {
			events.push(name)
			return f(...a)
		}
	const sealer = claimSealer(SEALING, {} as never, {
		node: {
			getNodeInfo: async () => NODE_INFO,
			getBlockData: log("anchor", async () => ({
				header: { getBlockNumber: () => ANCHOR.number, hash: async () => Fr.fromHexString(o.anchorHash ?? ANCHOR.hash) },
			})),
		} as never,
		signer: async () => ATTESTED,
		readPin: log("signer", async () => o.pin ?? KEY),
		link: async () => LINK,
	})
	if (!sealer) throw new Error("a manifest naming the signer gives a sealer")
	const wallet = {
		getAccounts: async () => [{ alias: "me", item: SdkAddress.fromStringUnsafe(FROM) }],
		getChainInfo: async () => ({ chainId: new Fr(31337n), version: new Fr(7n) }),
		registerContract: log("register", async () => {}),
		sealSpendRequest: vi.fn(
			log("seal", async (intent: string, _tee: string) =>
				SealSpendResultSchema.parseAsync(JSON.parse(jsonStringify(await (o.seal ?? honest)(intent)))),
			),
		),
		sendTx: log("send", async () => Promise.reject(o.sendTx)),
	}
	const grant = o.grant ?? grantOf(TARGETS)
	let epochs = [...(o.epochs ?? [3])]
	const held = (): HeldWallet => {
		const epoch = (epochs.length > 1 ? epochs.shift() : epochs[0]) as number
		return { epoch, wallet: wallet as unknown as Wallet, grant, kind: o.kind ?? "web" }
	}
	const node = {
		getContract: async (a: unknown) => ({ address: a }),
		getNodeInfo: async () => NODE_INFO,
		getPublicStorageAt: log("sponsor", async () => new Fr(o.balance ?? 10n ** 18n)),
	}
	const signed: NonNullable<RagequitSeams["sign"]> = async (t) => {
		await t("{}")
		return { ok: true, result: {} as never }
	}
	const sent = async () => ({ txHash: A32("dd") as Hex, status: "success" as const })
	const seams: RagequitSeams = {
		sign: log("sign", o.sign ?? signed),
		publish: log("check", o.publish ?? (async () => S1)),
		withS1: o.withS1 ?? (async (p) => p),
		...(o.sendTx === undefined ? { send: log("send", o.send ?? sent) } : {}),
	}
	const quit = ragequitS1(
		{
			sealer,
			aztec: {
				deployment: { hub: TARGETS.hub, token: TARGETS.token, chainId: 31337 },
				node: node as never,
				current: log("epoch", held),
			},
			targets: TARGETS,
			notes: async () => [EXIT.amount],
			reads: {} as never,
		},
		seams,
	)
	/** The output seed of each intent the wallet was asked to seal. */
	const seeds = () => wallet.sealSpendRequest.mock.calls.map(([intent]) => JSON.parse(intent).outputSeed as string)
	const run = (exit = EXIT, from = FROM, epoch = 3) => quit(from, exit, { epoch, handoff: () => {} })
	/** A new connection, with epoch `epoch`. */
	const reconnect = (epoch: number) => {
		epochs = [epoch]
	}
	return { run, reconnect, events, sealer, wallet, seeds }
}

const outcome = (p: Promise<unknown>) =>
	p.then(
		() => "sent",
		(e: unknown) => (e instanceof NothingSent ? `nothing sent: ${codeOf(e.failure)}` : codeOf(e)),
	)

/** The payload of the same ragequit for another amount, as a wallet that built something else would answer. */
const anotherExit = async (intent: string) => ({
	...((await honest(intent)) as object),
	tx: { ...(await ragequitCalls(TARGETS, { ...EXIT, amount: EXIT.amount - 1n })) },
})

const STEPS = ["signer", "epoch", "register", "register", "sponsor", "epoch", "seal", "anchor", "sign", "check", "epoch", "send"]

describe("the page's ragequit through the wallet's seal", () => {
	// Fails if a step runs out of the order that keeps each one before anything it could spend, if the wallet is asked
	// before the page's signer check named its enclave, or if a step's refusal lets any later step run: only the last
	// sends, and no step before the signing request spends one of the enclave's few signatures for these notes.
	test.each([
		["passes every step", "sent", {}, STEPS],
		["an enclave the pin does not trust", "SIGNER_UNTRUSTED", { pin: { ok: false, refusal: "PCR0_REFUSED" } }, ["signer"]],
		["another connection at the grant", "CONTEXT_CHANGED", { epochs: [4] }, STEPS.slice(0, 2)],
		["a grant without the S1's emit_validity", "NOT_GRANTED", { grant: grantOf({ ...TARGETS, claimS1: false }) }, STEPS.slice(0, 2)],
		["an empty fee payer", "SPONSOR_EMPTY", { balance: 0n }, STEPS.slice(0, 5)],
		["another connection at the seal", "CONTEXT_CHANGED", { epochs: [3, 4] }, STEPS.slice(0, 6)],
		["a wallet that refuses the build", "SPEND_BUSY", { seal: async () => ({ ok: false, refusal: "SPEND_BUSY" }) }, STEPS.slice(0, 7)],
		["a payload of another exit", "SPEND_MISMATCH", { seal: anotherExit }, STEPS.slice(0, 7)],
		["an anchor the page's node holds another block at", "RPC_INCONSISTENT", { anchorHash: A32("0f") as Hex }, STEPS.slice(0, 8)],
		[
			"an S1 for another request",
			"SIGNER_REFUSED",
			{ publish: () => Promise.reject(new ValidityRequestError("S1_INVALID")) },
			STEPS.slice(0, 10),
		],
		["another connection at the send", "CONTEXT_CHANGED", { epochs: [3, 3, 4] }, STEPS.slice(0, 11)],
	] as [string, string, RigOptions, readonly string[]][])("%s: %s", async (_, code, o, steps) => {
		const r = rig(o)
		expect(await outcome(r.run())).toBe(code)
		expect(r.events).toEqual(steps)
		if (steps.includes("seal")) expect(r.wallet.sealSpendRequest.mock.calls[0]?.[1]).toBe(TEE)
	})

	// Fails if the S1's check is not held to the enclave the page's check named, the wallet's anchor, the link and the
	// intent's exit, which are all the page can check without the request.
	test("checks the S1 against the enclave, the anchor, the link and the exit the page asked for", async () => {
		const publish = vi.fn(async () => S1)
		await rig({ publish }).run()
		const [, teeRegistry, , asked] = publish.mock.calls[0] as unknown as [unknown, Address, unknown, Record<string, unknown>]
		expect(teeRegistry).toBe(PIN.teeRegistry)
		expect(asked).toMatchObject({ kind: "ragequit", tee: TEE, linkHash: linkHashV1(LINK.core), anchorHash: ANCHOR.hash })
		expect(asked.exitMessageHashes).toHaveLength(1)
	})

	// Fails if a wallet refusal reaches the page as anything but its own sentence, or as the page's own code of the same
	// name, which says something else.
	test("names each of the wallet's refusals in a sentence of its own", async () => {
		const shown = new Set<string>()
		for (const refusal of SPEND_WALLET_REFUSALS) {
			const code = await outcome(rig({ seal: async () => ({ ok: false, refusal }) }).run())
			expect(code, refusal).toBe(spendRefusalCode(refusal))
			expect(anyPageMessageOf(spendRefusalCode(refusal)), refusal).toBe(SPEND_REFUSAL_MESSAGES[refusal])
			shown.add(SPEND_REFUSAL_MESSAGES[refusal])
		}
		expect(shown.size).toBe(SPEND_WALLET_REFUSALS.length)
		expect(Object.keys(SPEND_REFUSAL_MESSAGES)).toEqual([...SPEND_WALLET_REFUSALS])
	})

	// Fails if a wallet without the method reads as one that failed, or another failure, one that names the method among
	// other words included, reads as the method missing.
	test.each([
		["the SDK's iframe handler", new Error(JSON.stringify("Unknown wallet method: sealSpendRequest")), "SPEND_SEAL_MISSING"],
		["the kit's plain wallet", new Error(JSON.stringify("Unsupported wallet method: sealSpendRequest")), "SPEND_SEAL_MISSING"],
		["the words unquoted", new Error("Unknown wallet method: sealSpendRequest"), "SPEND_SEAL_FAILED"],
		["another method", new Error(JSON.stringify("Unknown wallet method: sealValidityRequest")), "SPEND_SEAL_FAILED"],
		["the words inside others", new Error(JSON.stringify("relay: Unknown wallet method: sealSpendRequest")), "SPEND_SEAL_FAILED"],
		["an envelope", new Error(JSON.stringify({ message: "Unknown wallet method: sealSpendRequest" })), "SPEND_SEAL_FAILED"],
		["a string thrown", "Unknown wallet method: sealSpendRequest", "SPEND_SEAL_FAILED"],
	])("a seal call that fails with %s: %s", async (_, thrown, code) => {
		const r = rig({ seal: async () => Promise.reject(thrown) })
		expect(await outcome(r.run())).toBe(code)
		expect(r.events).toEqual(STEPS.slice(0, 7))
	})

	// Fails if a send the wallet refused with a fixed text that sends nothing reads as one that may be out, which holds the
	// account, or if its uncertain send, another wallet kind's, or any other text reads as nothing sent.
	test.each([
		["SPEND_SEND_REFUSED", "web", "nothing sent: SPEND_SEND_REFUSED"],
		["SPEND_EXIT_UNSUPPORTED", "web", "nothing sent: SPEND_EXIT_UNSUPPORTED"],
		["SPEND_WALLET_STUCK", "web", "nothing sent: SPEND_WALLET_STUCK"],
		["SPEND_SEND_UNCERTAIN", "web", "sent"],
		["wallet: SPEND_SEND_REFUSED", "web", "sent"],
		["SPEND_SEND_REFUSED", "extension", "sent"],
	] as const)("the wallet's send failing with %s (%s) reads as %s", async (text, kind, read) => {
		const r = rig({ sendTx: new Error(JSON.stringify(text)), kind })
		const sent = r.run()
		expect(await outcome(sent)).toBe(read)
		if (read === "sent") await expect(sent).resolves.toEqual({ status: "unconfirmed" })
		expect(r.events.at(-1)).toBe("send")
	})

	// Fails if a repeat of a ragequit the wallet sealed draws a new seed, which makes the wallet build and seal again and
	// can spend another of the enclave's signatures for these notes, or if a seed outlives a stale anchor, a send handed
	// to the wallet, the connection, or the account and form it was drawn for.
	test("keeps one seed per intent until a stale anchor, a send, another connection, account or form", async () => {
		let anchorHash: Hex = A32("0f") as Hex
		let refuse = true
		const r = rig({
			publish: async () => (refuse ? Promise.reject(new PolicySignerRefused("BUSY")) : S1),
			send: async (_d, s) => {
				s.handoff()
				return Promise.reject(new NothingSent(new BridgeFailure("SPEND_SEND_REFUSED")))
			},
			seal: async (i) => ({ ...((await honest(i)) as object), anchor: { ...ANCHOR, hash: anchorHash } }),
		})
		const fresh = () => {
			const all = r.seeds()
			return all.at(-1) !== all.at(-2)
		}
		expect(await outcome(r.run())).toBe("RPC_INCONSISTENT")
		anchorHash = ANCHOR.hash
		expect([await outcome(r.run()), fresh()]).toEqual(["SIGNER_BUSY", true])
		expect([await outcome(r.run()), fresh()]).toEqual(["SIGNER_BUSY", false])
		refuse = false
		expect([await outcome(r.run()), fresh()]).toEqual(["nothing sent: SPEND_SEND_REFUSED", false])
		refuse = true
		expect([await outcome(r.run()), fresh()]).toEqual(["SIGNER_BUSY", true])
		const other = { ...EXIT, payee: A20("bf") as Address }
		const changes: [string, () => Promise<unknown>][] = [
			["another payee", () => r.run(other)],
			["the first form again", () => r.run(EXIT)],
			["another account", () => r.run(EXIT, OTHER_ACCOUNT)],
			[
				"a new connection",
				() => {
					r.reconnect(4)
					return r.run(EXIT, FROM, 4)
				},
			],
		]
		for (const [change, run] of changes) {
			expect(await outcome(run()), change).toBe("SIGNER_BUSY")
			expect(fresh(), change).toBe(true)
		}
	})

	// Fails if a signing step that finds the signer gone, or an S1 by a key the registry does not hold, leaves the page's
	// verdict clear, or if a refusal of this ragequit alone moves it; the enclave's limit for these notes is said in a
	// ragequit's words.
	test.each([
		[
			"a signer gone",
			"SIGNER_UNREACHABLE",
			"unreachable",
			{ sign: (t) => t("{}").then(() => Promise.reject(new SignerUnreachable())) },
		],
		[
			"an unregistered key",
			"SIGNER_UNPINNED",
			"unpinned",
			{ publish: () => Promise.reject(new ValidityRequestError("SIGNER_UNREGISTERED")) },
		],
		["an S1 for another request", "SIGNER_REFUSED", null, { publish: () => Promise.reject(new ValidityRequestError("S1_INVALID")) }],
		[
			"the limit for these notes",
			"RAGEQUIT_CAP_REACHED",
			null,
			{ sign: (t) => t("{}").then(() => ({ ok: false, error: "CAP_REACHED" })) },
		],
	] as [string, string, string | null, RigOptions][])("%s: %s, verdict %s", async (_, code, verdict, o) => {
		const r = rig(o)
		expect(await outcome(r.run())).toBe(code)
		expect(r.sealer.watch.verdict()?.kind ?? null).toBe(verdict)
	})
})
