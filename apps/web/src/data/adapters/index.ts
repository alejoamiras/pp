/**
 * The stack behind `#data`: the deployment and endpoints from the build's stack target, the asset's
 * pinned decimals and symbol as the factory's registration confirms them, Ethereum through the page's injected wallet, chain time from both chains, the owner's session over
 * pool-client and the bridge client, the token's views, its checked spends and the ragequit through
 * the connected Aztec wallet, payment requests through it and the node, exit tickets over the bridge
 * client, and the allow list from the registry's record and the bot's snapshots, checked in a worker.
 *
 * Everything that carries aztec.js, the contract artifacts, the bridge client or the allow list's
 * reader loads on first use, so the main chunk stays free of them. A failed load is not kept here: the
 * next call runs it again.
 */
import { CHECKED_HUB } from "#checked-hub"
import { demoSender } from "#demo-sender"
import { getAddress } from "viem"
import { claimsPublishS1, exitsCosigned, target } from "../../target"
import { stageManifest } from "../capabilities"
import { importChunk, loadOnce } from "../lazy"
import { parseAztecAddress } from "../parse"
import type { AllowListPort, AztecPort, Deployment, ExitPort, ReceiptPort, SessionPort } from "../ports"
import { MAX_EXIT_LABELS_PER_TX } from "../chunks"
import { checkedBatch, MAX_SEALED_EXIT_LABELS } from "../send-plan"
import { watchRelay } from "../signer-verdict"
import type { DataSource, SeedHold } from "../source"
import type { AztecAddress } from "../stack-types"
import { browserTimer } from "../timer"
import { walletWaits } from "../wallet-waits"
import type { HeldWallet, RealConnector } from "../wallet/connector"
import { loadRealConnector } from "../wallet/load"
import type { AztecDeps, AztecViews, HubTee } from "./aztec"
import { stackClock } from "./clock"
import { type InjectedWallet, stackL1 } from "./l1"
import type { SealedRagequit } from "./ragequit-s1"
import type { SealedExit } from "./screened-exit-s1"
import type { SealedSend } from "./screened-s1"
import type { ScreenedDeps } from "./screened-steps"
import { readToken } from "./token"

const stack = target.stack
if (stack === null) throw new Error("a stack build was built without a stack target")
const { manifest } = stack

function aztecAddress(value: string, field: string): AztecAddress {
	const parsed = parseAztecAddress(value)
	if (parsed === null) throw new Error(`stack target: ${field} is not an Aztec address`)
	return parsed
}

/** The deployment as the manifest names it; the asset's decimals and symbol are confirmed against the chain at load. */
const deployment: Omit<Deployment, "decimals" | "symbol"> = {
	id: `${manifest.chainId}:${manifest.bridge.portal.toLowerCase()}:${manifest.bridge.hub.toLowerCase()}`,
	chainId: manifest.chainId,
	stage: "2e",
	portal: getAddress(manifest.bridge.portal),
	hub: aztecAddress(manifest.bridge.hub, "bridge.hub"),
	token: aztecAddress(manifest.bridge.token, "bridge.token"),
	sponsoredFpc: aztecAddress(stack.sponsoredFpc, "sponsoredFpc"),
	...(claimsPublishS1 ? { claimS1: true } : {}),
	...(CHECKED_HUB ? { checkedHub: CHECKED_HUB } : {}),
	...(exitsCosigned ? {} : { noExitCosigner: true }),
}
/** The ASP root registry: its record for the allow list, its birth intake for shields, openings and payments. */
const registry = aztecAddress(manifest.bridge.registry, "bridge.registry")

/**
 * The hub the build takes: on one that sends, the manifest's TEE pair where the page seals claims' S1s and an unchecked
 * hub (`null`) on every other; on one without an exit co-signer, which sends nothing, a hub of either kind.
 */
function hubTeeOf(b: typeof manifest.bridge): HubTee | "either" | null {
	const pair = b.teeRegistry && b.teeL2Recipient ? { teeRegistry: b.teeRegistry, teeL2Recipient: b.teeL2Recipient } : null
	if (b.signer && !pair) throw new Error("stack target: names an enclave signer without the hub's TEE pair")
	if (!exitsCosigned) return "either"
	return b.signer ? pair : null
}
const hubTee = hubTeeOf(manifest.bridge)

// A local-stack build bundles the demo sender here; every other build bundles the throwing stub.
const demo = stack.demoSender
	? demoSender({ l1RpcUrl: manifest.l1Rpc, chainId: manifest.chainId, portal: deployment.portal, address: getAddress(stack.demoSender) })
	: null
const waits = walletWaits(browserTimer)
const l1 = stackL1(target, (globalThis as { ethereum?: InjectedWallet }).ethereum, demo, waits)

/** One connector per page: the adapters send only through the wallet it holds for the live connection. */
let connector: RealConnector | null = null
const loadConnector = loadOnce(() => loadRealConnector(stageManifest(deployment.stage, deployment), waits).then((c) => (connector = c)))
const current = (): HeldWallet | null => connector?.current() ?? null

// One import shared by every concurrent caller: vitest's mocker hands a second import of a mocked module, made from the
// same module while the first is pending, the real one.
const sessionChunk = loadOnce(() => importChunk(import("./session")))
/** The page's signer verdict: the sealer's, once it loads, and clear before, when no check has run. */
const signer = watchRelay()
/** The claims sealer, where the manifest names the enclave signer: it seals claims' S1s. */
const loadSealer = loadOnce(() =>
	sessionChunk()
		.then((m) => m.claimSealerFor(manifest, l1.reads))
		.then((sealer) => {
			if (sealer) signer.attach(sealer.watch)
			return sealer
		}),
)
type AztecSide = { deps: AztecDeps; port: AztecViews }
const aztecChunk = () => importChunk(import("./aztec"))
const loadAztec = loadOnce(
	(): Promise<AztecSide> =>
		aztecChunk().then((m) => {
			const deps = m.aztecDeps(target.nodeUrl, deployment, current, hubTee)
			return { deps, port: m.stackAztec(deps) }
		}),
)

/** The session module and the page's prover load on first use; proving files come from this page's own server. */
const loadSessions = loadOnce(
	(): Promise<SessionPort> =>
		Promise.all([sessionChunk(), loadAztec(), loadSealer()]).then(([m, side, sealer]) =>
			m.stackSessions({
				...(sealer ? { sealer } : {}),
				manifest,
				deposit: stack.deposit,
				reads: l1.reads,
				prover: m.proverFor(browserTimer),
				artifacts: { kind: "gateway", urls: [location.origin] },
				l1,
				aztec: side.deps,
				storage: localStorage,
			}),
		),
)

type ExitSide = {
	exits: Pick<AztecPort, "ragequit"> & ExitPort
	withdraw: Pick<AztecPort, "exitPublic" | "exitPrivate" | "exitPrivateBatch">
}
/** Set once the exits load, so forgetting before then loads nothing. */
let loadedExits: ExitPort | null = null
let forgets = 0
/**
 * The exits and the withdrawals share one bridge client, in the chunk the build lets carry it. Where the manifest names
 * the enclave signer, its co-signature requests and each collect's signer check go through the claims sealer's.
 */
const loadExits = loadOnce(
	(): Promise<ExitSide> =>
		Promise.all([sessionChunk(), loadAztec(), loadSealer()]).then(([m, side, sealer]) => {
			const enclave = sealer?.enclave
			const client = m.exitClient(manifest, enclave)
			const notes: AztecPort["notesByLabel"] = (owner, label) => side.port.notesByLabel(owner, label)
			const exits = m.stackExits({ manifest, deployment, aztec: side.deps, notes, l1, client, enclave })
			loadedExits = exits
			return {
				exits,
				withdraw: m.stackWithdraw({
					aztec: side.deps,
					allowList,
					sponsoredFpc: deployment.sponsoredFpc,
					client,
					notes,
					publicBalance: (owner) => side.port.publicBalance(owner),
				}),
			}
		}),
)

/** The page's drops of a sealed send's seed, counted before its chunk loads too, so each ends the attempts begun before it. */
function seedHold(loaded: () => { forget(): void } | null): SeedHold {
	let forgets = 0
	return {
		forget: () => {
			forgets++
			loaded()?.forget()
		},
		attempt: () => {
			const at = forgets
			return () => at === forgets
		},
	}
}

/** Set once the sealed ragequit loads, so dropping its seed before then loads nothing. */
let loadedRagequit: SealedRagequit | null = null
const ragequitSeed = seedHold(() => loadedRagequit)
/** As `loadedRagequit`, for the sealed private send. */
let loadedSend: SealedSend | null = null
const sendSeed = seedHold(() => loadedSend)
/** As `loadedRagequit`, for the sealed private withdrawal. */
let loadedExit: SealedExit | null = null
const exitSeed = seedHold(() => loadedExit)
/**
 * The ragequit where claims publish an S1: the wallet builds and seals it, and it goes through the claims sealer's
 * signer check, verdict and front (`#ragequit-s1`). Every other build's goes out through the exits.
 */
const loadSealedRagequit = loadOnce(
	(): Promise<SealedRagequit> =>
		Promise.all([sessionChunk(), loadAztec(), loadSealer()]).then(([m, side, sealer]) => {
			const notes: AztecPort["notesByLabel"] = (owner, label) => side.port.notesByLabel(owner, label)
			const sealed = m.ragequitS1For(manifest, { sealer, aztec: side.deps, targets: deployment, notes, reads: l1.reads })
			if (sealed === undefined) throw new Error("a build whose claims publish an S1 bundled no ragequit for it")
			loadedRagequit = sealed
			return sealed
		}),
)

/**
 * The ASP record's background read where a private send is sealed: `useAspRecord` drives it while an Aztec wallet is
 * connected, which loads the session code anyway, and the send takes the last record it read.
 */
const loadRecordFeed = loadOnce(() =>
	Promise.all([importChunk(import("./record-feed")), loadSealer()]).then(([m, sealer]) => {
		if (sealer === undefined) throw new Error("a build whose claims publish an S1 bundled no claims sealer")
		return m.recordFeed({ link: sealer.enclave.link, botUrl: stack.botUrl, timer: browserTimer })
	}),
)

/**
 * The private send where claims publish an S1: the wallet builds and seals it under the ASP's signed record, and it goes
 * through the claims sealer's signer check, verdict and front (`#screened-s1`). Every other build's goes out through the
 * token sends.
 */
const loadSealedSend = loadOnce(
	(): Promise<SealedSend> =>
		Promise.all([sessionChunk(), loadAztec(), loadSealer()]).then(([m, side, sealer]) => {
			const sealed = m.screenedS1For(manifest, screenedDeps(side, sealer))
			if (sealed === undefined) throw new Error("a build whose claims publish an S1 bundled no private send for it")
			loadedSend = sealed
			return sealed
		}),
)

/**
 * The private withdrawal where claims publish an S1: as the private send, under the ASP's signed record, through the
 * claims sealer's signer check, verdict and front (`#screened-exit-s1`). Every other build's goes out through the exits.
 */
const loadSealedExit = loadOnce(
	(): Promise<SealedExit> =>
		Promise.all([sessionChunk(), loadAztec(), loadSealer()]).then(([m, side, sealer]) => {
			const sealed = m.screenedExitS1For(manifest, screenedDeps(side, sealer))
			if (sealed === undefined) throw new Error("a build whose claims publish an S1 bundled no private withdrawal for it")
			loadedExit = sealed
			return sealed
		}),
)

/** What a sealed screened spend reads: the claims sealer, the wallet's notes, the allow list and the last record read. */
function screenedDeps(side: Awaited<ReturnType<typeof loadAztec>>, sealer: ScreenedDeps["sealer"]): ScreenedDeps {
	return {
		sealer,
		aztec: side.deps,
		targets: deployment,
		notes: (owner, label) => side.port.notesByLabel(owner, label),
		reads: l1.reads,
		allowList,
		record: async () => (await loadRecordFeed()).lastRead(),
	}
}

type SendSide = Pick<AztecPort, "transferPrivate" | "transferBatch" | "unshield" | "unshieldBatch" | "shield" | "unshieldPublicNotes">
const loadSends = loadOnce(
	(): Promise<SendSide> =>
		Promise.all([importChunk(import("./token-sends")), loadAztec()]).then(([m, side]) =>
			m.stackTokenSends({
				aztec: side.deps,
				allowList,
				sponsoredFpc: deployment.sponsoredFpc,
				notes: (owner, label) => side.port.notesByLabel(owner, label),
				publicNotes: (owner, label) => side.port.publicNoteValues(owner, label),
				publicBalance: (owner) => side.port.publicBalance(owner),
				registry,
			}),
		),
)

type RequestSide = Pick<AztecPort, "openRequest" | "payRequest" | "requestCodes"> &
	Pick<ReceiptPort, "requestStatus" | "forgetRequestStatuses">
/** Set once the requests load, so forgetting their statuses before then loads nothing. */
let loadedRequests: RequestSide | null = null
let requestForgets = 0
const loadRequests = loadOnce(
	(): Promise<RequestSide> =>
		Promise.all([importChunk(import("./requests")), loadAztec()]).then(([m, side]) => {
			loadedRequests = m.stackRequests({
				aztec: side.deps,
				sponsoredFpc: deployment.sponsoredFpc,
				publicBalance: (owner) => side.port.publicBalance(owner),
				registry,
			})
			return loadedRequests
		}),
)
/** As `exitRead`, for a listing or status read of the requests. */
async function requestRead<T>(read: (r: RequestSide) => Promise<T>): Promise<T> {
	const at = requestForgets
	const requests = await loadRequests()
	const started = read(requests)
	if (at !== requestForgets) requests.forgetRequestStatuses()
	return started
}

const sessions: SessionPort = {
	open: async (a) => (await loadSessions()).open(a),
	forget: async () => (await loadSessions()).forget(),
}

const aztec: AztecPort = {
	balancesByLabel: async (owner, read) => (await loadAztec()).port.balancesByLabel(owner, read),
	notesByLabel: async (owner, label) => (await loadAztec()).port.notesByLabel(owner, label),
	publicBalance: async (owner) => (await loadAztec()).port.publicBalance(owner),
	transferPrivate: async (from, a, on) =>
		claimsPublishS1 ? (await loadSealedSend()).transferPrivate(from, a, on) : (await loadSends()).transferPrivate(from, a, on),
	// Copied before the chunk loads, so a caller's change to its rows meanwhile reaches neither the checks nor the payload.
	transferBatch: async (from, { to, sends }, on) => {
		const rows = checkedBatch(sends)
		return claimsPublishS1
			? (await loadSealedSend()).transferBatch(from, { to, sends: rows }, on)
			: (await loadSends()).transferBatch(from, { to, sends: rows }, on)
	},
	unshield: async (from, a, on) => (await loadSends()).unshield(from, a, on),
	// As `transferBatch`: copied before the chunk loads.
	unshieldBatch: async (from, { sends }, on) => {
		const rows = checkedBatch(sends, MAX_EXIT_LABELS_PER_TX)
		return (await loadSends()).unshieldBatch(from, { sends: rows }, on)
	},
	shield: async (from, a, on) => (await loadSends()).shield(from, a, on),
	ragequit: async (from, a, on) =>
		claimsPublishS1 ? (await loadSealedRagequit()).ragequit(from, a, on) : (await loadExits()).exits.ragequit(from, a, on),
	exitPublic: async (from, a, on) => (await loadExits()).withdraw.exitPublic(from, a, on),
	exitPrivate: async (from, a, on) =>
		claimsPublishS1 ? (await loadSealedExit()).exitPrivate(from, a, on) : (await loadExits()).withdraw.exitPrivate(from, a, on),
	// As `transferBatch`: copied before the chunk loads, and as many labels as the route's one transaction takes.
	exitPrivateBatch: async (from, { payee, sends }, on) => {
		const rows = checkedBatch(sends, claimsPublishS1 ? MAX_SEALED_EXIT_LABELS : MAX_EXIT_LABELS_PER_TX)
		return claimsPublishS1
			? (await loadSealedExit()).exitPrivateBatch(from, { payee, sends: rows }, on)
			: (await loadExits()).withdraw.exitPrivateBatch(from, { payee, sends: rows }, on)
	},
	openRequest: async (from, on) => (await loadRequests()).openRequest(from, on),
	payRequest: async (from, a, on) => (await loadRequests()).payRequest(from, a, on),
	requestCodes: (owner) => requestRead((r) => r.requestCodes(owner)),
	publicNotesByLabel: async (owner, read) => (await loadAztec()).port.publicNotesByLabel(owner, read),
	publicNoteValues: async (owner, label) => (await loadAztec()).port.publicNoteValues(owner, label),
	unshieldPublicNotes: async (from, a, on) => (await loadSends()).unshieldPublicNotes(from, a, on),
}
/**
 * `read` on the loaded exits. A read asked for before a `forget` it reaches the exits after is
 * forgotten once it starts, so it keeps nothing for the next account.
 */
async function exitRead<T>(read: (e: ExitSide["exits"]) => Promise<T>): Promise<T> {
	const at = forgets
	const { exits } = await loadExits()
	const started = read(exits)
	if (at !== forgets) exits.forget()
	return started
}
const exits: ExitPort = {
	tickets: (payee, onRows) => exitRead((e) => e.tickets(payee, onRows)),
	status: (t) => exitRead((e) => e.status(t)),
	settle: async (t, from, on) => (await loadExits()).exits.settle(t, from, on),
	settleBatch: async (ts, from, on) => (await loadExits()).exits.settleBatch(ts, from, on),
	settleLimit: () => exitRead((e) => e.settleLimit()),
	forget: () => {
		forgets++
		loadedExits?.forget()
	},
}
/** The allow list loads on first use; its worker starts at the first background load. */
let allowPort: AllowListPort | null = null
/** Bumped by `forget`, so a load asked for before it, while the module still imports, loads nothing. */
let listForgets = 0
const progress = new Set<Parameters<AllowListPort["onProgress"]>[0]>()
const loadAllowList = loadOnce(
	(): Promise<AllowListPort> =>
		importChunk(import("./allow-list")).then((m) => {
			const port = m.stackAllowList({
				nodeUrl: target.nodeUrl,
				registry,
				botUrl: stack.botUrl,
				timer: browserTimer,
				worker: m.browserWorker,
			})
			port.onProgress((p) => {
				for (const f of [...progress]) f(p)
			})
			allowPort = port
			return port
		}),
)

const allowList: AllowListPort = {
	current: async () => (await loadAllowList()).current(),
	load: async () => {
		const at = listForgets
		const port = await loadAllowList()
		return at === listForgets ? port.load() : { ended: Promise.resolve(false) }
	},
	loaded: async () => (await loadAllowList()).loaded(),
	nextLoad: async (after, signal) => (await loadAllowList()).nextLoad(after, signal),
	check: async (view, label) => (await loadAllowList()).check(view, label),
	checkRecord: async (c) => (await loadAllowList()).checkRecord(c),
	onProgress(f) {
		progress.add(f)
		return () => void progress.delete(f)
	},
	cancel: () => allowPort?.cancel(),
	checkAgain: (view) => allowPort?.checkAgain(view) ?? true,
	forget: () => {
		listForgets++
		allowPort?.forget()
	},
}

const ports: Omit<DataSource, "deployment"> = {
	mode: "stack",
	clock: stackClock(l1.reads, target.nodeUrl),
	receipts: {
		aztec: async (txHash) => (await aztecChunk()).readReceipt((await loadAztec()).deps.node, txHash),
		aztecRevertView: async (txHash, blockHash) => (await aztecChunk()).readRevertView(target.nodeUrl, txHash, blockHash),
		requestStatus: (commitment) => requestRead((r) => r.requestStatus(commitment)),
		forgetRequestStatuses: () => {
			requestForgets++
			loadedRequests?.forgetRequestStatuses()
		},
	},
	timer: browserTimer,
	walletWaits: waits,
	l1,
	sessions,
	aztec,
	exits,
	allowList,
	...(claimsPublishS1
		? { signer: signer.watch, ragequitSeed, sendSeed, exitSeed, aspRecord: { read: async () => (await loadRecordFeed()).read() } }
		: {}),
	wallet: loadConnector,
}

/** The source once the factory's registration confirms the manifest's portal and token pins. */
export const loadSource = loadOnce(
	(): Promise<DataSource> =>
		readToken(l1.reads, {
			factory: getAddress(manifest.bridge.factory),
			asset: getAddress(manifest.pool.asset),
			portal: deployment.portal,
			decimals: manifest.bridge.decimals,
			nameWord: manifest.bridge.nameWord,
			symbolWord: manifest.bridge.symbolWord,
		}).then((token) => ({ ...ports, deployment: { ...deployment, ...token } })),
)
