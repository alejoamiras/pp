import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { AuthWitness } from "@aztec-labs/aztec.js/authorization"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { Capsule, type ExecutionPayload, HashedValues } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { parseStackManifest, sponsoredFpcAddress, withOneOutputSeed } from "@pp/bridge-core"
import { SignerUnreachable, signerAddress } from "@pp/bridge-core/policy-signer"
import { ragequitCalls } from "@pp/bridge-core/ragequit-payload"
import type { TeePinResult } from "@pp/bridge-core/tee-pin"
import { type ValidityLink, ValidityRequestError } from "@pp/bridge-core/validity-request"
import { SealSpendResultSchema, SPEND_WALLET_REFUSALS, SpendIntentV1Schema } from "@pp/bridge-core/wallet-schema"
import { NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import type { Address, Hex, PublicClient } from "viem"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { A20, A32, MANIFEST } from "../../build/fixtures/stack-manifest"
import type { StackManifestJson } from "../../build/target"
import { type CapabilityTargets, stageManifest } from "../capabilities"
import { anyPageMessageOf, codeOf, NothingSent, SPEND_REFUSAL_MESSAGES, spendRefusalCode } from "../errors"
import type { AztecAddress } from "../stack-types"
import type { HeldWallet } from "../wallet/connector"
import { parseGrant } from "../wallet/grant"
import type { Grant, WalletKind } from "../wallet/types"
import { claimSealer } from "./claim-s1"
import { RAGEQUIT_S1_SENTINEL, type RagequitSeams, ragequitS1, ragequitS1For } from "./ragequit-s1"
import { relaySealed } from "./spend-s1"
import { handled } from "../../test-utils/handled"
import { REGISTRATION_LEAF, registryReads, treeState } from "../../test-utils/enclave-registration"
import { clear, fronting, HANDLE, inClear, SEALED, throughWallet, walletRefusing, walletSend } from "../../test-utils/screened-spend"
import { hubStorage } from "../../test-utils/hub-tee"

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

/** What a wallet answers that grants `targets`' request in full, for `accounts`. */
function grantOf(targets: CapabilityTargets, accounts = [FROM, OTHER_ACCOUNT]): Grant {
	const request = stageManifest("2a", targets)
	const granted = request.capabilities.map((c) => (c.type === "accounts" ? { ...c, accounts: accounts.map((item) => ({ item })) } : c))
	return parseGrant(request, { granted })
}

/** Holds the page's own build of the payload once armed, so a test can act while the payload check awaits. */
const payloadCheck = vi.hoisted(() => ({ armed: false, reached: () => {}, held: Promise.resolve() }))
vi.mock("@pp/bridge-core/ragequit-payload", async (original) => {
	const real = await original<typeof import("@pp/bridge-core/ragequit-payload")>()
	return {
		...real,
		ragequitCalls: async (...a: Parameters<typeof real.ragequitCalls>) => {
			const calls = await real.ragequitCalls(...a)
			if (payloadCheck.armed) {
				payloadCheck.armed = false
				payloadCheck.reached()
				await payloadCheck.held
			}
			return calls
		},
	}
})

type RigOptions = {
	/** The page's hold on the attempt (`RagequitHooks.live`); live by default. */
	live?: () => boolean
	/** The label's note values the wallet reports. */
	notes?: bigint[]
	pin?: TeePinResult
	/** The claims sealer's read of the link. */
	link?: () => Promise<ValidityLink>
	/** The live connection's epoch at each read of it, the last one from then on. */
	epochs?: readonly number[]
	grant?: Grant
	/** The SponsoredFPC's fee-juice balance. */
	balance?: bigint
	/** What the wallet answers `sealSpendRequest`, before the SDK's schema reads it; it builds the intent's payload else. */
	seal?: (intent: string) => Promise<unknown>
	/** The hash the page's node gives the block at the anchor's number. */
	anchorHash?: Hex
	/** The page's node's answer to the anchor's read, in place of the block at the anchor. */
	blockData?: () => Promise<unknown>
	/** The next leaf of the anchor's L1→L2 tree; past the enclave's registration by default. */
	treeNext?: bigint
	/** The L1 reads of the enclave's registration; a registry holding it at `REGISTRATION_LEAF` by default. */
	reads?: Pick<PublicClient, "readContract">
	kind?: WalletKind
	/** The page's hook as the send is handed to the wallet. */
	handoff?: () => void
	/** The front's answer to the relayed request; `SEALED` by default. */
	sealedAnswer?: () => Promise<string>
	/** What the wallet answers `sendSealedSpend`, before the SDK's schema reads it; a sent transaction by default. */
	sendSealedSpend?: (handle: string, answer: string) => Promise<unknown>
	/** The real `sendThroughWallet` in place of the send seam; this node reads no receipt, so the wallet's send must fail. */
	real?: boolean
} & RagequitSeams

/** The wallet's honest answer: the payload `sealSpendRequest` builds for `intent`, as the test wallet builds it. */
async function honest(intent: string): Promise<unknown> {
	const i = SpendIntentV1Schema.parse(JSON.parse(intent))
	if (i.kind !== "ragequit") throw new Error("the ragequit asked the wallet for another spend")
	const [exit] = i.exits
	const calls = await ragequitCalls(TARGETS, { payee: exit.payee, amount: exit.amount, label: BigInt(exit.label) })
	const tx = withOneOutputSeed(calls, SdkAddress.fromStringUnsafe(TARGETS.token), Fr.fromHexString(i.outputSeed))
	return { ok: true, payload: `0x${"ab".repeat(80)}`, handle: HANDLE, anchor: ANCHOR, tx: { ...tx } }
}

/**
 * The page's ragequit over fakes that log each step: each read of the live connection (`epoch`), the wallet's notes, the
 * claims sealer's signer check (`signer`) and link read, each registration, the fee payer's read (`sponsor`), the
 * wallet's seal, the anchor's read, the relay, the hand-off (`send`) and the wallet's send (`wallet-send`).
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
			getBlockData: log(
				"anchor",
				o.blockData ??
					(async () => ({
						header: {
							getBlockNumber: () => ANCHOR.number,
							hash: async () => Fr.fromHexString(o.anchorHash ?? ANCHOR.hash),
							state: treeState(o.treeNext),
						},
					})),
			),
		} as never,
		signer: fronting(o.sealedAnswer),
		readPin: log("signer", async () => o.pin ?? KEY),
		link: log("link", o.link ?? (async () => LINK)),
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
		sendSealedSpend: vi.fn(log("wallet-send", walletSend(o.sendSealedSpend))),
		sendTx: vi.fn(async () => Promise.reject(new Error("a sealed spend never goes out through sendTx"))),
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
	const seams: RagequitSeams = {
		relay: log("relay", o.relay ?? relaySealed),
		...(o.real ? {} : { send: o.send ? log("send", o.send) : throughWallet(events) }),
	}
	const { ragequit: quit, forget } = ragequitS1(
		{
			sealer,
			aztec: {
				deployment: { hub: TARGETS.hub, token: TARGETS.token, chainId: 31337 },
				node: { ...node, getPublicStorageAt: hubStorage(TARGETS.hub, node.getPublicStorageAt) } as never,
				current: log("epoch", held),
				hubTee: NO_HUB_TEE,
			},
			targets: TARGETS,
			notes: log("notes", async () => o.notes ?? [EXIT.amount]),
			reads: o.reads ?? registryReads(PIN.teeRegistry, TEE),
		},
		seams,
	)
	/** The output seed of each intent the wallet was asked to seal. */
	const seeds = () => wallet.sealSpendRequest.mock.calls.map(([intent]) => JSON.parse(intent).outputSeed as string)
	const run = (exit = EXIT, from = FROM, epoch = 3) =>
		quit(from, exit, { epoch, handoff: o.handoff ?? (() => {}), live: o.live ?? (() => true) })
	/** A new connection, with epoch `epoch`. */
	const reconnect = (epoch: number) => {
		epochs = [epoch]
	}
	return { run, reconnect, forget, events, sealer, wallet, seeds }
}

/** A promise a test lets go of, and one that resolves once the code under test reaches it. */
function held() {
	let reach = () => {}
	const reached = new Promise<void>((r) => {
		reach = r
	})
	let release = () => {}
	const gate = new Promise<void>((r) => {
		release = r
	})
	return { reach, reached, held: gate, release }
}

/** An attempt held at its link read, inside its admission, while the page drops the kept seed; then let go. */
async function overtaken(o: RigOptions = {}) {
	let reached = () => {}
	const atLink = new Promise<void>((resolve) => {
		reached = resolve
	})
	let release = () => {}
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	const r = rig({
		...o,
		link: async () => {
			reached()
			await held
			return LINK
		},
	})
	const stale = handled(r.run())
	await atLink
	r.forget()
	release()
	return { r, stale }
}

const outcome = (p: Promise<unknown>) =>
	p.then(
		() => "sent",
		(e: unknown) => (e instanceof NothingSent ? `nothing sent: ${codeOf(e.failure)}` : codeOf(e)),
	)

/** The intent's payload but for the hub's ragequit call, of another amount: its output seed and every other part stay. */
const anotherExit = async (intent: string) => {
	const answer = (await honest(intent)) as { tx: ExecutionPayload }
	const { calls } = await ragequitCalls(TARGETS, { ...EXIT, amount: EXIT.amount - 1n })
	return { ...answer, tx: { ...answer.tx, calls } }
}

const STEPS = [
	"epoch",
	"notes",
	"signer",
	"link",
	"epoch",
	"register",
	"register",
	"sponsor",
	"epoch",
	"seal",
	"anchor",
	"relay",
	"epoch",
	"send",
	"wallet-send",
]

/** Nine notes whose largest-first sum meets the amount only with all nine: two burns, more than one ragequit call. */
const TWO_CHUNKS = [10n, ...Array.from({ length: 8 }, () => 5n)]

describe("the page's ragequit through the wallet's seal", () => {
	// Fails if a step runs out of the order that keeps each one before anything it could spend, if the notes are read from
	// a wallet other than the connection's, if the wallet is asked before the page's signer check named its enclave, if a
	// failed link read can stand in for the check's refusal, or if a step's refusal lets any later step run: only the last
	// sends, and no step before the relay spends one of the enclave's few signatures for these notes.
	test.each([
		["passes every step", "sent", {}, STEPS],
		["another connection before the notes are read", "CONTEXT_CHANGED", { epochs: [4] }, STEPS.slice(0, 1)],
		["notes that make more than one chunk", "NO_EXACT_CHUNKS", { notes: TWO_CHUNKS }, STEPS.slice(0, 2)],
		["an enclave the pin does not trust", "SIGNER_UNTRUSTED", { pin: { ok: false, refusal: "PCR0_REFUSED" } }, STEPS.slice(0, 3)],
		[
			"an enclave the pin does not trust, beside a link that does not derive",
			"SIGNER_UNTRUSTED",
			{ pin: { ok: false, refusal: "PCR0_REFUSED" }, link: () => Promise.reject(new ValidityRequestError("INSTANCE_MISMATCH")) },
			STEPS.slice(0, 3),
		],
		["another connection at the grant", "CONTEXT_CHANGED", { epochs: [3, 4] }, STEPS.slice(0, 5)],
		["a grant without the S1's emit_validity", "NOT_GRANTED", { grant: grantOf({ ...TARGETS, claimS1: false }) }, STEPS.slice(0, 5)],
		["an empty fee payer", "SPONSOR_EMPTY", { balance: 0n }, STEPS.slice(0, 8)],
		["another connection at the seal", "CONTEXT_CHANGED", { epochs: [3, 3, 4] }, STEPS.slice(0, 9)],
		["a wallet that refuses the build", "SPEND_BUSY", { seal: async () => ({ ok: false, refusal: "SPEND_BUSY" }) }, STEPS.slice(0, 10)],
		["a payload of another exit", "SPEND_MISMATCH", { seal: anotherExit }, STEPS.slice(0, 10)],
		["an anchor the page's node holds another block at", "RPC_INCONSISTENT", { anchorHash: A32("0f") as Hex }, STEPS.slice(0, 11)],
		["an anchor before the enclave key reached Aztec", "SIGNER_KEY_PENDING", { treeNext: REGISTRATION_LEAF }, STEPS.slice(0, 11)],
		["a failed read of the anchor", "RPC_FAILED", { blockData: () => Promise.reject(new Error("socket hang up")) }, STEPS.slice(0, 11)],
		["an S1 for another request, as the wallet checks it", "nothing sent: SIGNER_REFUSED", walletRefusing("S1_INVALID"), STEPS],
		["another connection at the send", "CONTEXT_CHANGED", { epochs: [3, 3, 3, 4], real: true }, STEPS.slice(0, 13)],
	] as [string, string, RigOptions, readonly string[]][])("%s: %s", async (_, code, o, steps) => {
		const r = rig(o)
		expect(await outcome(r.run())).toBe(code)
		expect(r.events).toEqual(steps)
		if (steps.includes("seal")) expect(r.wallet.sealSpendRequest.mock.calls[0]?.[1]).toBe(TEE)
	})

	// Fails if the payload check lets through a wallet's payload that differs from the intent's in any one part: a call
	// beyond the sponsor's and the hub's ragequit, another fee payer, an output seed other than the intent's or a capsule
	// beside it, an auth witness, or extra hashed args. Each sends nothing and spends no signature.
	test.each([
		["a call beyond the two", async (tx: ExecutionPayload) => ({ ...tx, calls: [...tx.calls, tx.calls[1]] })],
		["another fee payer", async (tx: ExecutionPayload) => ({ ...tx, feePayer: SdkAddress.fromStringUnsafe(TARGETS.token) })],
		[
			"the output seed capsule carrying another seed",
			async (tx: ExecutionPayload) => ({ ...withOneOutputSeed(tx, SdkAddress.fromStringUnsafe(TARGETS.token), new Fr(7n)) }),
		],
		[
			"a capsule beside the output seed's",
			async (tx: ExecutionPayload) => ({
				...tx,
				capsules: [...tx.capsules, new Capsule(SdkAddress.fromStringUnsafe(TARGETS.token), new Fr(1n), [new Fr(2n)])],
			}),
		],
		["an auth witness", async (tx: ExecutionPayload) => ({ ...tx, authWitnesses: [new AuthWitness(new Fr(1n), [new Fr(2n)])] })],
		["extra hashed args", async (tx: ExecutionPayload) => ({ ...tx, extraHashedArgs: [await HashedValues.fromArgs([new Fr(1n)])] })],
	])("a payload with %s: SPEND_MISMATCH", async (_, edit) => {
		const seal = async (intent: string) => {
			const answer = (await honest(intent)) as { tx: ExecutionPayload }
			return { ...answer, tx: await edit(answer.tx) }
		}
		const r = rig({ seal })
		expect(await outcome(r.run())).toBe("SPEND_MISMATCH")
		expect(r.events).toEqual(STEPS.slice(0, 10))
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
		expect(r.events).toEqual(STEPS.slice(0, 10))
	})

	// Fails if a sealed send the wallet refused with a code that sends nothing reads as one that may be out, which holds
	// the account, whatever the kind of wallet, or if its uncertain send, a lost reply, or another method's absence reads
	// as nothing sent; if a send goes out through `sendTx`; or if any of them leaves the seed kept, since the wallet
	// ended its spend or may have sent it.
	const missing = (text: string) => ({ sendSealedSpend: () => Promise.reject(new Error(JSON.stringify(text))) })
	test.each<[string, WalletKind, string, Partial<RigOptions>]>([
		["refuses it", "web", "nothing sent: SPEND_SEND_REFUSED", walletRefusing("SPEND_SEND_REFUSED")],
		["refuses it", "extension", "nothing sent: SPEND_SEND_REFUSED", walletRefusing("SPEND_SEND_REFUSED")],
		["does not send that exit", "web", "nothing sent: SPEND_EXIT_UNSUPPORTED", walletRefusing("SPEND_EXIT_UNSUPPORTED")],
		["is held by an earlier send", "web", "nothing sent: SPEND_WALLET_STUCK", walletRefusing("SPEND_WALLET_STUCK")],
		["holds no spend for the handle", "web", "nothing sent: SPEND_UNKNOWN", walletRefusing("SPEND_UNKNOWN")],
		[
			"has no such method, as the SDK's iframe handler says",
			"web",
			"nothing sent: SPEND_SEAL_MISSING",
			missing("Unknown wallet method: sendSealedSpend"),
		],
		[
			"has no such method, as the kit's plain wallet says",
			"web",
			"nothing sent: SPEND_SEAL_MISSING",
			missing("Unsupported wallet method: sendSealedSpend"),
		],
		["lacks another method", "web", "unconfirmed", missing("Unknown wallet method: sealSpendRequest")],
		["may have sent it", "web", "unconfirmed", walletRefusing("SPEND_SEND_UNCERTAIN")],
		["loses its reply", "web", "unconfirmed", { sendSealedSpend: () => Promise.reject(new Error("the wallet's socket closed")) }],
	])("a wallet whose sealed send %s (%s) reads as %s", async (_, kind, read, o) => {
		const r = rig({ ...o, kind, real: true })
		const sent = r.run()
		if (read === "unconfirmed") await expect(sent).resolves.toEqual({ status: "unconfirmed" })
		else expect(await outcome(sent)).toBe(read)
		expect(r.events.at(-1)).toBe("wallet-send")
		expect(r.wallet.sendTx).not.toHaveBeenCalled()
		await outcome(r.run())
		const [first, retry] = r.seeds()
		expect(retry).not.toBe(first)
	})

	// Fails if a refusal past the handoff that ends the wallet's spend keeps the seed, so the retry is an intent the wallet
	// answers from its ended entry, or a transient one draws a new seed, so the wallet seals again and the enclave counts
	// another of these notes' signatures.
	test.each([
		["S1_INVALID", "nothing sent: SIGNER_REFUSED", false],
		["SPEND_UNKNOWN", "nothing sent: SPEND_UNKNOWN", false],
		["BUSY", "nothing sent: SIGNER_BUSY", true],
		["UNAVAILABLE", "nothing sent: SIGNER_BUSY", true],
		["L1_UNAVAILABLE", "nothing sent: RPC_FAILED", true],
	] as const)("the wallet's %s past the handoff reads as %s, and keeps the seed: %s", async (refusal, read, kept) => {
		const r = rig(walletRefusing(refusal))
		expect(await outcome(r.run())).toBe(read)
		await outcome(r.run())
		const [first, retry] = r.seeds()
		expect(retry === first).toBe(kept)
	})

	// Fails if a refusal the front gives in the clear keeps the seed when its code ends the spend, so the retry is an intent
	// the wallet answers from a spend this enclave refused, or drops it when the code is transient, the answer was no
	// front's code (malformed: the same sealed request asked again costs no new digest) or the transport failed, so the
	// wallet seals again and the enclave counts another of these notes' signatures.
	test.each<[string, string, boolean, () => Promise<string>]>([
		["policy code", "SIGNER_REFUSED", false, async () => clear("S1_UNBALANCED")],
		["malformed answer", "SIGNER_REFUSED", true, async () => "{"],
		["BUSY", "SIGNER_BUSY", true, async () => clear("BUSY")],
		["UNAVAILABLE", "SIGNER_BUSY", true, async () => clear("UNAVAILABLE")],
		["failed transport", "NOT_SENT", true, () => Promise.reject(new Error("socket hang up"))],
	])("the front's %s before the handoff reads as %s, and keeps the seed: %s", async (_, read, kept, sealedAnswer) => {
		const r = rig({ sealedAnswer })
		expect(await outcome(r.run())).toBe(read)
		await outcome(r.run())
		const [first, retry] = r.seeds()
		expect(retry === first).toBe(kept)
	})

	// Fails if a seal refused because the spend its seed was kept for ended keeps that seed, so the retry asks for the ended
	// spend again; or if another seal refusal drops it, so a retry asks for another spend.
	test.each([
		["SPEND_ENDED", false],
		["SPEND_BUSY", true],
	] as const)("a seal refused with %s keeps the seed: %s", async (refusal, kept) => {
		const r = rig({ seal: async () => ({ ok: false, refusal }) })
		expect(await outcome(r.run())).toBe(refusal)
		await outcome(r.run())
		const [first, retry] = r.seeds()
		expect(retry === first).toBe(kept)
	})

	// Fails if an intent the page dropped (a closed dialog) as the wallet is handed its send, or while the wallet sends it,
	// keeps its seed after a transient refusal: the next attempt would reuse a seed the page let go of.
	test.each(["as the wallet is handed the send", "while the wallet sends"])(
		"an intent dropped %s keeps no seed, even after a transient refusal",
		async (when) => {
			let live = true
			const close = () => {
				live = false
			}
			const r = rig({
				live: () => live,
				...(when === "while the wallet sends" ? {} : { handoff: close }),
				sendSealedSpend: async () => {
					close()
					return { ok: false, refusal: "BUSY" }
				},
			})
			expect(await outcome(r.run())).toBe("nothing sent: SIGNER_BUSY")
			live = true
			await outcome(r.run())
			const [first, retry] = r.seeds()
			expect(retry).not.toBe(first)
		},
	)

	// Fails if a repeat of a ragequit the wallet sealed draws a new seed, which makes the wallet build and seal again and
	// can spend another of the enclave's signatures for these notes, or if a seed outlives a stale anchor, a send handed
	// to the wallet, the connection, or the account and form it was drawn for.
	test("keeps one seed per intent until a stale anchor, a send, another connection, account or form", async () => {
		let anchorHash: Hex = A32("0f") as Hex
		let refuse = true
		const r = rig({
			sealedAnswer: async () => (refuse ? clear("BUSY") : SEALED),
			...walletRefusing("SPEND_SEND_REFUSED"),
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

	// Fails if the page's own drop of the kept seed, which a disconnect, an account change and a form edit each make with
	// no ragequit between, leaves a repeat of the same intent on the old seed.
	test("draws a new seed for the same intent once the page drops the kept one", async () => {
		const r = rig(inClear("BUSY"))
		const fresh = () => {
			const all = r.seeds()
			return all.at(-1) !== all.at(-2)
		}
		expect(await outcome(r.run())).toBe("SIGNER_BUSY")
		expect([await outcome(r.run()), fresh()]).toEqual(["SIGNER_BUSY", false])
		r.forget()
		expect([await outcome(r.run()), fresh()]).toEqual(["SIGNER_BUSY", true])
	})

	// Fails if an attempt the page's drop overtook while it waited for its admission writes a seed back, which the next
	// attempt of the same intent would then take in place of drawing its own.
	test("a drop while an attempt waits for its admission leaves no seed for the next attempt", async () => {
		const drawn = vi.spyOn(Fr, "random")
		onTestFinished(() => drawn.mockRestore())
		const { r, stale } = await overtaken(inClear("BUSY"))
		await outcome(stale)
		drawn.mockClear()
		expect(await outcome(r.run())).toBe("SIGNER_BUSY")
		expect(drawn.mock.results.map((d) => String(d.value))).toContain(r.seeds().at(-1))
	})

	// Fails if an attempt the page's drop overtook after its seal drops the kept seed of a newer attempt of the same
	// intent when its own anchor turns out stale, so the newer one's repeat draws a fresh seed and spends another signature.
	test("an attempt a drop overtook after its seal leaves a newer attempt's kept seed alone", async () => {
		let reads = 0
		let release = () => {}
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		let reached = () => {}
		const atAnchor = new Promise<void>((resolve) => {
			reached = resolve
		})
		const header = (hash: string) => ({
			header: { getBlockNumber: () => ANCHOR.number, hash: async () => Fr.fromHexString(hash), state: treeState() },
		})
		const r = rig({
			...inClear("BUSY"),
			blockData: async () => {
				if (++reads > 1) return header(ANCHOR.hash)
				reached()
				await held
				return header(A32("0f"))
			},
		})
		const stale = handled(r.run())
		await atAnchor
		r.forget()
		expect(await outcome(r.run())).toBe("SIGNER_BUSY")
		release()
		expect(await outcome(stale)).toBe("RPC_INCONSISTENT")
		expect(await outcome(r.run())).toBe("SIGNER_BUSY")
		const [, newer, repeat] = r.seeds()
		expect(repeat).toBe(newer)
	})

	// Fails if an attempt the page's drop overtook while it waited for its admission goes on to ask the wallet to build and
	// seal, for a form, account or connection the page has left.
	test("an attempt a drop overtook during its admission stops with nothing sent before the wallet's seal", async () => {
		const { r, stale } = await overtaken()
		expect(await outcome(stale)).toBe("CONTEXT_CHANGED")
		expect(r.wallet.sealSpendRequest).not.toHaveBeenCalled()
		expect(r.events).toEqual(STEPS.slice(0, 8))
	})

	// Fails if a drop while the wallet seals lets that attempt reach the signing request: it would spend one of the
	// enclave's few signatures for these notes on an intent the page no longer holds.
	test("an attempt a drop overtook during the wallet's seal stops before the enclave signs", async () => {
		let forget = () => {}
		const r = rig({
			seal: async (intent) => {
				forget()
				return honest(intent)
			},
		})
		forget = r.forget
		expect(await outcome(r.run())).toBe("CONTEXT_CHANGED")
		expect(r.events).toEqual(STEPS.slice(0, 10))
	})

	// Fails if a drop while the enclave is asked keeps a signer gone from the page's verdict on it, or if that failure
	// outranks the drop: the page would keep a signer it found gone, or say why a ragequit it already dropped did not go.
	test("a drop while the relay finds the signer gone reads as dropped, with the verdict unreachable", async () => {
		let forget = () => {}
		const r = rig({
			sealedAnswer: async () => {
				forget()
				throw new SignerUnreachable()
			},
		})
		forget = r.forget
		expect(await outcome(r.run())).toBe("CONTEXT_CHANGED")
		expect(r.sealer.watch.verdict()?.kind ?? null).toBe("unreachable")
		expect(r.events.at(-1)).toBe("relay")
	})

	// Fails if the send's own deadline does not reach the page's hold: a dropped ragequit would keep its account closed,
	// leaving to Ethereum included, until a reload.
	test("hands the send's own deadline to the caller", async () => {
		const unconfirmed = { status: "unconfirmed" as const, txHash: A32("dd") as Hex, expiresAt: 1_700_000_600n }
		await expect(rig({ send: async () => unconfirmed }).run()).resolves.toEqual(unconfirmed)
	})

	// Fails if a ragequit is given the screened window as its deadline: its S1 bounds no expiry, so the hold would end
	// while the transaction can still land.
	test("makes up no deadline the pool did not list, since a ragequit's S1 sets none", async () => {
		const unconfirmed = { status: "unconfirmed" as const, txHash: A32("dd") as Hex }
		await expect(rig({ send: async () => unconfirmed }).run()).resolves.toEqual(unconfirmed)
	})

	// Fails if a drop of the intent while the payload is checked, or while the anchor is read, lets that attempt reach the
	// signing request: it would spend one of the enclave's few signatures for these notes on an intent the page dropped.
	test.each(["the payload check", "the anchor's read, which then finds the anchor"])(
		"an attempt a drop overtook during %s stops before the enclave signs",
		async (during) => {
			const gate = held()
			let r: ReturnType<typeof rig>
			if (during === "the payload check") {
				r = rig({
					seal: async (intent) => {
						const answer = await honest(intent)
						Object.assign(payloadCheck, { armed: true, reached: gate.reach, held: gate.held })
						return answer
					},
				})
			} else {
				const header = { getBlockNumber: () => ANCHOR.number, hash: async () => Fr.fromHexString(ANCHOR.hash), state: treeState() }
				r = rig({
					blockData: async () => {
						gate.reach()
						await gate.held
						return { header }
					},
				})
			}
			const attempt = r.run()
			await gate.reached
			r.forget()
			gate.release()
			expect(await outcome(attempt)).toBe("CONTEXT_CHANGED")
			expect(r.events).toEqual(STEPS.slice(0, 11))
		},
	)

	// Fails if an attempt dropped during its relay is still handed to the wallet: the page would send an intent it
	// dropped, the account change or edit that dropped it notwithstanding.
	test("an attempt a drop overtook during its relay sends nothing", async () => {
		const gate = held()
		const r = rig({
			sealedAnswer: async () => {
				gate.reach()
				await gate.held
				return SEALED
			},
		})
		const attempt = r.run()
		await gate.reached
		r.forget()
		gate.release()
		expect(await outcome(attempt)).toBe("CONTEXT_CHANGED")
		expect(r.events).toEqual(STEPS.slice(0, 13))
		expect(r.wallet.sendSealedSpend).not.toHaveBeenCalled()
	})

	// Fails if an attempt the page dropped before the adapter began, as a drop while the ragequit's chunk first loads is,
	// asks the wallet to seal: the page's own hold reads false from the Confirm on, whatever the adapter kept.
	test("an attempt the page dropped before it began asks the wallet nothing", async () => {
		const r = rig({ live: () => false })
		expect(await outcome(r.run())).toBe("CONTEXT_CHANGED")
		expect(r.wallet.sealSpendRequest).not.toHaveBeenCalled()
		expect(r.events).toEqual(STEPS.slice(0, 8))
	})

	// Fails if a read of the anchor, or of the enclave's registration, that failed on its way drops the seed, which proves
	// nothing about the chain: the retry would make the wallet build and seal again, and could spend another of the
	// enclave's signatures.
	test.each([
		[
			"the anchor",
			(failing: () => boolean): RigOptions => ({
				blockData: async () =>
					failing()
						? Promise.reject(new Error("socket hang up"))
						: {
								header: {
									getBlockNumber: () => ANCHOR.number,
									hash: async () => Fr.fromHexString(ANCHOR.hash),
									state: treeState(),
								},
							},
			}),
		],
		[
			"the enclave's registration",
			(failing: () => boolean): RigOptions => {
				const registry = registryReads(PIN.teeRegistry, TEE)
				const readContract = (async (call: Parameters<PublicClient["readContract"]>[0]) =>
					failing() ? Promise.reject(new Error("socket hang up")) : registry.readContract(call)) as never
				return { reads: { readContract } }
			},
		],
	] as [string, (failing: () => boolean) => RigOptions][])("keeps the seed across a failed read of %s", async (_, options) => {
		let fail = true
		const r = rig(options(() => fail))
		expect(await outcome(r.run())).toBe("RPC_FAILED")
		fail = false
		expect(await outcome(r.run())).toBe("sent")
		const [first, second] = r.seeds()
		expect(second).toBe(first)
	})

	// Fails if a signing step that finds the signer gone, or a wallet whose check finds the enclave's key unregistered,
	// leaves the page's verdict clear, or if a refusal of this ragequit alone, an S1 by another signer among them, moves
	// it; the enclave's limit for these notes, which reaches the page in the wallet's answer, is said in a ragequit's words.
	test.each([
		["a signer gone", "SIGNER_UNREACHABLE", "unreachable", { sealedAnswer: () => Promise.reject(new SignerUnreachable()) }],
		["an S1 for another request", "nothing sent: SIGNER_REFUSED", null, walletRefusing("S1_INVALID")],
		["an enclave key the registry does not hold", "nothing sent: SIGNER_UNPINNED", "unpinned", walletRefusing("SIGNER_UNREGISTERED")],
		["the limit for these notes", "nothing sent: RAGEQUIT_CAP_REACHED", null, walletRefusing("CAP_REACHED")],
	] as [string, string, string | null, RigOptions][])("%s: %s, verdict %s", async (_, code, verdict, o) => {
		const r = rig(o)
		expect(await outcome(r.run())).toBe(code)
		expect(r.sealer.watch.verdict()?.kind ?? null).toBe(verdict)
	})
})

describe("ragequitS1For", () => {
	const { bot: _bot, ...PAGE } = MANIFEST
	/** The manifest as the build hands it to the page: no bot, and a signer only beside its pin and registry arguments. */
	const manifest = (signer?: { url: string }): StackManifestJson => ({
		...PAGE,
		version: 1,
		bridge: { ...PAGE.bridge, ...(signer && { ...PIN, registryArgs: REGISTRY_ARGS, signer }) },
	})
	test("leaves a build naming no signer to the exits adapter, refuses a signer build without a sealer, and returns a ragequit and a forget with one", () => {
		const { sealer } = rig()
		const deps = { aztec: {} as never, targets: TARGETS, notes: async () => [], reads: {} as never }
		const signerBuild = manifest({ url: "http://127.0.0.1:40109" })
		expect(ragequitS1For(manifest(), { ...deps, sealer })).toBeUndefined()
		expect(() => ragequitS1For(signerBuild, { ...deps, sealer: undefined })).toThrow(RAGEQUIT_S1_SENTINEL)
		const sealed = Object.entries(ragequitS1For(signerBuild, { ...deps, sealer }) ?? {})
		expect(Object.fromEntries(sealed.map(([k, v]) => [k, typeof v]))).toEqual({ forget: "function", ragequit: "function" })
	})
})
