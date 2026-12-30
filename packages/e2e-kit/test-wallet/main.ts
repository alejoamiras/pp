/**
 * The page the app frames. The connection handler starts synchronously so the SDK's discovery probe
 * (10 s) always finds it; the wallet itself — a PXE — is created on the first secure message.
 */
import { Fr } from "@aztec-labs/aztec.js/fields"
import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { jsonParseWithSchema } from "@aztec-labs/foundation/json-rpc"
import { FunctionCall } from "@aztec-labs/stdlib/abi"
import { registerWalletSchema, type SendSealedSpendResult, SPEND_SEND_SEALED } from "@pp/bridge-core/wallet-schema"
import { walletEndpoint } from "./endpoint"
import { APP_ID, parseProfile, type Seed } from "./profile"
import type { TestWallet } from "./wallet"

const identity = __TEST_WALLET__
const profile = parseProfile(new URL(location.href).searchParams.get("profile"))

const logEl = document.getElementById("log") as HTMLPreElement
const line = (level: string, message: string, data?: unknown) => {
	logEl.textContent += `[${level}] ${message}${data === undefined ? "" : ` ${JSON.stringify(data)}`}\n`
	console[level === "error" ? "error" : "log"](`[test-wallet:${profile}] ${message}`, data ?? "")
}
const logger = {
	debug: () => {},
	info: (m: string, d?: unknown) => line("info", m, d),
	warn: (m: string, d?: unknown) => line("warn", m, d),
	error: (m: string, d?: unknown) => line("error", m, d),
}

let booting: Promise<TestWallet> | undefined
function boot(): Promise<TestWallet> {
	booting ??= (async () => {
		// The patches extend the SDK's WalletSchema singleton, which the handler consults per call: a
		// `plain` wallet never applies them, so its transport answers the wallet-specific RPCs with an unknown method.
		if (profile !== "plain") {
			await import("@nulo-sh/wallet-sdk-schema-patch/register")
			registerWalletSchema(WalletSchema)
		}
		const { TestWallet } = await import("./wallet")
		const wallet = await TestWallet.createFor(profile, identity)
		for (const seed of window.__ppTestWalletSeeds ?? []) line("info", `imported ${(await wallet.importSeed(seed)).toString()}`)
		return wallet
	})()
	return booting
}

/** Every RPC the handler dispatches, timed, on the wallet's own log: a stalled dApp read is
 *  otherwise invisible from the page. Methods are bound to the real wallet so its private fields
 *  keep working; the proxy only observes. */
let callSeq = 0
type Fault = { method: string; pattern?: string } & ({ kind: "reject"; message: string } | { kind: "hold" } | { kind: "swallow" })
let fault: Fault | undefined
/** The one-shot fault, consumed by the first matching call; `undefined` when this call is not it.
 *  A rejection answers the call with an error; a hold parks it unanswered until `release` runs it
 *  (or forever — the shape of a wallet that went away mid-call); a swallow RUNS the call but never
 *  answers it — a wallet that sent the transaction and lost the reply. */
function faultFor(method: string, args: unknown[]): Promise<never> | "swallow" | "hold" | undefined {
	if (!fault || fault.method !== method) return undefined
	if (fault.pattern !== undefined && !JSON.stringify(args, (_, v) => (typeof v === "bigint" ? v.toString() : v)).includes(fault.pattern))
		return undefined
	const taken = fault
	fault = undefined
	if (taken.kind === "swallow") {
		line("warn", `injected swallow on ${method}: the call runs, the page never hears back`)
		return "swallow"
	}
	if (taken.kind === "hold") {
		line("warn", `injected hold on ${method}: this call parks until released`)
		return "hold"
	}
	line("warn", `injected fault on ${method}: ${taken.message}`)
	return Promise.reject(new Error(taken.message))
}
/** Held calls, each runnable later as if never held. */
const parked: Array<() => void> = []
/** How often each wallet method was asked, since this frame loaded — what "nothing was submitted" is read from. */
const calls: Record<string, number> = {}
/** The last send the page asked for, `sendTx` or `sendSealedSpend`, through the traced wallet it asked, for `sendAgain`. */
let lastSend: { via: TestWallet; method: "sendTx" | typeof SPEND_SEND_SEALED; args: unknown[] } | undefined
const keepSend = (prop: string, via: unknown, args: unknown[]) => {
	if (prop === "sendTx" || prop === SPEND_SEND_SEALED) lastSend = { via: via as TestWallet, method: prop, args }
}

function traced(wallet: TestWallet): TestWallet {
	return new Proxy(wallet, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver)
			if (typeof value !== "function" || typeof prop !== "string") return value
			return (...args: unknown[]) => {
				keepSend(prop, receiver, args)
				const id = ++callSeq
				calls[prop] = (calls[prop] ?? 0) + 1
				const t0 = performance.now()
				line("info", `→ ${prop} #${id}`)
				const settle = (mark: string) => line("info", `${mark} ${prop} #${id} ${Math.round(performance.now() - t0)}ms`)
				const injected = faultFor(prop, args)
				if (injected === "swallow") {
					void Promise.resolve(value.apply(target, args)).then(
						() => settle("← (swallowed)"),
						() => settle("✗ (swallowed)"),
					)
					return new Promise<never>(() => {})
				}
				if (injected === "hold") {
					return new Promise<unknown>((resolve, reject) => {
						parked.push(() =>
							Promise.resolve(value.apply(target, args))
								.then(resolve, reject)
								.finally(() => settle("← (released)")),
						)
					})
				}
				if (injected) {
					settle("✗")
					return injected
				}
				const out: unknown = value.apply(target, args)
				if (out instanceof Promise) {
					out.then(
						() => settle("←"),
						() => settle("✗"),
					)
				} else settle("←")
				return out
			}
		},
	})
}

const asBigInt = (v: unknown) => Fr.fromString(String(v)).toBigInt()
function assertSandboxChain(chainInfo: unknown): void {
	const { chainId, version } = chainInfo as { chainId: unknown; version: unknown }
	if (asBigInt(chainId) !== BigInt(identity.l1ChainId) || asBigInt(version) !== BigInt(identity.rollupVersion)) {
		throw new Error(`test wallet: chain ${String(chainId)}/${String(version)} is not the sandbox`)
	}
}

const { handler, sealSpendRequest, sendSealedSpend } = walletEndpoint(
	{
		walletId: `test-wallet-${profile}`,
		walletName: `Test wallet (${profile})`,
		walletVersion: "0.0.0",
		allowedOrigins: [identity.appOrigin],
		logger,
	},
	{
		onPendingDiscovery: (session) => handler.approveDiscovery(session.requestId),
		getWallet: (appId, chainInfo) => {
			if (appId !== APP_ID) throw new Error(`test wallet: app "${appId}" is not ${APP_ID}`)
			assertSandboxChain(chainInfo)
			return boot().then(traced)
		},
	},
	{ chainId: new Fr(identity.l1ChainId), version: new Fr(identity.rollupVersion) },
)
handler.start()
document.getElementById("profile")!.textContent = profile

window.__ppTestWallet = {
	profile,
	ready: () => boot().then(() => undefined),
	addAccount: async (secret, salt = "1", dedicated = false) =>
		(await boot()).importSeed({ secret, salt, dedicated } as Seed).then((a) => a.toString()),
	accounts: async () => (await boot()).getAccounts().then((list) => list.map((a) => a.item.toString())),
	calls: () => ({ ...calls }),
	submitted: async () => (await boot()).submitted.map((t) => ({ ...t, feeLimit: t.feeLimit.toString() })),
	failNext: (method, pattern, message = `test wallet: injected failure of ${method}`) => {
		fault = { kind: "reject", method, pattern, message }
	},
	holdNext: (method, pattern) => {
		fault = { kind: "hold", method, pattern }
	},
	release: () => {
		const held = parked.splice(0)
		for (const run of held) run()
		return held.length
	},
	swallowNext: (method, pattern) => {
		fault = { kind: "swallow", method, pattern }
	},
	dropNextSubmission: async () => {
		;(await boot()).dropNextSubmission = true
	},
	declineNextGrant: async () => {
		;(await boot()).declineNextGrant = true
	},
	denyNextConsent: async () => {
		;(await boot()).denyNextConsent = true
	},
	consents: async () => (await boot()).consents.map((c) => ({ ...c, accounts: [...c.accounts] })),
	sealSpendRequest,
	sendSealedSpend,
	sendAgain: async () => {
		if (!lastSend) throw new Error("test wallet: no send to send again")
		const { via, method, args } = lastSend
		const failed = (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) })
		if (method === SPEND_SEND_SEALED) {
			const [handle, answer] = args as [string, string]
			return via
				.sendSealedSpend(handle, answer)
				.then((r: SendSealedSpendResult) => (r.ok ? { txHash: r.txHash } : { error: r.refusal }), failed)
		}
		const send = via.sendTx as (...a: unknown[]) => Promise<{ txHash: { toString(): string } }>
		return send(...args).then((r) => ({ txHash: r.txHash.toString() }), failed)
	},
	utility: async (call) => {
		const run = await (await boot()).executeUtility(jsonParseWithSchema(call, FunctionCall.schema), { scopes: [] })
		return (run.result as Fr[]).map((f) => f.toString())
	},
}
