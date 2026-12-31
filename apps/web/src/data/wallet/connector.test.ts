import { type Wallet, WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { schemaHasMethod } from "@aztec-labs/foundation/schemas"
import { SealSpendRequestSchema, SPEND_SEAL_REQUEST } from "@pp/bridge-core/wallet-schema"
import type { PendingConnection, WalletProvider } from "@aztec-labs/wallet-sdk/manager"
import { describe, expect, test, vi } from "vitest"
import type { PublicTarget } from "../../build/target"
import type { AztecAddress } from "../stack-types"
import { stageManifest } from "../capabilities"
import { ProviderError } from "../errors"
import { walletWaits } from "../wallet-waits"
import { asConnectError, createRealConnector, type Discover, sendsTracked } from "./connector"
import { ConnectError, type WalletOption } from "./types"
import { handled } from "../../test-utils/handled"

const at = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as AztecAddress
const ACCOUNT = at(0x1c4f)
const MANIFEST = stageManifest("2a", { hub: at(0xa1), token: at(0xb2), sponsoredFpc: at(0xc3) })
const TARGET: PublicTarget = {
	nodeUrl: "http://127.0.0.1:8080",
	l1RpcUrl: "http://127.0.0.1:8545",
	l1ChainId: 31337,
	rollupVersion: 1,
	walletUrls: [],
	dataMode: "fixtures",
	connector: "real",
	stack: null,
}
const PNG = "data:image/png;base64,iVBORw0KGgo="

/** A grant as the SDK returns it: the request echoed, with the accounts filled in. */
const echo = async (m: unknown) => ({
	version: "1.0",
	granted: (m as { capabilities: { type: string }[] }).capabilities.map((c) =>
		c.type === "accounts" ? { ...c, accounts: [{ alias: "a", item: { toString: () => ACCOUNT } }] } : JSON.parse(JSON.stringify(c)),
	),
	wallet: { name: "w", version: "1" },
})

interface Fake {
	provider: WalletProvider
	disconnects: number
	cancels: number
	/** Fires the SDK's remote-disconnect callback. */
	drop(): void
}

function fakeProvider(o: {
	name?: string
	type?: "web" | "extension"
	icon?: unknown
	requestCapabilities?: (m: unknown) => Promise<unknown>
	hold?: Promise<void>
	/** Holds the channel's disconnect until it settles. */
	disconnecting?: Promise<void>
	/** Holds the secure channel's opening until it settles. */
	opening?: Promise<void>
}): Fake {
	const fake: Fake = { provider: {} as WalletProvider, disconnects: 0, cancels: 0, drop: () => {} }
	const wallet = { requestCapabilities: o.requestCapabilities ?? echo } as unknown as Wallet
	const pending: PendingConnection = {
		verificationHash: `0x${"ab".repeat(32)}`,
		confirm: async () => {
			await o.hold
			return wallet
		},
		cancel: () => void fake.cancels++,
	}
	fake.provider = {
		id: "w",
		type: o.type ?? "web",
		name: o.name ?? "Wallet",
		icon: o.icon as string | undefined,
		establishSecureChannel: async () => {
			await o.opening
			return pending
		},
		disconnect: async () => {
			await o.disconnecting
			fake.disconnects++
		},
		onDisconnect: (cb) => {
			fake.drop = cb
			return () => {
				fake.drop = () => {}
			}
		},
		isDisconnected: () => false,
	}
	return fake
}

const nodeOk = () =>
	vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(
			async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { l1ChainId: 31337, rollupVersion: 1 } })),
		)

async function discovered(fakes: Fake[]) {
	nodeOk()
	const discover: Discover = () => ({
		wallets: (async function* () {
			for (const f of fakes) yield f.provider
		})(),
		cancel: () => {},
	})
	const connector = createRealConnector(TARGET, MANIFEST, discover)
	const options: WalletOption[] = []
	await connector.discover((o) => options.push(o), new AbortController().signal)
	return { connector, options }
}

const codeOf = (p: Promise<unknown>) =>
	p.then(
		() => "connected",
		(e: unknown) => (e instanceof ConnectError ? e.code : `other: ${String(e)}`),
	)

describe("the real connector", () => {
	test("counts the wallet's confirm and its grant as asks of a person while they wait, and hands out a wallet whose sends count too", async () => {
		nodeOk()
		const waits = walletWaits({ now: () => 0 })
		let release = () => {}
		let granting = () => {}
		const fake = fakeProvider({
			hold: new Promise<void>((r) => (release = () => r())),
			requestCapabilities: (m) => new Promise((r) => (granting = () => r(echo(m)))),
		})
		const discover: Discover = () => ({
			wallets: (async function* () {
				yield fake.provider
			})(),
			cancel: () => {},
		})
		const connector = createRealConnector(TARGET, MANIFEST, discover, waits)
		const options: WalletOption[] = []
		await connector.discover((o) => options.push(o), new AbortController().signal)
		const run = connector.connect(options[0] as WalletOption, async () => true)
		await vi.waitFor(() => expect(waits.oldest()?.wallet).toBe("aztec"))
		const confirming = waits.oldest()
		release()
		await vi.waitFor(() => expect(waits.oldest()).not.toBe(confirming))
		expect(waits.oldest()?.wallet).toBe("aztec")
		granting()
		await run
		expect(waits.oldest()).toBeNull()
		expect(connector.current()?.wallet.requestCapabilities).toBeTypeOf("function")
	})

	test("the tracked wallet keeps the SDK wallet's class, its answers' own methods, its rejections and its synchronous throws, and calls it once", async () => {
		const waits = walletWaits({ now: () => 0 })
		const refused = Object.assign(new Error("declined"), { code: 4001 })
		let calls = 0
		const got: unknown[] = []
		class SdkWallet {
			mode: "answer" | "reject" | "throw" = "answer"
			sendTx(...args: unknown[]) {
				calls++
				got.push(this, ...args)
				if (this.mode === "throw") throw refused
				if (this.mode === "reject") return Promise.reject(refused)
				const sent = {
					hash: "0x01",
					wait() {
						return this === sent ? "own" : "lost"
					},
				}
				return Promise.resolve(sent)
			}
		}
		const inner = new SdkWallet()
		const w = sendsTracked(inner as unknown as Wallet, waits) as unknown as SdkWallet
		expect(w instanceof SdkWallet).toBe(true)
		const payload = { calls: [] }
		const opts = { from: "0x01" }
		const sent = await w.sendTx(payload, opts)
		expect([sent.wait(), calls]).toEqual(["own", 1])
		expect(got[0]).toBe(inner)
		expect(got[1]).toBe(payload)
		expect(got[2]).toBe(opts)
		inner.mode = "reject"
		await expect(w.sendTx()).rejects.toBe(refused)
		inner.mode = "throw"
		expect(() => w.sendTx()).toThrow(refused)
		expect([calls, waits.oldest()]).toEqual([3, null])
	})

	test("the connection hands out one tracked wallet object, so caches keyed on it agree", async () => {
		nodeOk()
		const fake = fakeProvider({})
		const discover: Discover = () => ({
			wallets: (async function* () {
				yield fake.provider
			})(),
			cancel: () => {},
		})
		const connector = createRealConnector(TARGET, MANIFEST, discover, walletWaits({ now: () => 0 }))
		const options: WalletOption[] = []
		await connector.discover((o) => options.push(o), new AbortController().signal)
		await connector.connect(options[0] as WalletOption, async () => true)
		const held = connector.current()?.wallet
		expect(held).toBeDefined()
		expect(connector.current()?.wallet).toBe(held)
		const keyed = new WeakMap([[held as object, "registered"]])
		expect(keyed.get(connector.current()?.wallet as object)).toBe("registered")
	})

	test("a connect cancelled while its grant waits stops counting: the page no longer waits on it", async () => {
		nodeOk()
		const waits = walletWaits({ now: () => 0 })
		const fake = fakeProvider({ requestCapabilities: () => new Promise(() => {}) })
		const discover: Discover = () => ({
			wallets: (async function* () {
				yield fake.provider
			})(),
			cancel: () => {},
		})
		const connector = createRealConnector(TARGET, MANIFEST, discover, waits)
		const options: WalletOption[] = []
		await connector.discover((o) => options.push(o), new AbortController().signal)
		void connector.connect(options[0] as WalletOption, async () => true).catch(() => {})
		await vi.waitFor(() => expect(waits.oldest()?.wallet).toBe("aztec"))
		await connector.disconnect()
		expect(waits.oldest()).toBeNull()
	})

	test("a tracked wallet counts each sendTx and sealed send until it answers, and passes every other member through bound to the wallet", async () => {
		const waits = walletWaits({ now: () => 0 })
		let answer = (_: unknown) => {}
		const inner = {
			sendTx: () => new Promise((r) => (answer = r)),
			sendSealedSpend(handle: string) {
				return this === inner ? new Promise((r) => (answer = r)) : Promise.reject(new Error(`unbound ${handle}`))
			},
			getChainInfo() {
				return this === inner ? "bound" : "unbound"
			},
			label: "w",
		}
		const w = sendsTracked(inner as unknown as Wallet, waits) as unknown as typeof inner
		expect([w.getChainInfo(), w.label, waits.oldest()]).toEqual(["bound", "w", null])
		expect((w as unknown as { asWallet(): unknown }).asWallet()).toBe(w)
		for (const sending of [() => w.sendTx(), () => w.sendSealedSpend("0x01")]) {
			const sent = sending()
			expect(waits.oldest()?.wallet).toBe("aztec")
			answer({ txHash: "0x01" })
			expect(await sent).toEqual({ txHash: "0x01" })
			expect(waits.oldest()).toBeNull()
		}
	})

	test("drops a superseded run and undoes only its own channel", async () => {
		let release = () => {}
		const held = fakeProvider({ hold: new Promise<void>((r) => (release = () => r())) })
		const next = fakeProvider({})
		const { connector, options } = await discovered([held, next])
		const [heldOption, nextOption] = options as [WalletOption, WalletOption]
		const first = handled(connector.connect(heldOption, async () => true))
		// Let the first run reach the wallet's confirm, past the emoji check, before the second starts.
		await new Promise((r) => setTimeout(r, 0))
		const second = await connector.connect(nextOption, async () => true)
		release()
		expect(await codeOf(first)).toBe("superseded")
		expect(held.cancels).toBe(0)
		expect(held.disconnects).toBe(1)
		expect(next.disconnects).toBe(0)
		expect(second.accounts).toEqual([ACCOUNT])
		expect(second.epoch).toBeGreaterThan(0)
	})

	test("refuses a mismatched emoji grid and cancels its channel, and never shows the grid to a run already replaced", async () => {
		const fake = fakeProvider({})
		const other = fakeProvider({})
		const { connector, options } = await discovered([fake, other])
		const [first, second] = options as [WalletOption, WalletOption]
		expect(await codeOf(connector.connect(first, async () => false))).toBe("emoji-mismatch")
		expect([fake.cancels, fake.disconnects, connector.current()]).toEqual([1, 1, null])
		const asked = vi.fn(async () => true)
		const replaced = handled(connector.connect(first, asked))
		await connector.connect(second, async () => true)
		expect(await codeOf(replaced)).toBe("superseded")
		expect(asked).not.toHaveBeenCalled()
		let answer = (_: boolean) => {}
		const answering = handled(connector.connect(first, () => new Promise<boolean>((r) => (answer = r))))
		await new Promise((r) => setTimeout(r, 0))
		await connector.connect(second, async () => true)
		answer(true)
		expect(await codeOf(answering)).toBe("superseded")
		// A run replaced before its channel opens opens none, so only the mismatch and the run replaced mid-answer cancel.
		expect(fake.cancels).toBe(2)
	})

	test("a grant that answers after a newer connect started is refused, and the newer connection stays live", async () => {
		let release = () => {}
		const granted = new Promise<void>((r) => (release = r))
		const slow = fakeProvider({ requestCapabilities: (m) => granted.then(() => echo(m)) })
		const next = fakeProvider({})
		const { connector, options } = await discovered([slow, next])
		const first = handled(connector.connect(options[0] as WalletOption, async () => true))
		await new Promise((r) => setTimeout(r, 0))
		const second = await connector.connect(options[1] as WalletOption, async () => true)
		release()
		expect(await codeOf(first)).toBe("superseded")
		expect([connector.current()?.epoch, slow.disconnects, next.disconnects]).toEqual([second.epoch, 1, 0])
	})

	// Fails if the held wallet's kind, which picks the artifacts the page registers and the failure shapes it
	// trusts, follows anything but the type the SDK gave the provider.
	test("holds each wallet with the kind of the provider it connected", async () => {
		const { connector, options } = await discovered([fakeProvider({ type: "extension" }), fakeProvider({})])
		await connector.connect({ ...(options[0] as WalletOption), kind: "web" }, async () => true)
		expect(connector.current()?.kind).toBe("extension")
		await connector.connect(options[1] as WalletOption, async () => true)
		expect(connector.current()?.kind).toBe("web")
	})

	test("maps a denied grant to words of its own, never the wallet's", async () => {
		const denied = fakeProvider({
			requestCapabilities: async () => {
				throw new Error("Capability denied by user <script>sentinel</script>")
			},
		})
		const rejected = fakeProvider({
			requestCapabilities: async () => Promise.reject(Object.assign(new Error("sentinel"), { code: 4001 })),
		})
		const { connector, options } = await discovered([denied, rejected])
		const errorOf = (o: WalletOption) =>
			connector
				.connect(o, async () => true)
				.then(
					() => {
						throw new Error("connected")
					},
					(e: unknown) => e as ConnectError,
				)
		const [d, r] = [await errorOf(options[0] as WalletOption), await errorOf(options[1] as WalletOption)]
		expect([d.code, r.code]).toEqual(["denied", "rejected"])
		expect(`${d.message}${r.message}`).not.toContain("sentinel")
		expect(denied.disconnects + rejected.disconnects).toBe(2)
	})

	test("refuses a grant with no account and releases its channel", async () => {
		const none = fakeProvider({ requestCapabilities: async (m) => ({ ...(await echo(m)), granted: [] }) })
		const { connector, options } = await discovered([none])
		expect(await codeOf(connector.connect(options[0] as WalletOption, async () => true))).toBe("no-accounts")
		expect([none.disconnects, connector.current()]).toEqual([1, null])
	})

	test("names a wallet's coded failures and passes any other through as it came", () => {
		const named = (e: unknown) => (e instanceof ConnectError ? e.code : "raw")
		const kinds = [4100, 4900, 4901, 4200].map((code) => named(asConnectError(new ProviderError(code, "x"))))
		expect(kinds).toEqual(["unauthorized", "disconnected", "disconnected", "raw"])
		const other = new Error("boom")
		expect([asConnectError(other), asConnectError(null)]).toStrictEqual([other, null])
		const own = new ConnectError("unauthorized", "the user rejected nothing here")
		expect(asConnectError(own)).toBe(own)
	})

	test("keeps names and icons only in safe forms", async () => {
		const { options } = await discovered([
			fakeProvider({ name: "Good‮evil​ wallet", icon: PNG }),
			fakeProvider({ name: "​​", icon: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" }),
			fakeProvider({ icon: "https://wallet.example/icon.png" }),
		])
		expect(options.map((o) => [o.name, o.icon])).toEqual([
			["Goodevil wallet", PNG],
			["Unnamed wallet", undefined],
			["Wallet", undefined],
		])
	})

	test("lists only announcements with a string id and name, stops at abort, and forgets a wallet the next search misses", async () => {
		nodeOk()
		const anonymous = fakeProvider({})
		let found = [
			fakeProvider({}),
			fakeProvider({ name: 7 as never }),
			{ ...anonymous, provider: { ...anonymous.provider, id: 1 as never } },
		]
		found.push(fakeProvider({}), fakeProvider({}))
		let cancels = 0
		const discover: Discover = () => ({
			wallets: (async function* () {
				for (const f of found) yield f.provider
			})(),
			cancel: () => void cancels++,
		})
		const connector = createRealConnector(TARGET, MANIFEST, discover)
		const options: WalletOption[] = []
		const search = new AbortController()
		const listed = (o: WalletOption) => options.push(o) === 2 && search.abort()
		await connector.discover(listed, search.signal)
		expect([options.map((o) => [o.id, o.name]), cancels]).toEqual([
			[
				["w", "Wallet"],
				["w", "Wallet"],
			],
			1,
		])
		found = []
		await connector.discover(() => {}, new AbortController().signal)
		expect(await codeOf(connector.connect(options[0] as WalletOption, async () => true))).toBe("no-wallet")
	})

	test("a remote disconnect supersedes the connection and tells the page once", async () => {
		const fake = fakeProvider({})
		const { connector, options } = await discovered([fake])
		const onDisconnect = vi.fn()
		connector.onDisconnect(onDisconnect)
		const connection = await connector.connect(options[0] as WalletOption, async () => true)
		expect(connection.grant.contracts).toEqual([at(0xa1), at(0xb2)])
		fake.drop()
		fake.drop()
		expect(onDisconnect).toHaveBeenCalledTimes(1)
		const again = await connector.connect(options[0] as WalletOption, async () => true)
		expect(again.epoch).toBeGreaterThan(connection.epoch + 1)
	})

	/** A provider whose grant waits: `drop` follows wallet-sdk, rejecting every request in flight before the callbacks run. */
	function granting() {
		let reject = (_: Error) => {}
		const fake = fakeProvider({ requestCapabilities: () => new Promise((_, no) => (reject = no)) })
		const drop = () => {
			reject(new Error("Wallet disconnected"))
			fake.drop()
		}
		return { fake, decline: (err: Error) => reject(err), drop }
	}

	/** A connect on `first`, replaced while it waits by a connect on another wallet that completes. */
	async function replacedWhileWaiting(first: Fake) {
		const next = fakeProvider({})
		const { connector, options } = await discovered([first, next])
		const told = vi.fn()
		connector.onDisconnect(told)
		const replaced = handled(connector.connect(options[0] as WalletOption, async () => true))
		await new Promise((r) => setTimeout(r, 0))
		const second = await connector.connect(options[1] as WalletOption, async () => true)
		return { connector, told, replaced, second, next }
	}

	/** One wallet connected twice: the first run's grant waits for `grant`, the second run's channel for `open`. */
	function connectedTwice() {
		let grant = () => {}
		let open = () => {}
		const firstGrant = new Promise<void>((r) => (grant = r))
		const secondOpen = new Promise<void>((r) => (open = r))
		let grants = 0
		const fake = fakeProvider({ requestCapabilities: (m) => (grants++ === 0 ? firstGrant.then(() => echo(m)) : echo(m)) })
		const establish = fake.provider.establishSecureChannel.bind(fake.provider)
		let opens = 0
		fake.provider.establishSecureChannel = async (appId) => {
			if (opens++ === 1) await secondOpen
			return establish(appId)
		}
		return { fake, grant, open }
	}

	test("a replaced run on the same wallet never tears down the channel a newer run opened there", async () => {
		const w = connectedTwice()
		w.open()
		const { connector, options } = await discovered([w.fake])
		const first = handled(connector.connect(options[0] as WalletOption, async () => true))
		await new Promise((r) => setTimeout(r, 0))
		const second = await connector.connect(options[0] as WalletOption, async () => true)
		w.grant()
		expect(await codeOf(first)).toBe("superseded")
		expect([connector.current()?.epoch, w.fake.disconnects]).toEqual([second.epoch, 0])
	})

	test("a drop the replaced run hears while a newer run reopens the same wallet leaves that run its channel to close", async () => {
		const w = connectedTwice()
		const { connector, options } = await discovered([w.fake])
		const told = vi.fn()
		connector.onDisconnect(told)
		const first = handled(connector.connect(options[0] as WalletOption, async () => true))
		await new Promise((r) => setTimeout(r, 0))
		const second = connector.connect(options[0] as WalletOption, async () => true)
		await new Promise((r) => setTimeout(r, 0))
		// The first run is subscribed, and the second is still opening its channel.
		w.fake.drop()
		w.open()
		const { epoch } = await second
		w.grant()
		expect(await codeOf(first)).toBe("superseded")
		expect([told.mock.calls.length, connector.current()?.epoch, w.fake.disconnects]).toEqual([0, epoch, 0])
		await connector.disconnect()
		expect([connector.current(), w.fake.disconnects]).toEqual([null, 1])
	})

	test("a replaced run's wallet dropping tells the page nothing and leaves the newer connection live", async () => {
		const a = granting()
		const r = await replacedWhileWaiting(a.fake)
		a.drop()
		await codeOf(r.replaced)
		expect([r.told.mock.calls.length, r.connector.current()?.epoch, r.next.disconnects]).toEqual([0, r.second.epoch, 0])
	})

	test("a replaced run whose grant its wallet's drop rejects rejects as superseded", async () => {
		const a = granting()
		const r = await replacedWhileWaiting(a.fake)
		a.drop()
		expect(await codeOf(r.replaced)).toBe("superseded")
	})

	test("a replaced run whose wallet declines its grant rejects as superseded, not denied", async () => {
		const a = granting()
		const declined = await replacedWhileWaiting(a.fake)
		a.decline(new Error("Capability denied by user"))
		expect(await codeOf(declined.replaced)).toBe("superseded")
	})

	test("a replaced run whose channel fails at its confirm rejects as superseded, not rejected", async () => {
		let fail = (_: Error) => {}
		const channel = await replacedWhileWaiting(fakeProvider({ hold: new Promise<void>((_, no) => (fail = no)) }))
		fail(new ProviderError(4001, "User rejected the request."))
		expect(await codeOf(channel.replaced)).toBe("superseded")
	})

	test("the current run's own wallet dropping mid-grant tells the page once and rejects as superseded", async () => {
		const a = granting()
		const { connector, options } = await discovered([a.fake])
		const told = vi.fn()
		connector.onDisconnect(told)
		const pending = handled(connector.connect(options[0] as WalletOption, async () => true))
		await new Promise((r) => setTimeout(r, 0))
		a.drop()
		expect(await codeOf(pending)).toBe("superseded")
		expect([told.mock.calls.length, connector.current()]).toEqual([1, null])
	})

	test("a connect replaced while its channel opens never shows its grid and cancels the pending channel", async () => {
		let opened = () => {}
		const slow = fakeProvider({ opening: new Promise<void>((r) => (opened = r)) })
		const next = fakeProvider({})
		const { connector, options } = await discovered([slow, next])
		const asked = vi.fn(async () => true)
		const replaced = handled(connector.connect(options[0] as WalletOption, asked))
		await new Promise((r) => setTimeout(r, 0))
		const second = await connector.connect(options[1] as WalletOption, async () => true)
		opened()
		expect(await codeOf(replaced)).toBe("superseded")
		expect([asked.mock.calls.length, slow.cancels, connector.current()?.epoch]).toEqual([0, 1, second.epoch])
	})

	test("a connect replaced while the live channel still closes opens nothing, and the newer connection stays live", async () => {
		let closed = () => {}
		const live = fakeProvider({ disconnecting: new Promise<void>((r) => (closed = r)) })
		const shared = fakeProvider({})
		const { connector, options } = await discovered([live, shared])
		const [liveOption, sharedOption] = options as [WalletOption, WalletOption]
		await connector.connect(liveOption, async () => true)
		const opens = vi.spyOn(shared.provider, "establishSecureChannel")
		const replaced = handled(connector.connect(sharedOption, async () => true))
		const second = await connector.connect(sharedOption, async () => true)
		closed()
		expect(await codeOf(replaced)).toBe("superseded")
		expect([opens.mock.calls.length, shared.disconnects, connector.current()?.epoch]).toEqual([1, 0, second.epoch])
	})

	test("hands out the wallet only while its connection is live", async () => {
		let release = () => {}
		const fake = fakeProvider({})
		const slow = fakeProvider({ hold: new Promise<void>((r) => (release = () => r())) })
		const { connector, options } = await discovered([fake, slow])
		expect(connector.current()).toBeNull()
		const connection = await connector.connect(options[0] as WalletOption, async () => true)
		expect(connector.current()).toMatchObject({ epoch: connection.epoch, grant: connection.grant })
		const next = connector.connect(options[1] as WalletOption, async () => true)
		expect(connector.current()).toBeNull()
		release()
		const second = await next
		expect(connector.current()?.epoch).toBe(second.epoch)
		expect([fake.disconnects, slow.disconnects]).toEqual([1, 0])
		fake.drop()
		expect(connector.current()?.epoch).toBe(second.epoch)
		slow.drop()
		expect(connector.current()).toBeNull()
		await connector.connect(options[0] as WalletOption, async () => true)
		await connector.disconnect()
		expect([connector.current(), fake.disconnects]).toEqual([null, 2])
		let answer = (_: boolean) => {}
		const late = handled(connector.connect(options[0] as WalletOption, () => new Promise<boolean>((r) => (answer = r))))
		await new Promise((r) => setTimeout(r, 0))
		await connector.disconnect()
		answer(true)
		expect(await codeOf(late)).toBe("superseded")
	})

	test("a target with no rollup version asks wallets for the node's", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { l1ChainId: 31337, rollupVersion: 1685378643 } })),
		)
		const asked: bigint[] = []
		const discover: Discover = (_t, chainInfo) => {
			asked.push(chainInfo.version.toBigInt())
			return { wallets: (async function* () {})(), cancel: () => {} }
		}
		await createRealConnector({ ...TARGET, rollupVersion: null }, MANIFEST, discover).discover(() => {}, new AbortController().signal)
		expect(asked).toEqual([1685378643n])
	})
})

test("loading the connector adds the seal method to the SDK's schema, so its proxy forwards and checks it", () => {
	expect(schemaHasMethod(WalletSchema, SPEND_SEAL_REQUEST)).toBe(true)
	expect((WalletSchema as unknown as Record<string, unknown>)[SPEND_SEAL_REQUEST]).toBe(SealSpendRequestSchema)
	expect(schemaHasMethod(WalletSchema, "sealValidityRequest")).toBe(false)
})
