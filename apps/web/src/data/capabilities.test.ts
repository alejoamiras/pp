import { describe, expect, test } from "vitest"
import type { AztecAddress } from "./stack-types"
import { offersCollect, offersExits, offersPrivateExits, offersRagequit, requiredScopes, stageManifest } from "./capabilities"
import { PIN_POLICY } from "./adapters/discovery-pin"

const at = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as AztecAddress
const T = { hub: at(0xa1), token: at(0xb2), sponsoredFpc: at(0xc3) }
const fn = (contract: AztecAddress, f: string) => ({ contract, function: f })
const sponsor = fn(T.sponsoredFpc, "sponsor_unconditionally")
const views = [fn(T.token, "private_balances_by_label"), fn(T.token, "private_notes_by_label")]
/** From 2c on, the token's public notes: a shield's or a paid request's, apart from the private balances. */
const publicNoteViews = [...views, fn(T.token, "public_note_balances_by_label"), fn(T.token, "public_notes_by_label")]

const events = { type: "data", privateEvents: { contracts: [T.token] } }

const manifest = (simulated: object[], sent: object[], data: object[] = [events], utilities: object[] = publicNoteViews) => ({
	version: "1.0",
	metadata: { name: "pp", version: "0.1.0" },
	capabilities: [
		{ type: "accounts", canGet: true, canCreateAuthWit: false },
		{ type: "contracts", contracts: [T.hub, T.token], canRegister: true, canGetMetadata: true },
		{ type: "simulation", transactions: { scope: [...simulated, sponsor] }, utilities: { scope: utilities } },
		{ type: "transaction", scope: [...sent, sponsor] },
		...data,
	],
})

const A = [fn(T.hub, "claim_from_pool"), fn(T.hub, "ragequit")]
const B = [
	fn(T.token, "transfer_private"),
	fn(T.token, "transfer_private_labels"),
	fn(T.token, "transfer_private_pair"),
	fn(T.token, "unshield"),
	fn(T.token, "unshield_pair"),
]
const C = [fn(T.token, "shield"), fn(T.token, "open_request"), fn(T.token, "pay_request"), fn(T.token, "unshield_public_notes")]
const D = [fn(T.hub, "exit_public")]
const E = [fn(T.hub, "exit_private"), fn(T.hub, "exit_private_pair")]
const PUBLIC = fn(T.token, "balance_of_public")

describe("the stage manifests", () => {
	test.each([
		["2a", manifest([], A, [], views)],
		["2b", manifest([PUBLIC], [...A, ...B], [], views)],
		["2c", manifest([PUBLIC], [...A, ...B, ...C])],
		["2d", manifest([PUBLIC], [...A, ...B, ...C, ...D])],
		["2e", manifest([PUBLIC], [...A, ...B, ...C, ...D, ...E])],
	] as const)("stage %s equals its literal and names no wildcard", (stage, literal) => {
		const m = stageManifest(stage, T)
		expect(m).toEqual(literal)
		expect(JSON.stringify(m)).not.toContain("*")
	})
})

describe("what the page simulates", () => {
	// Fails if the page asks to simulate any send, which would let a wallet hand it what a spend's calls ask of the
	// account's keys, or drops the sponsor's call the claim's preflight simulates.
	test("asks to simulate no send, only the public views and the sponsor's call the claim's preflight runs alone", () => {
		const m = stageManifest("2e", { ...T, claimS1: true })
		const sim = m.capabilities.find((c) => c.type === "simulation")
		expect(sim?.type === "simulation" && sim.transactions.scope).toEqual([PUBLIC, sponsor])
		expect(requiredScopes("claim", T)).toContain(`simulation.transactions|${T.sponsoredFpc}|sponsor_unconditionally`)
		for (const action of ["ragequit", "transferPrivate", "exitPrivate", "shield", "payRequest"] as const)
			expect(
				requiredScopes(action, T).filter((k) => k.startsWith("simulation.")),
				action,
			).toEqual([])
	})
})

describe("claims that publish an S1", () => {
	// Fails if a build whose claims publish an S1 connects without the token's `emit_validity`, which its claim, its
	// ragequit and its sealed sends and exits call and the wallet would refuse, asks for it twice, asks to simulate it,
	// or if a build without one asks for it.
	test("ask for the token's emit_validity once, to send, which the claim, the ragequit, the sends and the exits need", () => {
		for (const action of ["claim", "ragequit", "transferPrivate", "transferLabels", "exitPrivate", "exitPrivatePair"] as const) {
			const added = requiredScopes(action, { ...T, claimS1: true }).filter((k) => !requiredScopes(action, T).includes(k))
			expect(added, action).toEqual([`transaction|${T.token}|emit_validity`])
		}
		const emit = fn(T.token, "emit_validity")
		const s1 = { ...T, claimS1: true }
		for (const stage of ["2a", "2e"] as const) {
			const plain = stageManifest(stage, T)
			const sealing = stageManifest(stage, s1)
			const [, , , sent] = plain.capabilities
			if (sent?.type !== "transaction") throw new Error("a sending build's request lists its sends")
			expect(sealing.capabilities).toEqual(
				plain.capabilities.map((c) => (c === sent ? { ...sent, scope: [...A.slice(0, 1), emit, ...sent.scope.slice(1)] } : c)),
			)
			expect(JSON.stringify(plain)).not.toContain("emit_validity")
		}
	})
})

describe("a deployment whose wallet discovery is pinned", () => {
	// Fails if a pinned build connects without the pin's calls, which the wallet would refuse before any token read, asks
	// for a send it refuses or leaves out the ragequit or a sealed spend it lets through, or if an unpinned build asks for
	// either pin call.
	test("asks for the token's two pin calls as utilities, the ragequit, the sends and exits it seals, and no send it refuses", () => {
		const emit = fn(T.token, "emit_validity")
		const pinned = stageManifest("2e", { ...T, claimS1: true, pin: PIN_POLICY })
		const kept = [A[0], emit, fn(T.hub, "ragequit")]
		const pins = [fn(T.token, "store_discovery_pin"), fn(T.token, "discovery_pin")]
		const payable = [B[0], B[1], ...C.filter((s) => s.function !== "open_request"), ...E]
		expect(pinned).toEqual(manifest([PUBLIC], [...kept, ...payable], [events], [...publicNoteViews, ...pins]))
		expect(JSON.stringify(stageManifest("2e", { ...T, claimS1: true }))).not.toMatch(/discovery_pin/)
	})
})

describe("a build that bundles no exit co-signer", () => {
	// Fails if such a build asks for any send, the sponsor that rides in each included, or a transaction capability,
	// whose empty scope a wallet could read as it likes; or if it drops a read.
	test.each([
		["unpinned", {}, publicNoteViews],
		[
			"pinned",
			{ claimS1: true, pin: PIN_POLICY },
			[...publicNoteViews, fn(T.token, "store_discovery_pin"), fn(T.token, "discovery_pin")],
		],
	])("asks for its reads alone, %s: no send, no sponsor and no transaction capability", (_, build, utilities) => {
		const [accounts, contracts] = manifest([], []).capabilities
		expect(stageManifest("2e", { ...T, ...build, noExitCosigner: true })).toEqual({
			...manifest([], []),
			capabilities: [
				accounts,
				contracts,
				{ type: "simulation", transactions: { scope: [PUBLIC] }, utilities: { scope: utilities } },
				events,
			],
		})
	})
})

describe("what a build offers", () => {
	// Fails if a pin's refusal of the public withdrawal takes the ragequit, Collect, or where the wallet seals it the
	// private withdrawal with it; if a pin lets a private withdrawal out where nothing seals it; or if a build without an
	// exit co-signer offers any of them.
	test.each([
		{ build: "an exit co-signer", t: {}, offers: [true, true, true, true] },
		{ build: "no exit co-signer", t: { noExitCosigner: true as const }, offers: [false, false, false, false] },
		{ build: "a pin", t: { pin: PIN_POLICY }, offers: [false, false, true, true] },
		{ build: "a pin and sealed claims", t: { pin: PIN_POLICY, claimS1: true }, offers: [false, true, true, true] },
		{
			build: "a pin and no exit co-signer",
			t: { pin: PIN_POLICY, noExitCosigner: true as const },
			offers: [false, false, false, false],
		},
	])("a build with $build offers the public and private withdrawals, the ragequit and Collect: $offers", ({ t, offers }) => {
		expect([offersExits(t), offersPrivateExits(t), offersRagequit(t), offersCollect(t)]).toEqual(offers)
	})
})
