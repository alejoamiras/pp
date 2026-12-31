/**
 * The fixtures of a screened spend the wallet seals, whatever its kind: the sealing manifest, its link and enclave, a
 * grant, the ASP records the bot serves, an honest wallet that builds what the intent asks, and a rig of fakes that log
 * each step, for the private send's and the private withdrawal's tests; the front, the wallet's answers and the send
 * seam every sealed spend's tests share.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { parseStackManifest, sponsoredFpcAddress, withOneOutputSeed } from "@pp/bridge-core"
import { parseSignedAspLists, verifiedAspRecord } from "@pp/bridge-core/asp-record"
import { signerAddress } from "@pp/bridge-core/policy-signer"
import type { TeePinResult } from "@pp/bridge-core/tee-pin"
import { type LabelPaths, labelPathsIn, labelsOf, type ScreenedIntent, screenedSpendCalls } from "@pp/bridge-core/transfer-payload"
import type { ValidityLink } from "@pp/bridge-core/validity-request"
import {
	type SealedSendRefusal,
	SealSpendResultSchema,
	SendSealedSpendResultSchema,
	SpendIntentV1Schema,
} from "@pp/bridge-core/wallet-schema"
import { aspLeaf, buildLeanImt, combineRoots } from "@pp/bridge-spec"
import { NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import type { LabelState } from "@pp/label-paths"
import type { Hex, PublicClient } from "viem"
import { expect, vi } from "vitest"
import { A20, A32, MANIFEST } from "../build/fixtures/stack-manifest"
import { type CapabilityTargets, stageManifest } from "../data/capabilities"
import { boundTo } from "../data/adapters/aztec"
import { claimSealer } from "../data/adapters/claim-s1"
import { checkRecord } from "../data/adapters/record-check"
import { recordFeed } from "../data/adapters/record-feed"
import { AspRecordRefused } from "../data/adapters/screened-record"
import type { ScreenedDeps } from "../data/adapters/screened-steps"
import type { EnclaveSealer } from "../data/adapters/claim-s1"
import { relaySealed, type SendSeams } from "../data/adapters/spend-s1"
import { AllowListError, codeOf, NothingSent } from "../data/errors"
import type { AllowListView, IntentHooks, Stage } from "../data/ports"
import type { AztecAddress } from "../data/stack-types"
import type { HeldWallet } from "../data/wallet/connector"
import { parseGrant } from "../data/wallet/grant"
import type { Grant } from "../data/wallet/types"
import { ASP_KEY, BINDING, RECORD, served, TIP, TRUST, WINDOW } from "./asp-record"
import { registryReads, treeState } from "./enclave-registration"
import { hubStorage } from "./hub-tee"
import { virtualTimer } from "./timer"

export const PIN = { teeRegistry: A20("1e"), pcr0Hash: A32("3c"), teeL2Recipient: A32("1d") }
const REGISTRY_ARGS = { admin: A32("1a"), poster: A32("1b"), birthIntake: A32("1c"), aspSigner: A20("1f"), aspWindowSec: 900 }
export const SEALING = parseStackManifest({
	...MANIFEST,
	bridge: { ...MANIFEST.bridge, ...PIN, registryArgs: REGISTRY_ARGS, signer: { url: "http://127.0.0.1:40109" } },
})
export const TARGETS = {
	hub: A32("08") as AztecAddress,
	token: A32("09") as AztecAddress,
	sponsoredFpc: (await sponsoredFpcAddress()).toString() as AztecAddress,
	portal: A20("0c") as Hex,
	claimS1: true,
}
export const CORE = {
	chainId: BINDING.chainId,
	rollupVersion: BINDING.rollupVersion,
	...PIN,
	hub: TARGETS.hub,
	token: TARGETS.token,
	portal: A20("07"),
}
/** A link whose registry preimages carry the fixture's ASP key and `windowSec`, so `aspTrustOf` reads `TRUST` from it by default. */
export const linkWith = (windowSec: bigint) =>
	({
		registerIndex: 3n,
		core: CORE,
		proof: {
			hubPreimage: { constructorArgs: [new Fr(1n), new Fr(2n), Fr.fromHexString(BINDING.registry)] },
			aspRegistryPreimage: {
				constructorArgs: [new Fr(1n), new Fr(2n), new Fr(3n), new Fr(BigInt(ASP_KEY.address)), new Fr(windowSec)],
			},
		},
	}) as unknown as ValidityLink
export const LINK = linkWith(WINDOW)
const NODE_INFO = {
	l1ChainId: 31337,
	rollupVersion: 7,
	l1ContractAddresses: { rollupAddress: A20("61"), inboxAddress: A20("62"), outboxAddress: A20("63") },
}
export const ATTESTED = JSON.stringify({ ok: true, result: { userData: { publicKeyX: A32("4a"), publicKeyY: A32("4b") } } })
export const TEE = await signerAddress(async () => ATTESTED)
export const KEY: TeePinResult = {
	ok: true,
	encKey: { x: A32("5a") as Hex, y: A32("5b") as Hex },
	at: { number: 1n, hash: A32("5c") as Hex },
	local: true,
}
export const FROM = A32("1c") as AztecAddress
export const word = (x: bigint) => `0x${x.toString(16).padStart(64, "0")}` as AztecAddress
export const ANCHOR = { number: 5, hash: A32("0e") as Hex }
/** The handle of every spend `honest` seals. */
export const HANDLE = `0x${"cd".repeat(16)}` as Hex
/** The enclave's answer as its front writes it, sealed to the wallet's request: the page carries it unopened. */
export const CIPHERTEXT = "c2VhbGVkIHRvIHRoZSB3YWxsZXQ="
/** The front's answer to a relayed request when the enclave answered. */
export const SEALED = JSON.stringify({ ok: true, ciphertext: CIPHERTEXT })
/** The hash of a send the wallet makes. */
export const TX = A32("0d") as Hex
/** What a label holds unless a rig says otherwise. */
const NOTES = [50n]

/** Everything stage `stage` asks for, as a wallet grants it. */
export function grantOf(targets: CapabilityTargets, stage: Stage = "2b"): Grant {
	const request = stageManifest(stage, targets)
	const granted = request.capabilities.map((c) => (c.type === "accounts" ? { ...c, accounts: [{ item: FROM }] } : c))
	return parseGrant(request, { granted })
}

/**
 * Everything `stage` asks for but `fn`'s scopes, built past `parseGrant`, which drops every scope of a contract when the
 * answer leaves one out: only this grant tells which action's scopes the page checks.
 */
export function grantWithout(fn: string, stage: Stage = "2b"): Grant {
	const grant = grantOf(TARGETS, stage)
	return { ...grant, scopes: new Set([...grant.scopes].filter((k) => !k.endsWith(`|${fn}`))) }
}

export type Tamper = (i: ScreenedIntent, paths: LabelPaths) => [ScreenedIntent, LabelPaths]

/**
 * The test wallet's build for a screened `intent`: each label's path in the record, as `verifiedAspRecord` gives it, in
 * the shared payload; `tamper` changes what it builds from.
 */
export async function honest(intent: string, tamper: Tamper = (i, paths) => [i, paths]): Promise<unknown> {
	const i = SpendIntentV1Schema.parse(JSON.parse(intent))
	if (i.kind === "ragequit") throw new Error("a screened spend asked the wallet for a ragequit")
	const { snapshot } = verifiedAspRecord(parseSignedAspLists(JSON.parse(i.record)), TRUST, TIP)
	const found = labelPathsIn(snapshot, labelsOf(i))
	if (found === undefined) return { ok: false, refusal: "ASP_LABEL_UNLISTED" }
	const calls = await screenedSpendCalls(TARGETS, ...tamper(i, found))
	const tx = withOneOutputSeed(calls, SdkAddress.fromStringUnsafe(TARGETS.token), Fr.fromHexString(i.outputSeed))
	return { ok: true, payload: `0x${"ab".repeat(80)}`, handle: HANDLE, anchor: ANCHOR, tx: { ...tx } }
}

/** The enclave signer's front: the attestation to every plain request, and `answer` to a relayed (`encrypted`) one. */
export const fronting =
	(answer: () => Promise<string> = async () => SEALED) =>
	async (payload: string): Promise<string> =>
		(JSON.parse(payload) as { method?: unknown }).method === "encrypted" ? answer() : ATTESTED

/** The front's answer to a relayed request that it refuses in the clear with `code`. */
export const clear = (code: string): string => JSON.stringify({ ok: false, error: code })

/** The front's refusal `code` in the clear, before the handoff: the wallet gets nothing to open. */
export const inClear = (code: string): { sealedAnswer: () => Promise<string> } => ({ sealedAnswer: async () => clear(code) })

/** A wallet's `sendSealedSpend` as the SDK's proxy hands the page its result: `answer`'s, read by the method's schema. */
export const walletSend =
	(answer: (handle: string, sealed: string) => Promise<unknown> = async () => ({ ok: true, txHash: TX })) =>
	async (handle: string, sealed: string) =>
		SendSealedSpendResultSchema.parseAsync(await answer(handle, sealed))

/** The wallet's `sendSealedSpend` refusing `refusal` past the handoff, an enclave's code it opened among them. */
export const walletRefusing = (refusal: SealedSendRefusal): { sendSealedSpend: () => Promise<unknown> } => ({
	sendSealedSpend: async () => ({ ok: false, refusal }),
})

/**
 * A send seam as `sendThroughWallet` runs a sealed spend: bound to the connection, the hand-off right before the wallet
 * is asked, then `submit`; past the hand-off a `NothingSent` and what `unsent` names sent nothing, and any other failure
 * is unconfirmed. `events` logs `send` at the hand-off.
 */
export const throughWallet =
	(events: string[]): NonNullable<SendSeams["send"]> =>
	async (d, s) => {
		const held = boundTo(d, s.epoch)
		if (s.submit === undefined) throw new Error("a sealed spend goes out through its submit")
		s.handoff()
		events.push("send")
		try {
			return { txHash: (await s.submit(held.wallet)).toString() as Hex, status: "success" }
		} catch (err) {
			if (err instanceof NothingSent) throw err
			const unsent = await s.unsent?.(err, held.kind).catch(() => undefined)
			if (unsent !== undefined) throw new NothingSent(unsent)
			return { status: "unconfirmed" }
		}
	}

/** A record whose pool list holds exactly `labels`, served as signed, and its root for the posted list. */
export function listing(labels: readonly bigint[]): { text: string; root: bigint } {
	const pool = labels.map(aspLeaf)
	const poolRoot = buildLeanImt(pool).root
	const root = combineRoots(poolRoot, RECORD.birthRoot)
	return { text: served({ pool, record: { poolRoot, root } }), root }
}

export type RigOptions = {
	live?: () => boolean
	/** The enclave signer's front, which the check's key read and each relayed request reach; `fronting` by default. */
	front?: (payload: string) => Promise<string>
	/** The default front's answer to the relayed request; `SEALED` by default. */
	sealedAnswer?: () => Promise<string>
	/** What the wallet answers `sendSealedSpend`, before the SDK's schema reads it; a send of `TX` by default. */
	sendSealedSpend?: (handle: string, answer: string) => Promise<unknown>
	notes?: bigint[]
	/** Each label's notes, in place of `notes`. */
	notesOf?: (label: bigint) => bigint[]
	/** The pool labels the served record lists, in place of the fixture's; the posted root follows. */
	listed?: readonly bigint[]
	pin?: TeePinResult
	grant?: Grant
	/** The bot's answer to the record's background read. */
	record?: () => Response
	/** The background read is under way when the spend starts, its download held until the spend waits for it. */
	readUnderWay?: boolean
	/** The ASP registry's window in the link; the fixture's by default. */
	windowSec?: bigint
	/** The tip's time at each read of it, the last one from then on; `null` is a failed read. */
	tips?: readonly (bigint | null)[]
	/** The posted list's answer for the label. */
	posted?: () => Promise<LabelState>
	/** The posted record's Ethereum block; one past the served record's by default, so the served one is older. */
	postedL1Block?: bigint
	/** The posted record's root and prior root; the served record's root and none by default. */
	postedRoot?: bigint
	postedPrior?: bigint
	seal?: (intent: string) => Promise<unknown>
	/** Runs as the wallet registers a contract. */
	register?: () => void
	anchorHash?: Hex
	/** The anchor's time: the enclave's own record checks read the record's age there. */
	anchorSec?: bigint
	/** The next leaf of the anchor's L1→L2 tree; past the enclave's registration by default. */
	treeNext?: bigint
	/** The L1 reads of the enclave's registration; a registry holding it at `REGISTRATION_LEAF` by default. */
	reads?: Pick<PublicClient, "readContract">
} & SendSeams

/**
 * A screened spend's dependencies over fakes that log each step: each read of the live connection (`epoch`), the signer
 * check (`signer`), the link, the registration, the fee payer (`sponsor`), the tip's read, the posted list's answer, the
 * wallet's notes, its seal, the anchor's read, the relay, the hand-off (`send`) and the wallet's send (`wallet-send`),
 * which runs as `sendThroughWallet` hands it the wallet (`throughWallet`). `after` runs a spend
 * once the record's background read (`record`) has, its events cleared, or during it with `readUnderWay`.
 */
export function spendRig(o: RigOptions = {}) {
	const events: string[] = []
	const link = linkWith(o.windowSec ?? WINDOW)
	const listed = o.listed && listing(o.listed)
	const log =
		<A extends unknown[], R>(name: string, f: (...a: A) => R) =>
		(...a: A): R => {
			events.push(name)
			return f(...a)
		}
	const header = {
		getBlockNumber: () => ANCHOR.number,
		hash: async () => Fr.fromHexString(o.anchorHash ?? ANCHOR.hash),
		globalVariables: { timestamp: o.anchorSec ?? TIP },
		state: treeState(o.treeNext),
	}
	const sealer = claimSealer(SEALING, {} as never, {
		node: { getNodeInfo: async () => NODE_INFO, getBlockData: log("anchor", async () => ({ header })) } as never,
		signer: o.front ?? fronting(o.sealedAnswer),
		readPin: log("signer", async () => o.pin ?? KEY),
		link: log("link", async () => link),
	})
	if (!sealer) throw new Error("a manifest naming the signer gives a sealer")
	const wallet = {
		registerContract: log("register", async () => o.register?.()),
		sealSpendRequest: vi.fn(
			log("seal", async (intent: string, _tee: string) =>
				SealSpendResultSchema.parseAsync(JSON.parse(jsonStringify(await (o.seal ?? honest)(intent)))),
			),
		),
		sendSealedSpend: vi.fn(log("wallet-send", walletSend(o.sendSealedSpend))),
	}
	const held = (): HeldWallet => ({ epoch: 3, wallet: wallet as unknown as Wallet, grant: o.grant ?? grantOf(TARGETS), kind: "web" })
	const node = { getContract: async (a: unknown) => ({ address: a }), getPublicStorageAt: log("sponsor", async () => new Fr(10n ** 18n)) }
	const tips = [...(o.tips ?? [TIP])]
	const tip = async (): Promise<AllowListView> => {
		const nowSec = tips.length > 1 ? tips.shift() : tips[0]
		if (nowSec === null || nowSec === undefined) throw new Error("the node did not answer")
		const record = {
			l1Block: o.postedL1Block ?? RECORD.l1Block + 1n,
			root: o.postedRoot ?? listed?.root ?? RECORD.root,
			priorRoot: o.postedPrior ?? 0n,
		}
		return { record: record as never, nowSec }
	}
	const current = log("tip", tip)
	let release = () => {}
	const gate = new Promise<void>((r) => (release = r))
	const bot = log("record", async () => {
		if (o.readUnderWay) await gate
		return (o.record ?? (() => new Response(listed?.text ?? served())))()
	})
	const feed = recordFeed({ link: async () => link, botUrl: "http://bot", fetch: bot as unknown as typeof fetch, timer: virtualTimer() })
	const seams: SendSeams = {
		relay: log("relay", o.relay ?? relaySealed),
		send: o.send ? log("send", o.send) : throughWallet(events),
	}
	const deps: ScreenedDeps & { sealer: Pick<EnclaveSealer, "enclave"> } = {
		sealer,
		aztec: {
			deployment: { hub: TARGETS.hub, token: TARGETS.token, chainId: 31337 },
			node: { ...node, getPublicStorageAt: hubStorage(TARGETS.hub, node.getPublicStorageAt) } as never,
			current: log("epoch", held),
			hubTee: NO_HUB_TEE,
		},
		targets: TARGETS,
		notes: log("notes", async (_from: AztecAddress, label: bigint) => o.notesOf?.(label) ?? o.notes ?? NOTES),
		reads: o.reads ?? registryReads(PIN.teeRegistry, TEE),
		allowList: {
			current,
			check: log("posted", async () => ({ state: await (o.posted ?? (async () => "ABSENT"))() }) as never),
			// As the port: the tip read at the check's turn, and a failed read said as a check that could not run.
			checkRecord: async (c) => {
				const view = await current().catch(() => Promise.reject(new AllowListError("LIST_UNAVAILABLE")))
				return { view, result: checkRecord({ ...c, tipSec: view.nowSec }) }
			},
		},
		record: () => feed.lastRead(),
	}
	const on = (): IntentHooks => ({ epoch: 3, handoff: () => void events.push("page-handoff"), live: o.live ?? (() => true) })
	const after = async <T>(spend: () => Promise<T>): Promise<T> => {
		if (!o.readUnderWay) {
			// A trust the feed refuses leaves nothing held: the spend's own refusal is the one under test.
			await feed.read().catch(() => {})
			events.length = 0
			return spend()
		}
		const reading = feed.read()
		const spending = spend()
		// Past its link and the connection's second read, the spend waits for the read under way.
		await vi.waitFor(() => expect(events.filter((e) => e === "epoch")).toHaveLength(2))
		release()
		await reading
		return spending
	}
	const intents = () => wallet.sealSpendRequest.mock.calls.map(([intent]) => JSON.parse(intent) as Record<string, string>)
	return { deps, sealer, seams, events, wallet, intents, bot, on, after }
}

/** "sent", or the failure's code, `nothing sent: <code>` for one the wallet proved sent nothing. */
export const outcome = (p: Promise<unknown>) =>
	p.then(
		() => "sent",
		(e: unknown) => (e instanceof NothingSent ? `nothing sent: ${codeOf(e.failure)}` : codeOf(e)),
	)

/** The refusal's code and the facts its sentence says; under `nothingSent` for one the wallet proved sent nothing. */
export const refusal = (p: Promise<unknown>) => {
	const said = (e: unknown) => (e instanceof AspRecordRefused ? { code: codeOf(e), ...e.facts } : codeOf(e))
	return p.then(
		() => "sent",
		(e: unknown) => (e instanceof NothingSent ? { nothingSent: said(e.failure) } : said(e)),
	)
}
