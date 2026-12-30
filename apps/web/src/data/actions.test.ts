import { describe, expect, test, vi } from "vitest"
import type { AztecAddress } from "./stack-types"
import { canDispatch, dispatchRefusal, guardAztec, NotGrantedError, type Refusal } from "./actions"
import { PIN_POLICY } from "./adapters/discovery-pin"
import { type AztecAction, pinScopes, requiredScopes, sendNeedsSpendWallet, stageManifest } from "./capabilities"
import type { AztecPort, Stage } from "./ports"
import { parseGrant, scopeKey } from "./wallet/grant"
import type { Grant } from "./wallet/types"

const at = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as AztecAddress
const T = { hub: at(0xa1), token: at(0xb2), sponsoredFpc: at(0xc3) }
const ACCOUNT = at(0x1c4f)
/** The SDK hands addresses back as `AztecAddress` objects; the parser reads them through `toString`. */
const sdkAddress = (a: string) => ({ toString: () => a, toJSON: () => a })

type Cap = Record<string, unknown>
const request = stageManifest("2b", T)
/** What a wallet that grants `asked` as asked answers, in the SDK's shapes. */
function answer(edit: (caps: Cap[]) => Cap[] = (c) => c, asked: { capabilities: unknown } = request): unknown {
	const caps = JSON.parse(JSON.stringify(asked.capabilities)) as Cap[]
	const mapped = caps.map((c) => (c.type === "accounts" ? { ...c, accounts: [{ alias: "main", item: sdkAddress(ACCOUNT) }] } : c))
	return { version: "1.0", granted: edit(mapped), wallet: { name: "w", version: "1" } }
}
const without = (type: string) => (caps: Cap[]) => caps.filter((c) => c.type !== type)
const allowed = (ans: unknown, action: AztecAction) => canDispatch(parseGrant(request, ans), action, "2b", T)
const SENDS: AztecAction[] = ["claim", "ragequit", "transferPrivate", "transferLabels", "transferPair", "unshield", "unshieldPair"]
/** Each action, by what a pinned deployment answers for it. */
const PINNED_AS: Record<AztecAction, Refusal | null> = {
	balances: null,
	notes: null,
	claim: null,
	ragequit: null,
	publicBalance: null,
	transferPrivate: null,
	transferLabels: null,
	transferPair: "UNSIGNED_OUTPUTS",
	unshield: "UNSIGNED_OUTPUTS",
	unshieldPair: "UNSIGNED_OUTPUTS",
	exitPublic: "EXITS_UNAVAILABLE",
	exitPrivate: null,
	exitPrivatePair: null,
	shield: null,
	openRequest: "REQUESTS_UNPAYABLE",
	payRequest: null,
	requestCodes: null,
	publicNotes: null,
	publicNoteValues: null,
	unshieldPublicNotes: null,
}
const ALL = Object.keys(PINNED_AS) as AztecAction[]
/** A build that bundles no exit co-signer, and a grant of every action's scopes. */
const UNSIGNED = { ...T, noExitCosigner: true as const }
const FULL: Grant = {
	accounts: [],
	contracts: [T.hub, T.token],
	scopes: new Set(ALL.flatMap((a) => requiredScopes(a, T))),
	privateEvents: [T.token],
}
/** The actions whose call is a send: what a build without an exit co-signer refuses. */
const SENDS_OF_ALL = ALL.filter((a) => requiredScopes(a, T).some((k) => k.startsWith("transaction|")))
/** Each port member by whether it sends; a new member fails to compile until it is named here. */
const MEMBERS: Record<keyof AztecPort, "send" | "read"> = {
	balancesByLabel: "read",
	notesByLabel: "read",
	publicBalance: "read",
	transferPrivate: "send",
	transferBatch: "send",
	unshield: "send",
	unshieldBatch: "send",
	shield: "send",
	ragequit: "send",
	exitPublic: "send",
	exitPrivate: "send",
	exitPrivateBatch: "send",
	openRequest: "send",
	payRequest: "send",
	requestCodes: "read",
	publicNotesByLabel: "read",
	publicNoteValues: "read",
	unshieldPublicNotes: "send",
}

describe("dispatch", () => {
	test("allows what was requested and granted in full", () => {
		for (const a of [...SENDS, "balances", "notes", "publicBalance"] as const) expect(allowed(answer(), a), a).toBe(true)
		expect(parseGrant(request, answer()).accounts).toEqual([ACCOUNT])
		// The 2b request does not name the public exit, whose client call comes with 2d.
		expect(dispatchRefusal(parseGrant(request, answer()), "exitPublic", "2b", T)).toBe("STAGE_UNSUPPORTED")
	})

	test("tells no wallet apart from a grant that leaves the action out, with the stage still checked first", () => {
		expect(dispatchRefusal(null, "claim", "2b", T)).toBe("AZTEC_NOT_CONNECTED")
		expect(dispatchRefusal(parseGrant(request, answer(without("transaction"))), "claim", "2b", T)).toBe("NOT_GRANTED")
		expect(dispatchRefusal(null, "exitPublic", "2b", T)).toBe("STAGE_UNSUPPORTED")
	})

	test("refuses every send when the grant lacks the transaction scope, and every dry run when it lacks simulation", () => {
		const noTx = answer(without("transaction"))
		for (const a of SENDS) expect(allowed(noTx, a), a).toBe(false)
		const noSim = answer(without("simulation"))
		for (const a of [...SENDS, "balances", "notes", "publicBalance"] as const) expect(allowed(noSim, a), a).toBe(false)
		expect(allowed(answer(without("contracts")), "claim")).toBe(false)
	})

	test("refuses one function the wallet dropped, and ignores what it granted beyond the request", () => {
		const dropUnshield = answer((caps) =>
			caps.map((c) => (c.type === "transaction" ? { ...c, scope: (c.scope as Cap[]).filter((s) => s.function !== "unshield") } : c)),
		)
		expect(allowed(dropUnshield, "unshield")).toBe(false)
		// A dropped scope on the token withdraws the whole contract: its other calls close too, and so does
		// the claim, whose call runs the token.
		expect(allowed(dropUnshield, "transferPrivate")).toBe(false)
		expect(allowed(dropUnshield, "claim")).toBe(false)
		const more = answer((caps) =>
			caps.map((c) =>
				c.type === "transaction"
					? { ...c, scope: [...(c.scope as Cap[]), { contract: sdkAddress(T.token), function: "shield" }] }
					: c,
			),
		)
		expect(canDispatch(parseGrant(request, more), "shield", "2c", T)).toBe(false)
		expect([...parseGrant(request, more).scopes].some((k) => k.endsWith("|shield"))).toBe(false)
	})

	test("grants nothing when either side carries a wildcard", () => {
		const wild = answer((caps) => caps.map((c) => (c.type === "transaction" ? { ...c, scope: "*" } : c)))
		expect(parseGrant(request, wild)).toMatchObject({ contracts: [], scopes: new Set() })
		const pattern = answer((caps) => caps.map((c) => (c.type === "contracts" ? { ...c, contracts: "*" } : c)))
		expect(allowed(pattern, "claim")).toBe(false)
		const none = { contracts: [], scopes: new Set() }
		const scoped = (edit: (s: Cap[]) => Cap[]) =>
			answer((cs) => cs.map((c) => (c.type === "transaction" ? { ...c, scope: edit(c.scope as Cap[]) } : c)))
		const wildIn = (patch: Cap) => scoped((s) => s.map((p, i) => (i ? p : { ...p, ...patch })))
		for (const patch of [{ contract: "*" }, { function: "*" }])
			expect(parseGrant(request, wildIn(patch)), Object.keys(patch)[0]).toMatchObject(none)
		expect(parseGrant(request, pattern)).toMatchObject(none)
		expect(parseGrant({ capabilities: [...request.capabilities, { type: "transaction", scope: "*" }] }, answer())).toMatchObject(none)
		// Every send rides the sponsor's call: without its send scope no send goes out, while a view still may.
		const noSponsor = scoped((s) => s.filter((p) => p.contract !== T.sponsoredFpc))
		expect([...SENDS, "publicBalance" as const].map((a) => allowed(noSponsor, a))).toEqual([...SENDS.map(() => false), true])
	})

	// The Send dialog reads only `transferLabels` for its button, though a one-label transaction goes through `transferPrivate`.
	test.each(["transfer_private", "transfer_private_labels", "transfer_private_pair"])(
		"a wallet that leaves out the token's %s is granted no send",
		(fn) => {
			const drop = (scope: unknown) => (scope as Cap[]).filter((p) => p.function !== fn)
			const held = answer((caps) =>
				caps.map((c) =>
					c.type === "transaction"
						? { ...c, scope: drop(c.scope) }
						: c.type === "simulation"
							? { ...c, transactions: { scope: drop((c.transactions as Cap).scope) } }
							: c,
				),
			)
			expect([allowed(held, "transferPrivate"), allowed(held, "transferLabels"), allowed(held, "transferPair")]).toEqual([
				false,
				false,
				false,
			])
		},
	)

	test("a grant held from before the one-call send refuses the batch before the port is called", async () => {
		const drop = (scope: unknown) => (scope as Cap[]).filter((p) => p.function !== "transfer_private_labels")
		const held = answer((caps) =>
			caps.map((c) =>
				c.type === "transaction"
					? { ...c, scope: drop(c.scope) }
					: c.type === "simulation"
						? { ...c, transactions: { scope: drop((c.transactions as Cap).scope) } }
						: c,
			),
		)
		expect(allowed(held, "transferLabels")).toBe(false)
		const transferBatch = vi.fn(async () => ({ txHash: "0x01" as const, status: "success" as const }))
		const port = guardAztec({ transferBatch } as unknown as AztecPort, (a) => (allowed(held, a) ? null : "NOT_GRANTED"))
		const sends = [{ label: 1n, amount: 1n }]
		await expect(
			port.transferBatch(ACCOUNT, { to: ACCOUNT, sends }, { epoch: 1, handoff: () => {}, live: () => true }),
		).rejects.toMatchObject({
			action: "transferLabels",
		})
		expect(transferBatch).not.toHaveBeenCalled()
	})

	test("refuses with no grant, outside the stage, or off the granted contracts", () => {
		const scopes = new Set([...requiredScopes("claim", T), ...requiredScopes("shield", T)])
		const can = (g: Grant | null, a: AztecAction) => canDispatch(g, a, "2b", T)
		const all: Grant = { accounts: [], contracts: [T.hub, T.token], scopes, privateEvents: [] }
		const refused = [can(all, "shield"), can(null, "claim"), can({ ...all, contracts: [T.token] }, "claim")]
		expect([can(all, "claim"), ...refused]).toEqual([true, false, false, false])
	})

	// Fails if a build whose claims publish an S1 dispatches a claim its wallet granted without `emit_validity`.
	test("a claim that publishes an S1 needs the token's emit_validity granted too", () => {
		const s1 = { ...T, claimS1: true }
		const plain = new Set(requiredScopes("claim", T))
		const grant = (scopes: Set<string>): Grant => ({ accounts: [], contracts: [T.hub, T.token], scopes, privateEvents: [] })
		expect(canDispatch(grant(plain), "claim", "2a", T)).toBe(true)
		expect(canDispatch(grant(plain), "claim", "2a", s1)).toBe(false)
		expect(canDispatch(grant(new Set(requiredScopes("claim", s1))), "claim", "2a", s1)).toBe(true)
		// Sent, never simulated: the page asks for no simulation of a send.
		expect(requiredScopes("claim", s1).filter((k) => !plain.has(k))).toEqual([scopeKey("transaction", T.token, "emit_validity")])
	})

	// Fails if a pinned build lets the public withdrawal, a send whose notes no S1 covers, or a payment request nothing on
	// it can pay reach the wallet, refuses anything else (the ragequit and the sealed sends and private withdrawals, which
	// publish an S1, included), or dispatches a token action under a grant without the pin's calls; if an unpinned build
	// refuses for the pin; or if a pinned build whose claims publish no S1 lets out a private send or withdrawal, which
	// nothing there seals.
	test("a pinned deployment refuses its public withdrawal and the sends that publish no S1 before the grant and the port", async () => {
		const pinned = { ...T, claimS1: true, pin: PIN_POLICY }
		const scopes = new Set([...ALL.flatMap((a) => requiredScopes(a, pinned)), ...pinScopes(pinned)])
		const full: Grant = { accounts: [], contracts: [T.hub, T.token], scopes, privateEvents: [T.token] }
		const pinless: Grant = { ...full, scopes: new Set([...scopes].filter((k) => !pinScopes(pinned).includes(k))) }
		for (const [a, why] of Object.entries(PINNED_AS) as [AztecAction, Refusal | null][]) {
			expect(dispatchRefusal(full, a, "2e", pinned), a).toBe(why)
			expect(canDispatch(full, a, "2e", pinned), a).toBe(why === null)
			expect(dispatchRefusal(null, a, "2e", pinned), a).toBe(why ?? "AZTEC_NOT_CONNECTED")
			expect(dispatchRefusal(pinless, a, "2e", pinned), a).toBe(why ?? "NOT_GRANTED")
			expect(dispatchRefusal(full, a, "2e", { ...T, claimS1: true }), a).toBeNull()
		}
		const refusal = (a: AztecAction) => dispatchRefusal(full, a, "2e", pinned)
		const members: [keyof AztecPort, Refusal | null][] = [
			["ragequit", null],
			["exitPrivateBatch", null],
			// Its wallet seals a send from several labels, never the pair, which stays refused.
			["transferBatch", null],
			["unshieldBatch", "UNSIGNED_OUTPUTS"],
			["openRequest", "REQUESTS_UNPAYABLE"],
			["shield", null],
			["unshieldPublicNotes", null],
		]
		for (const [member, why] of members) {
			const inner = vi.fn(async () => ({ txHash: "0x01" as const, status: "success" as const }))
			const port = guardAztec({ [member]: inner } as unknown as AztecPort, refusal, sendNeedsSpendWallet(pinned))
			const call = port[member] as (...a: unknown[]) => Promise<unknown>
			const sent = call(ACCOUNT, {}, { epoch: 1, handoff: () => {} })
			if (why === null) await expect(sent, member).resolves.toMatchObject({ status: "success" })
			else await expect(sent, member).rejects.toMatchObject({ name: "BridgeFailure", code: why })
			expect(inner, member).toHaveBeenCalledTimes(why === null ? 1 : 0)
		}
		const unsealed = { ...T, pin: PIN_POLICY }
		const sealedSpends = ["transferPrivate", "transferLabels", "exitPrivate", "exitPrivatePair"] as const
		expect(sealedSpends.map((a) => dispatchRefusal(full, a, "2e", unsealed))).toEqual([
			"UNSIGNED_OUTPUTS",
			"UNSIGNED_OUTPUTS",
			"EXITS_UNAVAILABLE",
			"EXITS_UNAVAILABLE",
		])
	})

	// Fails if a build with no exit co-signer lets a send reach the wallet, whatever the grant, refuses a read, or lets the
	// pin's refusals stand in for its own; or if a build that bundles one refuses anything.
	test("a build that bundles no exit co-signer refuses every send before the grant, a pinned one too, and no read", () => {
		const both = { ...T, claimS1: true, pin: PIN_POLICY, noExitCosigner: true as const }
		const all: Grant = { ...FULL, scopes: new Set([...ALL.flatMap((a) => requiredScopes(a, both)), ...pinScopes(both)]) }
		for (const a of ALL) {
			const why = SENDS_OF_ALL.includes(a) ? "READ_ONLY" : null
			expect(dispatchRefusal(FULL, a, "2e", UNSIGNED), a).toBe(why)
			expect(canDispatch(FULL, a, "2e", UNSIGNED), a).toBe(why === null)
			expect(dispatchRefusal(null, a, "2e", UNSIGNED), a).toBe(why ?? "AZTEC_NOT_CONNECTED")
			expect(dispatchRefusal(all, a, "2e", both), a).toBe(why)
			expect(dispatchRefusal(FULL, a, "2e", T), a).toBeNull()
		}
	})

	// Fails if a wallet that grants exactly what such a build asks cannot run every read.
	test("a grant of the reduced request runs every read", () => {
		const asked = stageManifest("2e", UNSIGNED)
		const granted = parseGrant(asked, answer(undefined, asked))
		for (const a of ALL) expect(dispatchRefusal(granted, a, "2e", UNSIGNED), a).toBe(SENDS_OF_ALL.includes(a) ? "READ_ONLY" : null)
	})

	test.each([
		{ t: UNSIGNED, build: "no exit co-signer", why: "READ_ONLY" },
		{ t: T, build: "an exit co-signer", why: null },
	])("a build with $build: each sending member reaches the port only where it can settle, each read always", async ({ t, why }) => {
		for (const [member, kind] of Object.entries(MEMBERS) as [keyof AztecPort, "send" | "read"][]) {
			const inner = vi.fn(async () => ({ txHash: "0x01" as const, status: "success" as const }))
			const port = guardAztec({ [member]: inner } as unknown as AztecPort, (a) => dispatchRefusal(FULL, a, "2e", t))
			const sent = (port[member] as (...a: unknown[]) => Promise<unknown>)(ACCOUNT, {}, { epoch: 1, handoff: () => {} })
			const refused = why !== null && kind === "send"
			if (refused) await expect(sent, member).rejects.toMatchObject({ name: "BridgeFailure", code: why })
			else await expect(sent, member).resolves.toMatchObject({ status: "success" })
			expect(inner, member).toHaveBeenCalledTimes(refused ? 0 : 1)
		}
	})

	test("the guarded port refuses before calling the inner port", async () => {
		const ragequit = vi.fn(async () => ({ txHash: "0x01" as const, status: "success" as const }))
		const port = guardAztec({ ragequit } as unknown as AztecPort, (a) => (a === "ragequit" ? "NOT_GRANTED" : null))
		await expect(
			port.ragequit(
				ACCOUNT,
				{ payee: "0x0000000000000000000000000000000000000001", label: 1n, amount: 1n },
				{ epoch: 1, handoff: () => {}, live: () => true },
			),
		).rejects.toBeInstanceOf(NotGrantedError)
		expect(ragequit).not.toHaveBeenCalled()
	})

	test("a send that reads before its handoff, or sends several functions, needs every one of them granted", async () => {
		const needs: [keyof AztecPort, AztecAction[], boolean?][] = [
			["transferPrivate", ["transferPrivate", "notes"]],
			["transferBatch", ["transferLabels", "transferPair", "notes"]],
			// Where the wallet seals it: one row's `transfer_private` or several labels', never the pair.
			["transferBatch", ["transferLabels", "transferPrivate", "notes"], true],
			["unshield", ["unshield", "notes"]],
			["unshieldBatch", ["unshield", "unshieldPair", "notes"]],
			["ragequit", ["ragequit", "notes"]],
			["shield", ["shield", "publicBalance"]],
			["exitPublic", ["exitPublic", "publicBalance"]],
			["exitPrivate", ["exitPrivate", "notes"]],
			["exitPrivateBatch", ["exitPrivate", "exitPrivatePair", "notes"]],
			["openRequest", ["openRequest", "requestCodes"]],
			["payRequest", ["payRequest", "publicBalance"]],
			// Reads the label's public notes for the cap before the handoff; no allow list, as no label check applies.
			["unshieldPublicNotes", ["unshieldPublicNotes", "publicNoteValues"]],
		]
		for (const [member, actions, sealed] of needs)
			for (const withheld of actions) {
				const inner = vi.fn(async () => ({ txHash: "0x01" as const, status: "success" as const }))
				const refusal = (a: AztecAction) => (a === withheld ? "NOT_GRANTED" : null)
				const port = guardAztec({ [member]: inner } as unknown as AztecPort, refusal, sealed)
				const call = port[member] as (...a: unknown[]) => Promise<unknown>
				await expect(call(ACCOUNT, {}, { epoch: 1, handoff: () => {} }), `${member} without ${withheld}`).rejects.toMatchObject({
					action: withheld,
				})
				expect(inner, `${member} without ${withheld}`).not.toHaveBeenCalled()
			}
		for (const [member] of needs) {
			const inner = vi.fn(async () => ({ txHash: "0x01" as const, status: "success" as const }))
			const call = guardAztec({ [member]: inner } as unknown as AztecPort, () => null)[member] as (
				...a: unknown[]
			) => Promise<unknown>
			await expect(call(ACCOUNT, {}, { epoch: 1, handoff: () => {} }), `${member} granted`).resolves.toMatchObject({
				status: "success",
			})
		}
	})
})

describe("the contracts an action's call registers", () => {
	const STAGES: Stage[] = ["2a", "2b", "2c", "2d", "2e"]
	/** A wallet's answer to `stage`'s request that grants it as asked, except for `contracts` when given. */
	function grantAt(stage: Stage, contracts?: AztecAddress[]): Grant {
		const req = stageManifest(stage, T)
		const granted = req.capabilities.map((c) =>
			c.type === "accounts"
				? { ...c, accounts: [{ item: sdkAddress(ACCOUNT) }] }
				: c.type === "contracts" && contracts
					? { ...c, contracts: contracts.map(sdkAddress) }
					: c,
		)
		return parseGrant(req, { granted })
	}

	test("a grant that keeps the hub and drops the token refuses the five hub actions, whose calls run the token", () => {
		const hubOnly = grantAt("2e", [T.hub])
		expect(hubOnly.contracts).toEqual([T.hub])
		const hubActions = ["claim", "ragequit", "exitPublic", "exitPrivate", "exitPrivatePair"] as const
		expect(hubActions.map((a) => dispatchRefusal(hubOnly, a, "2e", T))).toEqual(hubActions.map(() => "NOT_GRANTED"))
	})

	// The stage that first requests each action, written out rather than read from the table.
	test.each<[AztecAction, Stage]>([
		["balances", "2a"],
		["notes", "2a"],
		["claim", "2a"],
		["ragequit", "2a"],
		["publicBalance", "2b"],
		["transferPrivate", "2b"],
		["transferLabels", "2b"],
		["transferPair", "2b"],
		["unshield", "2b"],
		["unshieldPair", "2b"],
		["shield", "2c"],
		["exitPublic", "2d"],
		["exitPrivate", "2e"],
		["exitPrivatePair", "2e"],
		["openRequest", "2c"],
		["payRequest", "2c"],
		["requestCodes", "2c"],
		["publicNotes", "2c"],
		["publicNoteValues", "2c"],
		["unshieldPublicNotes", "2c"],
	])("a full grant at every stage leaves %s as it was: allowed from stage %s on", (action, from) => {
		const got = STAGES.map((s) => dispatchRefusal(grantAt(s), action, s, T))
		expect(got).toEqual(STAGES.map((s) => (s >= from ? null : "STAGE_UNSUPPORTED")))
	})
})
