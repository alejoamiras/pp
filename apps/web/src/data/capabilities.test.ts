import { describe, expect, test } from "vitest"
import type { AztecAddress } from "./stack-types"
import {
	type CheckedHubPolicy,
	offersCollect,
	offersPrivateExits,
	offersRagequit,
	pageOffers,
	requiredScopes,
	stageManifest,
} from "./capabilities"
import { CHECKED_HUB } from "./adapters/checked-hub"
import type { Stage } from "./ports"

const at = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as AztecAddress
const T = { hub: at(0xa1), token: at(0xb2), sponsoredFpc: at(0xc3) }
const fn = (contract: AztecAddress, f: string) => ({ contract, function: f })
const sponsor = fn(T.sponsoredFpc, "sponsor_unconditionally")
const views = [fn(T.token, "private_balances_by_label"), fn(T.token, "private_notes_by_label")]

/** The request of a build that sends `sends`, each with the sponsor, whose call alone it simulates: the claim's preflight. */
const manifest = (sends: object[]) => ({
	version: "1.0",
	metadata: { name: "pp", version: "0.1.0" },
	capabilities: [
		{ type: "accounts", canGet: true, canCreateAuthWit: false },
		{ type: "contracts", contracts: [T.hub, T.token], canRegister: true, canGetMetadata: true },
		{ type: "simulation", transactions: { scope: [sponsor] }, utilities: { scope: views } },
		{ type: "transaction", scope: [...sends, sponsor] },
	],
})

const A = [fn(T.hub, "claim_from_pool"), fn(T.hub, "ragequit")]
const B = [fn(T.token, "transfer_private"), fn(T.token, "transfer_private_labels"), fn(T.token, "transfer_private_pair")]
const E = [fn(T.hub, "exit_private"), fn(T.hub, "exit_private_pair")]

const STAGES: readonly Stage[] = ["2a", "2b", "2e"]
const BUILDS = [
	{},
	{ claimS1: true },
	{ checkedHub: CHECKED_HUB },
	{ checkedHub: CHECKED_HUB, claimS1: true },
	{ noExitCosigner: true as const },
	{ checkedHub: CHECKED_HUB, claimS1: true, noExitCosigner: true as const },
]

describe("the stage manifests", () => {
	test.each([
		["2a", manifest(A)],
		["2b", manifest([...A, ...B])],
		["2e", manifest([...A, ...B, ...E])],
	] as const)("stage %s equals its literal and names no wildcard", (stage, literal) => {
		const m = stageManifest(stage, T)
		expect(m).toEqual(literal)
		expect(JSON.stringify(m)).not.toContain("*")
	})

	// Fails if any stage of any build asks the wallet for a function or a capability beyond the private side's reads,
	// sends and exits, or if its page names an offer beyond Send, the private withdrawals and the ragequit.
	test("no stage of any build asks for or offers anything beyond the private side", () => {
		const kept = new Set([...views, ...A, ...B, ...E, sponsor, fn(T.token, "emit_validity")].map((s) => s.function))
		for (const stage of STAGES)
			for (const build of BUILDS) {
				const { capabilities } = stageManifest(stage, { ...T, ...build })
				const scoped = capabilities.flatMap((c) =>
					c.type === "simulation"
						? [...(c.transactions?.scope ?? []), ...c.utilities.scope]
						: c.type === "transaction"
							? c.scope
							: [],
				)
				expect(
					scoped.filter((s) => !kept.has(s.function)),
					stage,
				).toEqual([])
				expect(
					capabilities.map((c) => c.type).filter((t) => t !== "transaction"),
					stage,
				).toEqual(["accounts", "contracts", "simulation"])
				expect(Object.keys(pageOffers(build))).toEqual(["privateExits", "ragequit", "send"])
			}
	})
})

describe("what the page simulates", () => {
	// Fails if the page asks to simulate any send, which would let a wallet hand it what a spend's calls ask of the
	// account's keys, or drops the sponsor's call the claim's preflight simulates.
	test("asks to simulate no send, only the sponsor's call the claim's preflight runs alone", () => {
		const m = stageManifest("2e", { ...T, claimS1: true })
		const sim = m.capabilities.find((c) => c.type === "simulation")
		expect(sim?.type === "simulation" && sim.transactions?.scope).toEqual([sponsor])
		expect(requiredScopes("claim", T)).toContain(`simulation.transactions|${T.sponsoredFpc}|sponsor_unconditionally`)
		for (const action of ["ragequit", "transferPrivate", "exitPrivate"] as const)
			expect(
				requiredScopes(action, T).filter((k) => k.startsWith("simulation.")),
				action,
			).toEqual([])
	})

	// Fails if a build that asks for sends but not the claim still asks to simulate the sponsor's call, which only the
	// claim's preflight runs.
	test("asks to simulate nothing where it asks for no claim, and still sends the sponsor's call", () => {
		const refusesClaim: CheckedHubPolicy = { marker: "test", refused: { transferPair: "UNSIGNED_OUTPUTS", claim: "READ_ONLY" } }
		const noClaim = { ...T, claimS1: true, checkedHub: refusesClaim }
		const m = stageManifest("2e", noClaim)
		const sim = m.capabilities.find((c) => c.type === "simulation")
		expect(sim?.type === "simulation" ? sim.transactions : "no simulation").toBeUndefined()
		const sent = m.capabilities.find((c) => c.type === "transaction")
		expect(sent?.type === "transaction" ? sent.scope : []).toContainEqual(sponsor)
		expect(requiredScopes("ragequit", noClaim).filter((k) => k.startsWith("simulation."))).toEqual([])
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

describe("a deployment whose hub is checked", () => {
	// Fails if a checked hub's build asks for a send it refuses or leaves out the ragequit or a sealed spend it lets
	// through.
	test("asks for the ragequit, the sends and exits it seals, and no send it refuses", () => {
		const emit = fn(T.token, "emit_validity")
		const checked = stageManifest("2e", { ...T, claimS1: true, checkedHub: CHECKED_HUB })
		const kept = [A[0], emit, fn(T.hub, "ragequit")]
		expect(checked).toEqual(manifest([...kept, B[0], B[1], ...E]))
	})
})

describe("a build that bundles no exit co-signer", () => {
	// Fails if such a build asks for any send, the sponsor that rides in each included, a transaction capability or a
	// simulation of transactions, whose empty scope a wallet could read as it likes; or if it drops a read.
	test.each([
		["with an unchecked hub", {}],
		["with a checked hub", { claimS1: true, checkedHub: CHECKED_HUB }],
	])("asks for its reads alone, %s: no send, no sponsor and no transaction capability", (_, build) => {
		const [accounts, contracts] = manifest([]).capabilities
		expect(stageManifest("2e", { ...T, ...build, noExitCosigner: true })).toEqual({
			...manifest([]),
			capabilities: [accounts, contracts, { type: "simulation", utilities: { scope: views } }],
		})
	})
})

describe("what a build offers", () => {
	// Fails if a checked hub takes the ragequit or Collect away, or the private withdrawal where the wallet seals it; if a
	// checked hub lets a private withdrawal out where nothing seals it; or if a build without an exit co-signer offers any
	// of them.
	test.each([
		{ build: "an exit co-signer", t: {}, offers: [true, true, true] },
		{ build: "no exit co-signer", t: { noExitCosigner: true as const }, offers: [false, false, false] },
		{ build: "a checked hub", t: { checkedHub: CHECKED_HUB }, offers: [false, true, true] },
		{ build: "a checked hub and sealed claims", t: { checkedHub: CHECKED_HUB, claimS1: true }, offers: [true, true, true] },
		{
			build: "a checked hub and no exit co-signer",
			t: { checkedHub: CHECKED_HUB, noExitCosigner: true as const },
			offers: [false, false, false],
		},
	])("a build with $build offers the private withdrawals, the ragequit and Collect: $offers", ({ t, offers }) => {
		expect([offersPrivateExits(t), offersRagequit(t), offersCollect(t)]).toEqual(offers)
	})
})
