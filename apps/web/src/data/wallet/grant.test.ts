import { describe, expect, test } from "vitest"
import { type AztecAction, stageManifest } from "../capabilities"
import { canDispatch } from "../actions"
import type { AztecAddress } from "../stack-types"
import { toSdkManifest } from "./connector"
import { ACCOUNT_ALIAS_MAX, grantedAccounts, grantedAliases, MAX_GRANTED_ACCOUNTS, parseGrant, scopeKey } from "./grant"
import { accountName } from "./types"

const address = (n: number) => `0x${n.toString(16).padStart(64, "0")}`

describe("the grant's permission flags", () => {
	const T = { hub: address(0xa1) as AztecAddress, token: address(0xb2) as AztecAddress, sponsoredFpc: address(0xc3) as AztecAddress }
	const request = stageManifest("2b", T)
	type Cap = Record<string, unknown>
	/** The SDK's answer to `request` as asked, with `edit` applied to each capability. */
	const answer = (edit: (c: Cap) => Cap) => ({
		version: "1.0",
		granted: (JSON.parse(JSON.stringify(request.capabilities)) as Cap[])
			.map((c) => (c.type === "accounts" ? { ...c, accounts: [{ alias: "main", item: address(0x1c4f) }] } : c))
			.map(edit),
	})
	const ALL: AztecAction[] = [
		"balances",
		"notes",
		"claim",
		"ragequit",
		"publicBalance",
		"transferPrivate",
		"transferLabels",
		"transferPair",
		"unshield",
		"unshieldPair",
	]
	const usable = (g: ReturnType<typeof parseGrant>) => ALL.filter((a) => canDispatch(g, a, "2b", T))

	test("an SDK-shaped grant with canGet false, canRegister false or a wildcard additionalScopes grants nothing usable", () => {
		expect(
			usable(
				parseGrant(
					request,
					answer((c) => c),
				),
			),
		).toEqual(ALL)
		const noGet = parseGrant(
			request,
			answer((c) => (c.type === "accounts" ? { ...c, canGet: false } : c)),
		)
		expect(noGet.accounts).toEqual([])
		const noRegister = parseGrant(
			request,
			answer((c) => (c.type === "contracts" ? { ...c, canRegister: false } : c)),
		)
		expect(noRegister.contracts).toEqual([])
		expect(usable(noRegister)).toEqual([])
		const wildScopes = parseGrant(
			request,
			answer((c) =>
				c.type === "transaction"
					? { ...c, scope: (c.scope as Cap[]).map((s, i) => (i === 0 ? { ...s, additionalScopes: "*" } : s)) }
					: c,
			),
		)
		expect(wildScopes).toMatchObject({ contracts: [], scopes: new Set() })
		const malformed = answer((c) =>
			c.type === "contracts" ? { ...c, contracts: null } : c.type === "transaction" ? { type: c.type } : c,
		)
		expect([usable(parseGrant(request, malformed)), parseGrant(request, { granted: null }).contracts]).toEqual([[], []])
	})
})

describe("the grant of the token's private events", () => {
	const T = { hub: address(0xa1) as AztecAddress, token: address(0xb2) as AztecAddress, sponsoredFpc: address(0xc3) as AztecAddress }
	const request = stageManifest("2c", T)
	type Cap = Record<string, unknown>
	/** The SDK-shaped answer, addresses as the SDK's class, with `edit` applied to the list of capabilities. */
	const answer = (edit: (caps: Cap[]) => Cap[] = (c) => c) => ({
		granted: edit(
			(toSdkManifest(request).capabilities as unknown as Cap[]).map((c) =>
				c.type === "accounts" ? { ...c, accounts: [{ item: address(0x1c4f) }] } : c,
			),
		),
	})
	const data = (contracts: unknown) => (caps: Cap[]) => caps.map((c) => (c.type === "data" ? { ...c, privateEvents: { contracts } } : c))
	const can = (g: ReturnType<typeof parseGrant>) =>
		(["requestCodes", "openRequest", "payRequest", "shield"] as const).filter((a) => canDispatch(g, a, "2c", T))

	test("is read from an SDK-shaped answer, and a refused one closes only the reads of request codes", () => {
		const full = parseGrant(request, answer())
		expect([full.privateEvents, can(full)]).toEqual([[T.token], ["requestCodes", "openRequest", "payRequest", "shield"]])
		const refused = [answer((caps) => caps.filter((c) => c.type !== "data")), answer(data([address(0xa1)])), answer(data(null))]
		for (const a of refused) expect(can(parseGrant(request, a))).toEqual(["openRequest", "payRequest", "shield"])
	})

	test("a wildcard on the events grants nothing at all, as any other wildcard", () => {
		expect(parseGrant(request, answer(data("*")))).toMatchObject({ contracts: [], scopes: new Set(), privateEvents: [] })
	})
})

describe("the request of a build that sends nothing", () => {
	// Fails if the SDK's request of a build without an exit co-signer carries a transaction capability, or reads its
	// capabilities by place, which puts the token's events under another type once the transaction is left out.
	test("carries no transaction capability, and a wallet's grant of it still reads the token's events", () => {
		const T = { hub: address(0xa1) as AztecAddress, token: address(0xb2) as AztecAddress, sponsoredFpc: address(0xc3) as AztecAddress }
		const request = stageManifest("2e", { ...T, noExitCosigner: true })
		const caps = toSdkManifest(request).capabilities as unknown as Record<string, unknown>[]
		expect(caps.map((c) => c.type)).toEqual(["accounts", "contracts", "simulation", "data"])
		const granted = caps.map((c) => (c.type === "accounts" ? { ...c, accounts: [{ item: address(0x1c4f) }] } : c))
		expect(parseGrant(request, { granted }).privateEvents).toEqual([T.token])
	})
})

describe("the granted accounts", () => {
	test("read the wallet's answer as untrusted input", () => {
		const hostile = {
			toString() {
				throw new Error("hostile toString")
			},
		}
		const answer = {
			granted: [
				{ type: "contracts", contracts: [address(9)] },
				{
					type: "accounts",
					canGet: true,
					accounts: [
						{ item: address(1) },
						null,
						{ item: hostile },
						{ item: "not an address" },
						{ item: `0x${"f".repeat(64)}` },
						{ item: address(1) },
						{ item: { toString: () => address(2) } },
					],
				},
			],
		}
		expect(grantedAccounts(answer)).toEqual([address(1), address(2)])
		expect(grantedAccounts({ granted: "everything" })).toEqual([])
		expect([{ granted: [] }, { granted: [{ type: "accounts", canGet: true, accounts: null }] }].map(grantedAccounts)).toEqual([[], []])
		const many = {
			granted: [{ type: "accounts", canGet: true, accounts: Array.from({ length: 40 }, (_, i) => ({ item: address(i + 1) })) }],
		}
		expect(grantedAccounts(many)).toHaveLength(MAX_GRANTED_ACCOUNTS)
	})

	test("aliases are read for granted accounts only, from each one's first entry, cleaned and capped as text", () => {
		const [a, b, c, d, e] = [1, 2, 3, 4, 5].map((n) => address(n) as AztecAddress)
		const answer = {
			granted: [
				{
					type: "accounts",
					canGet: true,
					accounts: [
						{ alias: "Main‮​", item: a },
						{ alias: "x".repeat(40), item: b },
						{ alias: "Again", item: a },
						{ alias: "Not granted", item: c },
						{ alias: 7, item: d },
						{ alias: "Later", item: d },
						{ alias: " ​ ", item: e },
					],
				},
			],
		}
		const aliases = grantedAliases(answer, [a, b, d, e])
		expect([...aliases]).toEqual([
			[a, "Main"],
			[b, `${"x".repeat(ACCOUNT_ALIAS_MAX)}…`],
		])
		expect([a, d, e].map((x) => accountName({ accounts: [a, b, d, e], aliases }, x))).toEqual(["Main", "Account 3", "Account 4"])
		expect(grantedAliases({ granted: "everything" }, [a]).size).toBe(0)
	})

	test("an answer's scopes are read up to 1024 distinct entries, so a requested one past them is refused", () => {
		const fee = address(0xc3) as AztecAddress
		const scope = (fn: string) => ({ contract: fee, function: fn })
		const request = { capabilities: [{ type: "transaction", scope: [scope("first"), scope("second")] }] }
		const decoys = Array.from({ length: 1023 }, (_, i) => ({ contract: address(0x1000 + i), function: "other" }))
		const granted = parseGrant(request, { granted: [{ type: "transaction", scope: [...decoys, scope("first"), scope("second")] }] })
		expect([...granted.scopes]).toEqual([scopeKey("transaction", fee, "first")])
	})
})
