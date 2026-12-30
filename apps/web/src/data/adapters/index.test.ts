import { encodeAbiParameters, type Hex } from "viem"
import { beforeEach, expect, test, vi } from "vitest"
import { dispatchRefusal, guardAztec } from "../actions"
import { requiredScopes } from "../capabilities"
import { BridgeFailure } from "../errors"
import type { DataSource } from "../source"
import type { AztecAddress } from "../stack-types"
// Transforms index.ts's graph while the file loads, outside every case's budget: a cold first load has
// taken 5 s on a busy host. Each case still evaluates a fresh copy after `resetModules`.
import "./index"

const mocked = vi.hoisted(() => ({
	target: {
		nodeUrl: "http://127.0.0.1:8080",
		stack: {
			manifest: {
				chainId: 31337,
				l1Rpc: "http://127.0.0.1:8545",
				bridge: {
					portal: `0x${"11".repeat(20)}`,
					hub: `0x${"0".repeat(62)}22`,
					token: `0x${"0".repeat(62)}33`,
					registry: `0x${"0".repeat(62)}44`,
					factory: `0x${"55".repeat(20)}`,
					decimals: 6,
					nameWord: `0x00${"4e".repeat(4)}${"00".repeat(27)}`,
					symbolWord: `0x00${"53".repeat(3)}${"00".repeat(28)}`,
				},
				pool: { asset: `0x${"66".repeat(20)}` },
			},
			sponsoredFpc: `0x${"0".repeat(62)}77`,
			demoSender: null,
			botUrl: "http://127.0.0.1:9",
		} as Record<string, unknown> | null,
	},
	claimsPublishS1: false,
	CLAIMS_PER_TX: 4,
	exitsCosigned: false,
}))
vi.mock("../../target", () => mocked)
/** The stack's L1 reads; a case sets `call` to answer the factory's `registrationOf`. */
const l1Reads = vi.hoisted(() => ({ call: async (_req: unknown): Promise<{ data?: Hex }> => ({ data: "0x" }) }))
vi.mock("./l1", () => ({ stackL1: () => ({ reads: l1Reads }) }))
vi.mock("./clock", () => ({ stackClock: () => ({}) }))
const readToken = vi.hoisted(() => vi.fn<typeof import("./token").readToken>(async () => ({ decimals: 18, symbol: "T" })))
vi.mock("./token", () => ({ readToken }))

/** What the aztec chunk's build step throws once, after the import succeeded. */
let buildFailure: Error | null = null
/** The live wallet the adapters read, as index.ts hands it to the aztec chunk; and what the connector holds. */
let liveWallet: (() => unknown) | null = null
/** The TEE pair index.ts hands the aztec chunk for the hub the token is registered under. */
let hubTeeSeen: unknown
let heldWallet: unknown = null
/** What the send chunk's `transferBatch` was handed. */
let batchSeen: unknown = null
/** What the loaded exits were asked, in order. */
const exitCalls: string[] = []
/** Which private send a `transferPrivate` reached, and each drop of the sealed one's seed, in order. */
const sendCalls: string[] = []
/** What the session chunk's `screenedS1For` was handed. */
let sealedDeps: Record<string, unknown> | null = null
/** What the session chunk's `ragequitS1For` was handed. */
let ragequitDeps: Record<string, unknown> | null = null
/** What the session chunk's `screenedExitS1For` was handed. */
let exitDeps: Record<string, unknown> | null = null
/** What the ASP record's background read was built with. */
let feedDeps: Record<string, unknown> | null = null
/** Each record feed built, as the calls made of it, in order. */
const feeds: string[][] = []
/** What the loaded requests were asked, in order. */
const requestCalls: string[] = []
/** The session chunk's claims sealer, which the sealed send must be handed. */
const claimsSealer = { watch: { subscribe: () => () => {} }, enclave: { link: async () => ({}) } }
/** The allow list's own progress callback, and its answer to a Check again. */
let allowProgress: ((p: unknown) => void) | null = null
const allowCalls: string[] = []

/** Each lazily loaded chunk, as the page would get it once its fetch succeeds. */
const CHUNKS: Record<string, { path: string; module: Record<string, unknown> }> = {
	aztec: {
		path: "./aztec",
		module: {
			aztecDeps: (_node: string, _deployment: unknown, current: () => unknown, hubTee: unknown) => {
				liveWallet = current
				hubTeeSeen = hubTee
				const err = buildFailure
				buildFailure = null
				if (err) throw err
				return { node: {} }
			},
			stackAztec: () => ({ notesByLabel: async () => [5n], publicNoteValues: async () => [6n] }),
			readReceipt: async () => ({ status: "success" }),
		},
	},
	"token-sends": {
		path: "./token-sends",
		module: {
			stackTokenSends: (d: { publicNotes(owner: unknown, label: bigint): Promise<bigint[]> }) => ({
				shield: async () => ({ status: "success" }),
				// Reads the public notes it was handed, which must be the aztec chunk's public view.
				unshieldPublicNotes: async (from: unknown, a: { label: bigint }) => ({
					status: "success",
					notes: await d.publicNotes(from, a.label),
				}),
				transferBatch: async (_from: unknown, a: unknown) => {
					batchSeen = structuredClone(a)
					sendCalls.push("token batch")
					return { status: "success" }
				},
				transferPrivate: async () => sendCalls.push("token sends") && { status: "success" },
			}),
		},
	},
	requests: {
		path: "./requests",
		module: {
			stackRequests: () => ({
				requestCodes: async () => requestCalls.push("codes") && [],
				requestStatus: async () => requestCalls.push("status") && { status: "waiting" },
				forgetRequestStatuses: () => requestCalls.push("forget"),
			}),
		},
	},
	session: {
		path: "./session",
		module: {
			proverFor: () => ({}),
			stackSessions: () => ({ forget: async () => "forgotten" }),
			exitClient: () => ({}),
			stackExits: () => ({
				tickets: async () => exitCalls.push("tickets") && [],
				status: async () => exitCalls.push("status") && "proving",
				forget: () => exitCalls.push("forget"),
				ragequit: async () => exitCalls.push("ragequit") && { status: "success" },
			}),
			stackWithdraw: () => ({
				exitPrivate: async () => exitCalls.push("withdraw") && { status: "success" },
				exitPrivateBatch: async () => exitCalls.push("withdraw batch") && { status: "success" },
			}),
			claimSealerFor: () => claimsSealer,
			ragequitS1For: (_manifest: unknown, d: Record<string, unknown>) => {
				ragequitDeps = d
				return {
					ragequit: async () => exitCalls.push("sealed ragequit") && { status: "success" },
					forget: () => exitCalls.push("forget sealed ragequit"),
				}
			},
			screenedS1For: (_manifest: unknown, d: Record<string, unknown>) => {
				sealedDeps = d
				return {
					transferPrivate: async () => sendCalls.push("sealed") && { status: "success" },
					transferBatch: async () => sendCalls.push("sealed batch") && { status: "success" },
					forget: () => sendCalls.push("forget"),
				}
			},
			screenedExitS1For: (_manifest: unknown, d: Record<string, unknown>) => {
				exitDeps = d
				return {
					exitPrivate: async () => exitCalls.push("sealed exit") && { status: "success" },
					exitPrivateBatch: async () => exitCalls.push("sealed exit batch") && { status: "success" },
					forget: () => exitCalls.push("forget sealed exit"),
				}
			},
		},
	},
	"allow-list": {
		path: "./allow-list",
		module: {
			browserWorker: {},
			stackAllowList: () => ({
				current: async () => "record",
				load: async () => {
					allowCalls.push("load")
					return { ended: Promise.resolve(true) }
				},
				forget: () => allowCalls.push("forget"),
				onProgress: (f: (p: unknown) => void) => {
					allowProgress = f
					return () => {}
				},
				checkAgain: () => false,
			}),
		},
	},
	connector: { path: "../wallet/connector", module: { createRealConnector: () => ({ current: () => heldWallet }) } },
	"record-feed": {
		path: "./record-feed",
		module: {
			recordFeed: (d: Record<string, unknown>) => {
				feedDeps = d
				const calls: string[] = []
				feeds.push(calls)
				return {
					read: async () => calls.push("read") && { everyMs: 60_000 },
					lastRead: async () => calls.push("lastRead") && "the last record read",
				}
			},
		},
	},
}

const failing = new Set<string>()

// A fresh page per case: `resetModules` alone keeps a mocked chunk once it loaded, so each is registered again.
beforeEach(() => {
	failing.clear()
	buildFailure = null
	mocked.exitsCosigned = false
	mocked.claimsPublishS1 = false
	liveWallet = null
	hubTeeSeen = undefined
	heldWallet = null
	allowProgress = null
	allowCalls.length = 0
	exitCalls.length = 0
	requestCalls.length = 0
	sendCalls.length = 0
	sealedDeps = null
	ragequitDeps = null
	exitDeps = null
	feedDeps = null
	feeds.length = 0
	vi.resetModules()
	for (const [name, { path, module }] of Object.entries(CHUNKS))
		vi.doMock(path, () => {
			if (failing.has(name)) throw new TypeError(`Failed to fetch dynamically imported module: ${name}`)
			return module
		})
	vi.stubGlobal("location", { origin: "http://127.0.0.1:5173" })
	vi.stubGlobal("localStorage", {})
	vi.spyOn(console, "error").mockImplementation(() => {})
})

const OWNER = `0x${"0".repeat(62)}aa` as AztecAddress
const TX = `0x${"ab".repeat(32)}` as const

test.each([
	{ chunk: "aztec", read: "a label's notes", call: (s: DataSource) => s.aztec.notesByLabel(OWNER, 1n), loaded: [5n] },
	{ chunk: "aztec", read: "a receipt", call: (s: DataSource) => s.receipts.aztec(TX), loaded: { status: "success" } },
	{
		chunk: "token-sends",
		read: "a shield",
		call: (s: DataSource) => s.aztec.shield(OWNER, { to: OWNER, amount: 1n }, {} as never),
		loaded: { status: "success" },
	},
	{
		chunk: "token-sends",
		read: "an unshield of public notes",
		call: (s: DataSource) => s.aztec.unshieldPublicNotes(OWNER, { amount: 1n, label: 1n }, {} as never),
		loaded: { status: "success", notes: [6n] },
	},
	{ chunk: "requests", read: "a request's codes", call: (s: DataSource) => s.aztec.requestCodes(OWNER), loaded: [] },
	{ chunk: "requests", read: "a request's status", call: (s: DataSource) => s.receipts.requestStatus(1n), loaded: { status: "waiting" } },
	{ chunk: "session", read: "the sessions", call: (s: DataSource) => s.sessions.forget(), loaded: "forgotten" },
	{ chunk: "session", read: "the exit tickets", call: (s: DataSource) => s.exits.tickets(`0x${"99".repeat(20)}`), loaded: [] },
	{ chunk: "allow-list", read: "the allow list", call: (s: DataSource) => s.allowList.current(), loaded: "record" },
	{
		chunk: "session",
		read: "a sealed private send",
		s1: true,
		call: (s: DataSource) =>
			s.aztec.transferPrivate(OWNER, { to: OWNER, amount: 1n, label: 1n }, { epoch: 1, handoff: () => {}, live: () => true }),
		loaded: { status: "success" },
	},
	{
		chunk: "record-feed",
		read: "the ASP record",
		s1: true,
		call: (s: DataSource) => s.aspRecord?.read(),
		loaded: { everyMs: 60_000 },
	},
	{ chunk: "connector", read: "the wallet connector", call: (s: DataSource) => s.wallet(), loaded: { current: expect.any(Function) } },
])("$read: a $chunk chunk that fails to load reads PAGE_LOAD_FAILED, and the next call loads it", async ({ chunk, call, loaded, s1 }) => {
	mocked.claimsPublishS1 = s1 === true
	const source = await (await import("./index")).loadSource()
	failing.add(chunk)
	await expect(call(source)).rejects.toMatchObject({ name: "BridgeFailure", code: "PAGE_LOAD_FAILED" })
	failing.delete(chunk)
	await expect(call(source)).resolves.toEqual(loaded)
})

test("the token's read is held to the manifest's portal and pins", async () => {
	await (await import("./index")).loadSource()
	expect(readToken).toHaveBeenLastCalledWith(expect.anything(), {
		factory: `0x${"55".repeat(20)}`,
		asset: `0x${"66".repeat(20)}`,
		portal: `0x${"11".repeat(20)}`,
		decimals: 6,
		nameWord: `0x00${"4e".repeat(4)}${"00".repeat(27)}`,
		symbolWord: `0x00${"53".repeat(3)}${"00".repeat(28)}`,
	})
})

const SIGNER = { signer: { url: "http://127.0.0.1:9" }, teeRegistry: `0x${"1e".repeat(20)}`, teeL2Recipient: `0x${"1d".repeat(32)}` }

// Fails if a build registers the token expecting a hub of the other kind than its manifest's: the manifest's TEE pair
// where it names the enclave signer, an unchecked hub on every other build that sends; or if a build without an exit
// co-signer, which sends nothing, refuses a hub of either kind, as a read-only page over a checked hub would.
test.each([
	{ build: "names no enclave signer", fields: {}, cosigned: true, expects: null },
	{
		build: "names the enclave signer",
		fields: SIGNER,
		cosigned: true,
		expects: { teeRegistry: `0x${"1e".repeat(20)}`, teeL2Recipient: `0x${"1d".repeat(32)}` },
	},
	{ build: "bundles no exit co-signer", fields: {}, cosigned: false, expects: "either" },
	{ build: "names the enclave signer and bundles no exit co-signer", fields: SIGNER, cosigned: false, expects: "either" },
])("a manifest that $build sets the hub the token registers under", async ({ fields, cosigned, expects }) => {
	const stack = mocked.target.stack as { manifest: { bridge: object } }
	const bridge = stack.manifest.bridge
	mocked.exitsCosigned = cosigned
	try {
		stack.manifest.bridge = { ...bridge, ...fields }
		await (await (await import("./index")).loadSource()).aztec.notesByLabel(OWNER, 1n)
		expect(hubTeeSeen).toEqual(expects)
	} finally {
		stack.manifest.bridge = bridge
	}
})

test("a stack build refuses a registration whose decimals or either word differ from the manifest's, and takes one that matches", async () => {
	const { readToken: actual, REGISTRATION_OF } = await vi.importActual<typeof import("./token")>("./token")
	const pins = {
		decimals: 6,
		nameWord: `0x00${"4e".repeat(4)}${"00".repeat(27)}` as Hex,
		symbolWord: `0x00${"53".repeat(3)}${"00".repeat(28)}` as Hex,
	}
	const answer = (o: Partial<typeof pins>) =>
		encodeAbiParameters(REGISTRATION_OF.outputs, [
			{ portal: `0x${"11".repeat(20)}`, registerIndex: 0n, registerKey: `0x${"00".repeat(32)}`, ...pins, ...o },
		])
	const other = `0x00${"41".repeat(3)}${"00".repeat(28)}` as Hex
	readToken.mockImplementation(actual)
	try {
		for (const differ of [{ decimals: 18 }, { nameWord: other }, { symbolWord: other }]) {
			l1Reads.call = async () => ({ data: answer(differ) })
			await expect((await import("./index")).loadSource(), JSON.stringify(differ)).rejects.toMatchObject({
				code: "DEPLOYMENT_MISMATCH",
			})
		}
		l1Reads.call = async () => ({ data: answer({}) })
		await expect((await import("./index")).loadSource()).resolves.toMatchObject({ deployment: { decimals: 6, symbol: "SSS" } })
	} finally {
		readToken.mockImplementation(async () => ({ decimals: 18, symbol: "T" }))
		l1Reads.call = async () => ({ data: "0x" })
	}
})

test("a batch is copied before its chunk loads, so a caller's change meanwhile reaches nothing", async () => {
	const source = await (await import("./index")).loadSource()
	const sends = [{ label: 7n, amount: 3n }]
	const sent = source.aztec.transferBatch(OWNER, { to: OWNER, sends }, {} as never)
	;(sends[0] as { amount: bigint }).amount = 999n
	sends.push({ label: 8n, amount: 1n })
	await expect(sent).resolves.toEqual({ status: "success" })
	expect(batchSeen).toEqual({ to: OWNER, sends: [{ label: 7n, amount: 3n }] })
	await expect(source.aztec.transferBatch(OWNER, { to: OWNER, sends: [] }, {} as never)).rejects.toBeInstanceOf(RangeError)
})

test("a build step that fails after its chunk loaded keeps its own error, and the next call builds again", async () => {
	const source = await (await import("./index")).loadSource()
	const own = new BridgeFailure("RPC_INCONSISTENT")
	buildFailure = own
	await expect(source.aztec.notesByLabel(OWNER, 1n)).rejects.toBe(own)
	await expect(source.aztec.notesByLabel(OWNER, 1n)).resolves.toEqual([5n])
})

test("a stack build will not load without its stack target, or with a hub that is no Aztec address", async () => {
	const stack = mocked.target.stack as { manifest: { bridge: object } }
	try {
		mocked.target.stack = null
		await expect(import("./index")).rejects.toThrow("a stack build was built without a stack target")
		vi.resetModules()
		mocked.target.stack = { ...stack, manifest: { ...stack.manifest, bridge: { ...stack.manifest.bridge, hub: "0x22" } } }
		await expect(import("./index")).rejects.toThrow("stack target: bridge.hub is not an Aztec address")
	} finally {
		mocked.target.stack = stack
	}
})

// Fails if a build that bundles no exit co-signer lets a send out, whose funds could never leave to Ethereum, or if a
// build that bundles one refuses it.
test.each([
	{ cosigned: false, flag: true, sent: [] },
	{ cosigned: true, flag: undefined, sent: ["ragequit"] },
])("a build whose exit co-signer is bundled: $cosigned; its ragequit reaches the exits: $sent", async ({ cosigned, flag, sent }) => {
	mocked.exitsCosigned = cosigned
	// An unchecked hub, as every build without the enclave signer has: a checked one refuses exits on its own.
	vi.doMock("./checked-hub", () => import("./checked-hub.stub"))
	const source = await (await import("./index")).loadSource()
	const d = source.deployment
	expect(d.noExitCosigner).toBe(flag)
	const grant = {
		accounts: [],
		contracts: [d.hub, d.token],
		scopes: new Set([...requiredScopes("ragequit", d), ...requiredScopes("notes", d)]),
		privateEvents: [],
	}
	const aztec = guardAztec(source.aztec, (a) => dispatchRefusal(grant, a, d.stage, d))
	const quit = aztec.ragequit(
		OWNER,
		{ payee: `0x${"99".repeat(20)}`, label: 1n, amount: 1n },
		{
			epoch: 1,
			handoff: () => {},
			live: () => true,
		},
	)
	if (cosigned) await expect(quit).resolves.toMatchObject({ status: "success" })
	else await expect(quit).rejects.toMatchObject({ name: "BridgeFailure", code: "READ_ONLY" })
	expect(exitCalls).toEqual(sent)
})

// Fails if a drop of a sealed send's intent before its chunk loads ends nothing: an attempt a Confirm began before it, as
// one waiting on that load, would go on once the chunk arrives.
test.each(["ragequitSeed", "sendSeed", "exitSeed"] as const)(
	"a drop of the intent before its chunk loads ends the attempts begun before it, and only those (%s)",
	async (hold) => {
		mocked.claimsPublishS1 = true
		const seed = (await (await import("./index")).loadSource())[hold]
		if (!seed) throw new Error(`a build whose claims publish an S1 keeps ${hold}`)
		const before = seed.attempt()
		seed.forget()
		expect([before(), seed.attempt()()]).toEqual([false, true])
	},
)

// Fails if a build whose claims publish an S1 sends privately through the token sends, whose transaction publishes none
// and whose outputs a checked hub's token never stores, or another build through the wallet's seal; if a drop of the seed
// after the sealed send loads does not reach it; if the sealed send checks under another allow list; if a build
// without it reads the ASP's record, or one with it has no background read for its send to take, reads another bot, or
// hands its send anything but the last record its one feed read, as a send that reads the bot itself.
test.each([
	{ s1: true, sent: ["sealed", "sealed batch", "forget"] },
	{ s1: false, sent: ["token sends", "token batch"] },
])("a build whose claims publish an S1: $s1; its private sends and drops reach $sent", async ({ s1, sent }) => {
	mocked.claimsPublishS1 = s1
	const source = await (await import("./index")).loadSource()
	const on = { epoch: 1, handoff: () => {}, live: () => true }
	await expect(source.aztec.transferPrivate(OWNER, { to: OWNER, amount: 1n, label: 1n }, on)).resolves.toMatchObject({
		status: "success",
	})
	const sends = [
		{ label: 1n, amount: 1n },
		{ label: 2n, amount: 1n },
	]
	await expect(source.aztec.transferBatch(OWNER, { to: OWNER, sends }, on)).resolves.toMatchObject({ status: "success" })
	source.sendSeed?.forget()
	expect(sendCalls).toEqual(sent)
	if (s1) {
		expect([sealedDeps, typeof source.aspRecord?.read]).toMatchObject([
			{ allowList: source.allowList, record: expect.any(Function) },
			"function",
		])
		expect(sealedDeps?.sealer).toBe(claimsSealer)
		await source.aspRecord?.read()
		expect(feedDeps).toMatchObject({ botUrl: "http://127.0.0.1:9", link: claimsSealer.enclave.link })
		const record = sealedDeps?.record as () => Promise<unknown>
		await expect(record()).resolves.toBe("the last record read")
		expect(feeds).toEqual([["read", "lastRead"]])
	} else expect([sealedDeps, source.aspRecord]).toEqual([null, undefined])
})

// Fails if a build whose claims publish an S1 withdraws privately through the exits, whose transaction publishes no S1
// for the collect's co-signer to find, or another build through the wallet's seal; if a sealed batch takes more labels
// than one pair call; or if a drop of the seed after the sealed withdrawal loads does not reach it.
test.each([
	{ s1: true, calls: ["sealed exit", "sealed exit batch", "forget sealed exit"], over: 3 },
	{ s1: false, calls: ["withdraw", "withdraw batch"], over: 5 },
])("a build whose claims publish an S1: $s1; its private withdrawals and drops reach $calls", async ({ s1, calls, over }) => {
	mocked.claimsPublishS1 = s1
	const source = await (await import("./index")).loadSource()
	const on = { epoch: 1, handoff: () => {}, live: () => true }
	const payee = `0x${"99".repeat(20)}` as const
	await expect(source.aztec.exitPrivate(OWNER, { payee, amount: 1n, label: 1n }, on)).resolves.toMatchObject({ status: "success" })
	const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ label: BigInt(i + 1), amount: 1n }))
	await expect(source.aztec.exitPrivateBatch(OWNER, { payee, sends: rows(2) }, on)).resolves.toMatchObject({ status: "success" })
	await expect(source.aztec.exitPrivateBatch(OWNER, { payee, sends: rows(over) }, on)).rejects.toBeInstanceOf(RangeError)
	source.exitSeed?.forget()
	expect(exitCalls).toEqual(calls)
	if (s1) expect(exitDeps).toMatchObject({ sealer: claimsSealer, allowList: source.allowList, record: expect.any(Function) })
	else expect(exitDeps).toBeNull()
})

// Fails if a build whose claims publish an S1 sends its ragequit through the exits, seals it with another sealer than the
// claims sealer, or a drop of its seed after it loads does not reach it.
test("a build whose claims publish an S1 seals its ragequit with the claims sealer, and a drop of its seed reaches it", async () => {
	mocked.claimsPublishS1 = true
	const source = await (await import("./index")).loadSource()
	const on = { epoch: 1, handoff: () => {}, live: () => true }
	const quit = source.aztec.ragequit(OWNER, { payee: `0x${"99".repeat(20)}`, label: 1n, amount: 1n }, on)
	await expect(quit).resolves.toMatchObject({ status: "success" })
	source.ragequitSeed?.forget()
	expect(exitCalls).toEqual(["sealed ragequit", "forget sealed ragequit"])
	expect(ragequitDeps?.sealer).toBe(claimsSealer)
})

test("an exits read asked for before a forget that comes while the exits load is forgotten once it starts", async () => {
	const source = await (await import("./index")).loadSource()
	const payee = `0x${"99".repeat(20)}` as const
	const read = source.exits.tickets(payee)
	source.exits.forget()
	await expect(read).resolves.toEqual([])
	expect(exitCalls).toEqual(["tickets", "forget"])
	await source.exits.status({} as never)
	source.exits.forget()
	expect(exitCalls).toEqual(["tickets", "forget", "status", "forget"])
})

test("a request read asked for before a forget that comes while the requests load is forgotten once it starts", async () => {
	const source = await (await import("./index")).loadSource()
	const read = source.aztec.requestCodes(OWNER)
	source.receipts.forgetRequestStatuses()
	await expect(read).resolves.toEqual([])
	expect(requestCalls).toEqual(["codes", "forget"])
	await source.receipts.requestStatus(1n)
	source.receipts.forgetRequestStatuses()
	expect(requestCalls).toEqual(["codes", "forget", "status", "forget"])
})

test("the adapters see the connection's wallet only once the connector holds one", async () => {
	const source = await (await import("./index")).loadSource()
	await source.aztec.notesByLabel(OWNER, 1n)
	expect(liveWallet?.()).toBeNull()
	await source.wallet()
	heldWallet = { epoch: 1 }
	expect(liveWallet?.()).toEqual({ epoch: 1 })
})

test("a background load asked for before a forget that comes while the allow list loads asks for nothing", async () => {
	const source = await (await import("./index")).loadSource()
	const loading = source.allowList.load()
	source.allowList.forget()
	await expect(loading.then((l) => l.ended)).resolves.toBe(false)
	expect(allowCalls).toEqual([])
	await source.allowList.load()
	source.allowList.forget()
	expect(allowCalls).toEqual(["load", "forget"])
})

test("Check again is allowed before the allow list loads and asks it after; its progress reaches the page's listeners", async () => {
	const source = await (await import("./index")).loadSource()
	const view = { record: {}, nowSec: 0n } as never
	expect(source.allowList.checkAgain(view)).toBe(true)
	const seen: unknown[] = []
	source.allowList.onProgress((p) => seen.push(p))
	await source.allowList.current()
	allowProgress?.({ hashed: 1, total: 2 })
	expect([seen, source.allowList.checkAgain(view)]).toEqual([[{ hashed: 1, total: 2 }], false])
})
