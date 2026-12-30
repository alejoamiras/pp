import { describe, expect, test } from "vitest"
import type { AztecAddress } from "./stack-types"
import { offersCollect, offersExits, offersRagequit, requiredScopes, stageManifest } from "./capabilities"
import { CHECKED_HUB } from "./adapters/checked-hub"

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
		["2a", manifest(A, A, [], views)],
		["2b", manifest([...A, PUBLIC, ...B], [...A, ...B], [], views)],
		["2c", manifest([...A, PUBLIC, ...B, ...C], [...A, ...B, ...C])],
		["2d", manifest([...A, PUBLIC, ...B, ...C, ...D], [...A, ...B, ...C, ...D])],
		["2e", manifest([...A, PUBLIC, ...B, ...C, ...D, ...E], [...A, ...B, ...C, ...D, ...E])],
	] as const)("stage %s equals its literal and names no wildcard", (stage, literal) => {
		const m = stageManifest(stage, T)
		expect(m).toEqual(literal)
		expect(JSON.stringify(m)).not.toContain("*")
	})
})

describe("claims that publish an S1", () => {
	// Fails if a build whose claims publish an S1 connects without the token's `emit_validity`, which its claim, its
	// ragequit and its sealed sends call and the wallet would refuse, asks for it twice, or if a build without one asks
	// for it.
	test("ask for the token's emit_validity once in both send buckets, which the claim, the ragequit and the sends need", () => {
		for (const action of ["claim", "ragequit", "transferPrivate", "transferLabels"] as const) {
			const added = requiredScopes(action, { ...T, claimS1: true }).filter((k) => !requiredScopes(action, T).includes(k))
			expect(added, action).toEqual([`simulation.transactions|${T.token}|emit_validity`, `transaction|${T.token}|emit_validity`])
		}
		const emit = fn(T.token, "emit_validity")
		const s1 = { ...T, claimS1: true }
		for (const stage of ["2a", "2e"] as const) {
			const plain = stageManifest(stage, T)
			const sealing = stageManifest(stage, s1)
			const [, , sim, sent] = plain.capabilities
			expect(sealing.capabilities).toEqual(
				plain.capabilities.map((c) =>
					c === sim
						? { ...sim, transactions: { scope: [...A.slice(0, 1), emit, ...sim.transactions.scope.slice(1)] } }
						: c === sent
							? { ...sent, scope: [...A.slice(0, 1), emit, ...sent.scope.slice(1)] }
							: c,
				),
			)
			expect(JSON.stringify(plain)).not.toContain("emit_validity")
		}
	})
})

describe("a deployment whose hub is checked", () => {
	// Fails if a checked hub's build asks for a send it refuses or leaves out the ragequit it lets through.
	test("asks for the ragequit, the sends it seals, and no send it refuses", () => {
		const emit = fn(T.token, "emit_validity")
		const checked = stageManifest("2e", { ...T, claimS1: true, checkedHub: CHECKED_HUB })
		const kept = [A[0], emit, fn(T.hub, "ragequit")]
		const payable = [B[0], B[1], ...C.filter((s) => s.function !== "open_request")]
		expect(checked).toEqual(manifest([...kept, PUBLIC, ...payable], [...kept, ...payable]))
	})
})

describe("a build that bundles no exit co-signer", () => {
	// Fails if such a build asks for an exit it refuses, the ragequit a checked hub lets through included, or drops any
	// other scope.
	test("asks for every scope but the four exits, and one with a checked hub asks what the hub asks but the ragequit", () => {
		expect(stageManifest("2e", { ...T, noExitCosigner: true })).toEqual(manifest([A[0], PUBLIC, ...B, ...C], [A[0], ...B, ...C]))
		const kept = [A[0], fn(T.token, "emit_validity")]
		const payable = [B[0], B[1], ...C.filter((s) => s.function !== "open_request")]
		expect(stageManifest("2e", { ...T, claimS1: true, checkedHub: CHECKED_HUB, noExitCosigner: true })).toEqual(
			manifest([...kept, PUBLIC, ...payable], [...kept, ...payable]),
		)
	})
})

describe("what a build offers", () => {
	// Fails if a checked hub's refusal of the withdrawals takes the ragequit or Collect with it, or a build without an
	// exit co-signer offers either.
	test.each([
		{ build: "an exit co-signer", t: {}, offers: [true, true, true] },
		{ build: "no exit co-signer", t: { noExitCosigner: true as const }, offers: [false, false, false] },
		{ build: "a checked hub", t: { checkedHub: CHECKED_HUB }, offers: [false, true, true] },
		{
			build: "a checked hub and no exit co-signer",
			t: { checkedHub: CHECKED_HUB, noExitCosigner: true as const },
			offers: [false, false, false],
		},
	])("a build with $build offers the withdrawals, the ragequit and Collect: $offers", ({ t, offers }) => {
		expect([offersExits(t), offersRagequit(t), offersCollect(t)]).toEqual(offers)
	})
})
