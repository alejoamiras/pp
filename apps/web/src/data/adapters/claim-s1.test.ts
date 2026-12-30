import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import { type BridgeReceipt, type BridgeSession, discoveryPinFor, discoveryPinOf, parseStackManifest } from "@pp/bridge-core"
import { httpSigner, PolicySignerRefused, SignerUnreachable, signerAddress } from "@pp/bridge-core/policy-signer"
import type { TeePinResult } from "@pp/bridge-core/tee-pin"
import { ValidityRequestError, type ValidityLink } from "@pp/bridge-core/validity-request"
import type { Hex } from "viem"
import { describe, expect, test, vi } from "vitest"
import { A20, A32, MANIFEST } from "../../build/fixtures/stack-manifest"
import { BridgeFailure } from "../errors"
import { SIGNER_DEADLINE_MS } from "../signer-verdict"
import { virtualTimer } from "../../test-utils/timer"
import type { AztecAddress } from "../stack-types"
import type { WalletKind } from "../wallet/types"
import { type ClaimToSeal, claimSealer, type SealerSeams, staleAnchor } from "./claim-s1"
import { handled } from "../../test-utils/handled"
import { signerGoneElsewhere } from "../../test-utils/signer"

const PIN = { teeRegistry: A20("1e"), pcr0Hash: A32("3c"), teeL2Recipient: A32("1d") }
const REGISTRY_ARGS = { admin: A32("1a"), poster: A32("1b"), birthIntake: A32("1c"), aspSigner: A20("1f"), aspWindowSec: 900 }
const SEALING = parseStackManifest({
	...MANIFEST,
	bridge: { ...MANIFEST.bridge, ...PIN, registryArgs: REGISTRY_ARGS, signer: { url: "http://127.0.0.1:40109" } },
})
const RECIPIENT = A32("2c") as AztecAddress
/** A note's receipt at an Inbox leaf, the note's by default; its message key commits to the leaf. */
const receipt = (nullifier: bigint, leafIndex = nullifier): BridgeReceipt =>
	({
		nullifier,
		leafIndex,
		l1TxHash: `0x${nullifier.toString(16).padStart(64, "0")}`,
		messageKey: `0x${leafIndex.toString(16).padStart(64, "0")}`,
	}) as unknown as BridgeReceipt
const [R1, R2] = [receipt(9n), receipt(10n)]

/** The front's answer to `getAttestation`: a key whose address the pin read is asked about. */
const ATTESTED = JSON.stringify({ ok: true, result: { userData: { publicKeyX: A32("4a"), publicKeyY: A32("4b") } } })
const word = (n: string) => A32(n) as Hex
const LINK = { registerIndex: 3n } as ValidityLink
const KEY: TeePinResult = { ok: true, encKey: { x: word("5a"), y: word("5b") }, at: { number: 1n, hash: word("5c") }, local: true }
const NODE_INFO = {
	rollupVersion: 7,
	l1ContractAddresses: { rollupAddress: A20("61"), inboxAddress: A20("62"), outboxAddress: A20("63") },
}

/**
 * A sealer over fakes at each step; the anchor read fails with `anchorFailures` in turn, then answers a fresh anchor,
 * and `publish` reaches the signer, then answers `answers` in turn (throws each, or settles as a function's promise
 * does), then a sealed payload. `building` holds each publish
 * before it reaches the signer, and `signing` after, until each settles; either fails it if it rejects.
 */
function sealerRig(
	o: {
		signer?: SealerSeams["signer"]
		pin?: TeePinResult | (() => TeePinResult)
		answers?: unknown[]
		anchorFailures?: unknown[]
		link?: SealerSeams["link"]
		building?: Promise<void>
		signing?: Promise<void>
		timer?: SealerSeams["timer"]
	} = {},
) {
	const answers = [...(o.answers ?? [])]
	const anchorFailures = [...(o.anchorFailures ?? [])]
	let anchors = 0
	const anchor = vi.fn(async () => {
		const failure = anchorFailures.shift()
		if (failure !== undefined) throw failure
		return { anchor: ++anchors } as never
	})
	const publish = vi.fn(async (i: Parameters<NonNullable<SealerSeams["publish"]>>[0]) => {
		await o.building
		await i.signer("{}")
		await o.signing
		const next = answers.shift()
		if (typeof next === "function") return await next()
		if (next !== undefined) throw next
		return new ExecutionPayload([], [], [], [])
	})
	const sealer = claimSealer(SEALING, {} as never, {
		node: { getNodeInfo: async () => NODE_INFO } as never,
		signer: o.signer ?? (async () => ATTESTED),
		readPin: async () => (typeof o.pin === "function" ? o.pin() : (o.pin ?? KEY)),
		link: o.link ?? (async () => LINK),
		anchor,
		publish,
		...(o.timer ? { timer: o.timer } : {}),
	})
	if (!sealer) throw new Error("a manifest naming the signer gives a sealer")
	const claim = (receipts: readonly BridgeReceipt[], claimInput?: ClaimToSeal["client"]["claimInput"]): ClaimToSeal => ({
		client: { claimInput: claimInput ?? (async (_s, r) => ({ leafIndex: r.leafIndex }) as never) },
		session: {} as BridgeSession,
		receipts,
		recipient: RECIPIENT,
		claims: new ExecutionPayload([], [], [], []),
	})
	const seedOf = (call: number) => publish.mock.calls[call]?.[0].seed.toString()
	return { sealer, claim, publish, anchor, seedOf }
}

const codeOf = (p: Promise<unknown>) =>
	p.then(
		() => "sealed",
		(e: { code?: unknown }) => e.code,
	)

describe("the page's claims S1", () => {
	test("a manifest naming no signer gives no sealer", () => {
		expect(claimSealer(parseStackManifest(MANIFEST), {} as never)).toBeUndefined()
	})

	// Fails if the check made before the Ethereum spend passes for a signer whose front does not admit this page's origin,
	// which then refuses every seal of the claim that spend pays for.
	test("checks the signer as a seal reaches it, and a front that does not admit this page's origin fails the check", async () => {
		const ADMITTED = "http://127.0.0.1:5173"
		// The front answers its one page origin and refuses any other with a 403, before it reads a body.
		const front: typeof fetch = async (_url, init) =>
			(init?.headers as Record<string, string> | undefined)?.origin === ADMITTED
				? new Response(ATTESTED)
				: new Response(null, { status: 403 })
		const url = "http://127.0.0.1:40109"
		// Each check's code, and the page's verdict it leaves.
		const checked = async (o: Parameters<typeof sealerRig>[0]) => {
			const { sealer } = sealerRig(o)
			return [await codeOf(sealer.ready()), sealer.watch.verdict()?.kind ?? null]
		}
		expect(await checked({ signer: httpSigner(url, { origin: ADMITTED, fetch: front }) })).toEqual(["sealed", null])
		expect(await checked({ signer: httpSigner(url, { origin: "http://localhost:5173", fetch: front }) })).toEqual([
			"SIGNER_UNREACHABLE",
			"unreachable",
		])
		// A browser fails the fetch itself once the front refuses its preflight.
		const preflightRefused: typeof fetch = async () => Promise.reject(new TypeError("Failed to fetch"))
		expect(await checked({ signer: httpSigner(url, { fetch: preflightRefused }) })).toEqual(["SIGNER_UNREACHABLE", "unreachable"])
		expect(await checked({ pin: { ok: false, refusal: "PCR0_REFUSED" } })).toEqual(["SIGNER_UNTRUSTED", "untrusted"])
		expect(await checked({ pin: { ok: false, refusal: "TEE_NOT_REGISTERED" } })).toEqual(["SIGNER_UNPINNED", "unpinned"])
		// A signer busy at the key read is one attempt's answer, and leaves the verdict as it was.
		expect(await checked({ signer: async () => Promise.reject(new PolicySignerRefused("BUSY")) })).toEqual(["SIGNER_BUSY", null])
		const r = sealerRig()
		await r.sealer.ready()
		expect([r.anchor.mock.calls.length, r.publish.mock.calls.length]).toEqual([0, 0])
	})

	// Fails if the page's verdict misses one of the sealer's checks, or one claim's refusal at the signing step moves it.
	test("every key read, ready's or a seal's, writes the page's verdict; a refusal at the signing step does not", async () => {
		let pin: TeePinResult = { ok: false, refusal: "PCR0_REFUSED" }
		const r = sealerRig({ pin: () => pin, answers: [new PolicySignerRefused("BUSY")] })
		const { sealer } = r
		expect(sealer.watch.verdict()).toBeNull()
		expect(await codeOf(sealer.ready())).toBe("SIGNER_UNTRUSTED")
		expect(sealer.watch.verdict()).toEqual({ kind: "untrusted", code: "SIGNER_UNTRUSTED" })
		pin = KEY
		// The seal's key read passes and clears the verdict; its signing step's refusal is one claim's, and leaves it clear.
		expect(await codeOf(sealer.seal(r.claim([R1])))).toBe("SIGNER_BUSY")
		expect(sealer.watch.verdict()).toBeNull()
		pin = { ok: false, refusal: "TEE_NOT_REGISTERED" }
		expect(await codeOf(sealer.seal(r.claim([R1])))).toBe("SIGNER_UNPINNED")
		expect(sealer.watch.verdict()).toEqual({ kind: "unpinned", code: "SIGNER_UNPINNED" })
	})

	// Fails if a check that passed while the request was still being built drops the signing step's failure: the request
	// reached the signer after that check, so its failure is the newer answer.
	test("a signing step that fails after a check passed while its request was built writes the verdict", async () => {
		let build: () => void = () => {}
		const r = sealerRig({
			answers: [new SignerUnreachable()],
			building: new Promise((resolve) => {
				build = resolve
			}),
		})
		const sealed = handled(r.sealer.seal(r.claim([R1])))
		await vi.waitFor(() => expect(r.publish).toHaveBeenCalledOnce())
		expect(await codeOf(r.sealer.ready())).toBe("sealed")
		build()
		expect(await codeOf(sealed)).toBe("SIGNER_UNREACHABLE")
		expect(r.sealer.watch.verdict()).toEqual({ kind: "unreachable", code: "SIGNER_UNREACHABLE" })
	})

	// Fails if a check the deadline cuts reads as a signer that did not answer: the deadline spans the node's and L1's reads.
	test("a key read past the deadline fails as a check that did not finish, and leaves the signer unreachable", async () => {
		const timer = virtualTimer()
		const r = sealerRig({ signer: () => new Promise(() => {}), timer })
		const ready = codeOf(r.sealer.ready())
		timer.advance(SIGNER_DEADLINE_MS)
		expect(await ready).toBe("SIGNER_CHECK_TIMED_OUT")
		expect(r.sealer.watch.verdict()).toEqual({ kind: "unreachable", code: "SIGNER_CHECK_TIMED_OUT" })
	})

	// Fails if a seal whose signing step finds the signer gone leaves the page's verdict clear, so the claim's own Claim
	// again would be offered against a signer that refuses every claim, or if an S1 by another signer, which refuses this
	// claim alone, moves it.
	test("a signing step that finds the signer unreachable writes the verdict, as a key read would, and another signer's S1 writes none", async () => {
		const r = sealerRig({ answers: [new SignerUnreachable(), new ValidityRequestError("S1_INVALID")] })
		expect(await codeOf(r.sealer.seal(r.claim([R1])))).toBe("SIGNER_UNREACHABLE")
		expect(r.sealer.watch.verdict()).toEqual({ kind: "unreachable", code: "SIGNER_UNREACHABLE" })
		// The next seal's key read passes, which clears it, and the refusal after it writes nothing.
		expect(await codeOf(r.sealer.seal(r.claim([R1])))).toBe("SIGNER_REFUSED")
		expect(r.sealer.watch.verdict()).toBeNull()
	})

	// Fails if a signing step's failure that lands after a newer check settled overwrites that check's verdict: a seal left
	// with its signing step out (its bridge abandoned, the user signed in again) must not close the page over a signer
	// since found good, or relabel one since found untrusted.
	test.each([
		["a pass", KEY, null],
		["an untrusted signer", { ok: false, refusal: "PCR0_REFUSED" } as TeePinResult, { kind: "untrusted", code: "SIGNER_UNTRUSTED" }],
	] as const)("a signing step that fails after a newer check settled leaves that check's verdict: %s", async (_, later, verdict) => {
		let pin: TeePinResult = KEY
		let fail: (err: unknown) => void = () => {}
		const r = sealerRig({
			pin: () => pin,
			signing: new Promise((_, reject) => {
				fail = reject
			}),
		})
		const stale = handled(r.sealer.seal(r.claim([R1])))
		await vi.waitFor(() => expect(r.publish).toHaveBeenCalledOnce())
		pin = later
		await r.sealer.ready().catch(() => {})
		fail(new SignerUnreachable())
		expect(await codeOf(stale)).toBe("SIGNER_UNREACHABLE")
		expect(r.sealer.watch.verdict()).toEqual(verdict)
	})

	// Fails if a repeat of a claim the enclave already signed, or may have, asks it for another body: each claim has few
	// signing attempts, and only the same request at the same anchor and seed is answered from memory without counting.
	// Fails if a verdict on the signer that another step writes while a seal builds its request, after the seal's own
	// check, lets the request reach the signer, while the page says it claims nothing more through it.
	test("a verdict written while a seal builds its request asks the signer nothing", async () => {
		let release = () => {}
		const building = new Promise<void>((r) => {
			release = r
		})
		const requests: string[] = []
		const r = sealerRig({
			building,
			signer: async (payload) => {
				requests.push(payload)
				return ATTESTED
			},
		})
		const sealing = handled(r.sealer.seal(r.claim([R1])))
		await vi.waitFor(() => expect(r.publish).toHaveBeenCalledOnce())
		await signerGoneElsewhere(r.sealer.enclave)
		release()
		expect(await codeOf(sealing)).toBe("SIGNER_UNREACHABLE")
		// The other step's own request alone: the seal's left nothing.
		expect(requests.filter((p) => p === "{}")).toHaveLength(1)
	})

	test("keeps one seed and anchor for a claim until it lands or the sealer forgets them, and a seed is the transaction's output seed", async () => {
		const r = sealerRig({ answers: [new PolicySignerRefused("BUSY")] })
		expect(await codeOf(r.sealer.seal(r.claim([R1, R2])))).toBe("SIGNER_BUSY")
		await r.sealer.seal(r.claim([R1, R2]))
		expect(r.anchor).toHaveBeenCalledOnce()
		expect(r.seedOf(1)).toBe(r.seedOf(0))
		expect(r.publish.mock.calls[1]?.[0].anchor).toBe(r.publish.mock.calls[0]?.[0].anchor)
		const seeded = r.publish.mock.calls[1]?.[0].claims.capsules.map((c) => c.data.map(String))
		expect(seeded).toEqual([[r.seedOf(1)]])
		// Another claim, or the same claims in another order, is another request.
		await r.sealer.seal(r.claim([R2, R1]))
		expect(r.seedOf(2)).not.toBe(r.seedOf(0))
		r.sealer.landed(RECIPIENT, [R1, R2])
		await r.sealer.seal(r.claim([R1, R2]))
		expect([r.anchor.mock.calls.length, r.seedOf(3) === r.seedOf(0)]).toEqual([3, false])
		r.sealer.forget()
		await r.sealer.seal(r.claim([R2, R1]))
		expect([r.anchor.mock.calls.length, r.seedOf(4) === r.seedOf(2)]).toEqual([4, false])
	})

	// Fails if a seal that starts while another of the same claim is still preparing draws a seed of its own, which the
	// enclave signs as another request, or if a failed anchor read stays kept.
	test("concurrent seals of a claim share one seed and anchor, and a failed anchor read is read again", async () => {
		const r = sealerRig({ anchorFailures: [new Error("the node is down")] })
		const failed = await Promise.all([codeOf(r.sealer.seal(r.claim([R1]))), codeOf(r.sealer.seal(r.claim([R1])))])
		expect(failed).toEqual(["NOT_SENT", "NOT_SENT"])
		await Promise.all([r.sealer.seal(r.claim([R1])), r.sealer.seal(r.claim([R1]))])
		expect(r.anchor).toHaveBeenCalledTimes(2)
		expect(r.seedOf(1)).toBe(r.seedOf(0))
	})

	// Fails if the seed and anchor a claim keeps wait on one seal's own claim inputs, so that seal's failed read fails the
	// next seal of the claim.
	test("a retry seals after an earlier seal's claim inputs failed while the link was still loading", async () => {
		let loaded = () => {}
		const loading = new Promise<void>((resolve) => {
			loaded = resolve
		})
		const r = sealerRig({ link: () => loading.then(() => LINK) })
		const unread = async () => Promise.reject(new Error("the pool did not answer"))
		expect(await codeOf(r.sealer.seal(r.claim([R1], unread)))).toBe("NOT_SENT")
		const retry = codeOf(r.sealer.seal(r.claim([R1])))
		loaded()
		expect(await retry).toBe("sealed")
	})

	// Fails if a seal from a fresh session waits on the claim inputs of an earlier seal still reading them: it would never
	// settle here, as that read answers only after it.
	test("a retry from a fresh session seals while an earlier session's claim inputs are still being read", async () => {
		const r = sealerRig()
		let unread = (_e: Error) => {}
		const stale = handled(
			r.sealer.seal(
				r.claim(
					[R1],
					() =>
						new Promise((_resolve, reject) => {
							unread = reject
						}),
				),
			),
		)
		expect(await codeOf(r.sealer.seal(r.claim([R1])))).toBe("sealed")
		unread(new Error("the session was closed"))
		expect(await codeOf(stale)).toBe("NOT_SENT")
	})

	// Fails if a claim stays bound to an anchor no retry can be signed at: one the node no longer holds its messages at,
	// which no wallet can prove, or one whose L1→L2 tree predates the enclave key's registration, or if the check of the
	// latter reads another enclave's registration than the one the claim is sealed to.
	test.each([
		["the node no longer holds the claim's messages", "MESSAGE_NOT_IN_ANCHOR", "NOT_SENT"],
		["the enclave key had not reached Aztec", "SIGNER_NOT_IN_ANCHOR", "SIGNER_KEY_PENDING"],
	] as const)("draws a new seed and anchor once %s at the kept anchor", async (_, refusal, code) => {
		const r = sealerRig({ answers: [new ValidityRequestError(refusal)] })
		expect(await codeOf(r.sealer.seal(r.claim([R1])))).toBe(code)
		await r.sealer.seal(r.claim([R1]))
		expect(r.anchor).toHaveBeenCalledTimes(2)
		expect(r.seedOf(1)).not.toBe(r.seedOf(0))
		expect(r.publish.mock.calls[0]?.[0].tee).toBe(await signerAddress(async () => ATTESTED))
	})

	// Fails if a late refusal of a seal made at a dropped anchor drops the one a retry drew since: the next seal of the
	// claim would draw a third anchor, and the enclave would be asked to sign another body for it.
	test("a late refusal at a dropped anchor keeps the anchor a retry drew since", async () => {
		const refusals: ((e: unknown) => void)[] = []
		const gated = () => new Promise<never>((_, reject) => refusals.push(reject))
		const r = sealerRig({ answers: [gated, gated] })
		const both = [codeOf(r.sealer.seal(r.claim([R1]))), codeOf(r.sealer.seal(r.claim([R1])))]
		await vi.waitFor(() => expect(refusals).toHaveLength(2))
		refusals[0]?.(new ValidityRequestError("SIGNER_NOT_IN_ANCHOR"))
		expect(await Promise.race(both)).toBe("SIGNER_KEY_PENDING")
		expect(await codeOf(r.sealer.seal(r.claim([R1])))).toBe("sealed")
		refusals[1]?.(new ValidityRequestError("SIGNER_NOT_IN_ANCHOR"))
		expect(await Promise.all(both)).toEqual(["SIGNER_KEY_PENDING", "SIGNER_KEY_PENDING"])
		await r.sealer.seal(r.claim([R1]))
		expect(r.anchor).toHaveBeenCalledTimes(2)
		expect(r.seedOf(3)).toBe(r.seedOf(2))
	})

	// Fails if a claim's kept seed and anchor answer for its note's bridge at another leaf, as after a reorganisation
	// included the transaction again (an anchor read for the old leaf cannot prove the new message), or if the same
	// message from a replacement transaction, which is the same claim, asks the enclave for another body.
	test("a claim's seed and anchor follow its messages: kept for its message from another transaction, drawn again at another leaf", async () => {
		const r = sealerRig({ answers: [new PolicySignerRefused("BUSY"), new PolicySignerRefused("BUSY")] })
		expect(await codeOf(r.sealer.seal(r.claim([R1])))).toBe("SIGNER_BUSY")
		const replaced = { ...R1, l1TxHash: `0x${"bb".repeat(32)}` } as BridgeReceipt
		expect(await codeOf(r.sealer.seal(r.claim([replaced])))).toBe("SIGNER_BUSY")
		expect([r.anchor.mock.calls.length, r.seedOf(1) === r.seedOf(0)]).toEqual([1, true])
		await r.sealer.seal(r.claim([receipt(9n, 12n)]))
		expect(r.anchor).toHaveBeenCalledTimes(2)
		expect(r.seedOf(2)).not.toBe(r.seedOf(0))
	})

	// Fails if the signer's refusal, or its answer for another request, reaches the page as anything but a refusal that
	// sent nothing, in words the page shows.
	test("names the signer's, the pin's and the link's failures in the page's codes", async () => {
		const refusing = (error: string) => async () => JSON.stringify({ ok: false, error })
		const cases: [string, Parameters<typeof sealerRig>[0], string][] = [
			["an unreachable front", { signer: async () => Promise.reject(new SignerUnreachable()) }, "SIGNER_UNREACHABLE"],
			["a claim out of attempts", { signer: refusing("CAP_REACHED") }, "SIGNER_CAP_REACHED"],
			["an enclave without its chain", { signer: refusing("UNAVAILABLE") }, "SIGNER_BUSY"],
			["any other refusal", { signer: refusing("POLICY_REFUSED") }, "SIGNER_REFUSED"],
			["a refusal named like an object's own key", { signer: refusing("constructor") }, "SIGNER_REFUSED"],
			// The pin's refusals, by what the user can do next: retry, reload, or stop.
			["an L1 RPC that fails the pin read", { pin: { ok: false, refusal: "L1_UNAVAILABLE" } }, "RPC_FAILED"],
			["a pin on another deployment", { pin: { ok: false, refusal: "DEPLOYMENT_MISMATCH" } }, "DEPLOYMENT_MISMATCH"],
			["an enclave the registry does not hold", { pin: { ok: false, refusal: "TEE_NOT_REGISTERED" } }, "SIGNER_UNPINNED"],
			["a contract on the key's path the pin does not trust", { pin: { ok: false, refusal: "CODE_MISMATCH" } }, "SIGNER_UNTRUSTED"],
			["an enclave build the pin does not trust", { pin: { ok: false, refusal: "PCR0_REFUSED" } }, "SIGNER_UNTRUSTED"],
			["an encryption key the pin does not trust", { pin: { ok: false, refusal: "ENC_KEY_INVALID" } }, "SIGNER_UNTRUSTED"],
			["an S1 for another request", { answers: [new ValidityRequestError("S1_INVALID")] }, "SIGNER_REFUSED"],
			[
				"a request sealed to an enclave the registry does not hold",
				{ answers: [new ValidityRequestError("SIGNER_UNREGISTERED")] },
				"SIGNER_UNPINNED",
			],
			["a hub the node does not derive", { answers: [new ValidityRequestError("INSTANCE_MISMATCH")] }, "DEPLOYMENT_MISMATCH"],
			["a witness at another leaf", { answers: [new ValidityRequestError("NODE_INCONSISTENT")] }, "RPC_INCONSISTENT"],
			["a bridge read's coded failure", { answers: [new BridgeFailure("RPC_FAILED")] }, "RPC_FAILED"],
			["an uncoded failure", { answers: [new Error("fetch failed")] }, "NOT_SENT"],
		]
		for (const [what, o, code] of cases) {
			const r = sealerRig(o)
			expect(await codeOf(r.sealer.seal(r.claim([R1]))), what).toBe(code)
		}
	})

	// Fails if the page pins the wallet to another link than its claims' S1s carry, or shows a pin failure in no words.
	test("pins the wallet's discovery to the link its claims' S1s carry, and names the pin's failures in the page's codes", async () => {
		const core = {
			...{ chainId: 31337n, rollupVersion: 7n, teeRegistry: A20("1e"), teeL2Recipient: A32("1d") },
			...{ hub: A32("08"), token: SEALING.bridge?.token ?? A32("00"), portal: A20("b0") },
		} as ValidityLink["core"]
		const link = async () => ({ ...LINK, core })
		/** A PXE that keeps `kept` of what the token's pin write is given, or refuses the write with the token's `refusal`. */
		const wallet = (refusal?: string, kept: (args: Fr[]) => Fr[] = (a) => a) => {
			let written: Fr[] | undefined
			return {
				executeUtility: async (call: { name: string; args: Fr[] }) => {
					if (call.name === "store_discovery_pin" && refusal) throw new Error(`Assertion failed: ${refusal}`)
					if (call.name === "store_discovery_pin") written = [Fr.ONE, ...kept(call.args)]
					return { result: call.name === "discovery_pin" ? (written ?? Array(5).fill(Fr.ZERO)) : [] }
				},
			}
		}
		const w = wallet()
		const r = sealerRig({ link })
		await (await r.sealer.pinner())(w as never)
		await r.sealer.seal(r.claim([R1]))
		const published = r.publish.mock.calls[0]?.[0].link.core
		if (published === undefined) throw new Error("the sealer published nothing")
		expect(await discoveryPinOf(w as never, SdkAddress.fromStringUnsafe(core.token))).toEqual(discoveryPinFor(published))
		const pin = (o: Parameters<typeof sealerRig>[0], w: ReturnType<typeof wallet>) =>
			sealerRig(o)
				.sealer.pinner()
				.then((write) => write(w as never))
		const otherHash = (args: Fr[]) => [...args.slice(0, 3), (args[3] ?? Fr.ZERO).add(Fr.ONE)]
		expect([
			await codeOf(pin({ link }, wallet("token synced before discovery pin"))),
			await codeOf(pin({ link }, wallet("discovery pin differs"))),
			await codeOf(pin({ link }, wallet(undefined, otherHash))),
			await codeOf(pin({ link: async () => Promise.reject(new ValidityRequestError("INSTANCE_MISMATCH")) }, wallet())),
		]).toEqual(["SYNCED_BEFORE_PIN", "PIN_DIFFERS", "PIN_NOT_READ_BACK", "DEPLOYMENT_MISMATCH"])
		await expect(pin({ link }, wallet("node unreachable"))).rejects.toThrow("node unreachable")
	})

	// Fails if a wallet behind the S1's anchor, which proves nothing and sends nothing, reads as a send that may be out, or
	// if any other failure, or one from a kind of wallet it was not measured on, reads as nothing sent.
	test("reads a wallet behind the S1's anchor as nothing sent only in the shape measured on the iframe wallet", async () => {
		const message = (m: string) => `Error: Assertion failed: ${m}`
		const wrapped = (m: string) => new Error(JSON.stringify(message(m)))
		const BEHIND = "Last archive block number is smaller than the block number we want to prove against"
		expect((await staleAnchor(wrapped(BEHIND), "web"))?.code).toBe("CLAIM_ANCHOR_STALE")
		expect(await staleAnchor(wrapped("S1 anchor not in this transaction's archive"), "web")).toMatchObject({
			code: "CLAIM_ANCHOR_STALE",
		})
		const unproven: [unknown, WalletKind][] = [
			[wrapped(BEHIND), "extension"],
			[new Error(message(BEHIND)), "web"],
			[new Error(JSON.stringify("socket hang up"), { cause: wrapped(BEHIND) }), "web"],
			[wrapped("No non-nullified L1 to L2 message found"), "web"],
			["a string", "web"],
		]
		for (const [err, kind] of unproven) expect(await staleAnchor(err, kind)).toBeUndefined()
	})
})
