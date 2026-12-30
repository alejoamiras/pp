import { describe, expect, test } from "vitest"
import { WALLET_REFUSALS } from "@pp/bridge-core/wallet-schema"
import {
	anyPageMessageOf,
	codeOf,
	isUserRejection,
	isWalletRefusal,
	messageOf,
	pageMessageOf,
	ProviderError,
	providerCode,
	REFUSAL_SHAPES,
	UI_CODES,
	type UiCode,
	WALLET_REFUSAL_MESSAGES,
} from "./errors"

/** The released wallet's Reject, as wallet-sdk 6.0.0's extension transport throws it; the trace id varies. */
const envelope = (walletErrorCode: string, code = 4001, over: Record<string, unknown> = {}) =>
	new Error(JSON.stringify({ code, message: "User rejected", data: { walletErrorCode, walletTraceId: "71faf217" }, ...over }))

const named = (name: string) => Object.assign(new Error("no"), { name })

describe("the refusals trusted past the handoff", () => {
	test.each([
		["EIP-1193 provider (4001)", new ProviderError(4001, "User rejected the request.")],
		["viem", named("UserRejectedRequestError")],
		["wallet-sdk 6.0.0 extension (released wallet)", envelope("USER_REJECTED")],
		[
			"wallet-sdk 6.0.0 extension (released wallet)",
			envelope("USER_REJECTED", 4001, {
				stage: "approval",
				data: { walletErrorCode: "USER_REJECTED", walletTraceId: "71faf217", origin: "x" },
			}),
		],
	])("%s: its refusal is a no", (wallet, err) => {
		expect(REFUSAL_SHAPES.find((s) => s.wallet === wallet)?.matches(err as never)).toBe(true)
		expect(isWalletRefusal(err)).toBe(true)
	})

	test.each([
		["refusal wording inside another failure", new Error("could not determine whether the user canceled")],
		["the wording alone", new Error("User rejected the request")],
		["the envelope of a cancelled job", envelope("JOB_CANCELLED")],
		["the envelope's wallet code under another code", envelope("USER_REJECTED", -32603)],
		["the envelope under other wording", envelope("USER_REJECTED", 4001, { message: "Request failed" })],
		["the envelope with no trace id", envelope("USER_REJECTED", 4001, { data: { walletErrorCode: "USER_REJECTED" } })],
		["the envelope with no data", envelope("USER_REJECTED", 4001, { data: null })],
		["the envelope with no data field at all", envelope("USER_REJECTED", 4001, { data: undefined })],
		["the envelope inside a longer message", new Error(`relay failed: ${envelope("USER_REJECTED").message}`)],
		["the envelope behind a leading space", new Error(` ${envelope("USER_REJECTED").message}`)],
		["a message that is no string", { message: 4001 }],
		["null thrown", null],
		["undefined thrown", undefined],
		["the kit wallet's injected failure, JSON-quoted", new Error(JSON.stringify("test wallet: injected failure of sendTx"))],
		["a 4001 only in the cause", new Error("send failed", { cause: new ProviderError(4001, "no") })],
		["nothing thrown as an object", "User rejected"],
	])("%s may hide a broadcast", (_, err) => {
		expect(isWalletRefusal(err)).toBe(false)
	})
})

describe("reading a failure before the handoff", () => {
	test("a provider code is read through six levels of cause at most, and a page code only from the closed set on an object", () => {
		const nested = (depth: number): unknown =>
			depth === 1 ? new ProviderError(4001, "no") : new Error("wrapped", { cause: nested(depth - 1) })
		expect([providerCode(nested(6)), providerCode(nested(7))]).toEqual([4001, null])
		expect([codeOf(null), codeOf(undefined), codeOf({ code: "ENOENT" }), codeOf({ code: "NOT_CLAIMABLE" })]).toEqual([
			null,
			null,
			null,
			"NOT_CLAIMABLE",
		])
	})

	test("a user's no is read from the wallet's wording too; only EIP-1193's five codes are provider codes", () => {
		const said = (message: string) => isUserRejection(new Error(message))
		expect([said("MetaMask: User denied transaction signature."), said("execution reverted")]).toEqual([true, false])
		expect([4001, 4100, 4200, 4900, 4901, 4002].map((code) => providerCode({ code }))).toEqual([4001, 4100, 4200, 4900, 4901, null])
	})
})

describe("the wallet's seal refusals", () => {
	test("each have a sentence of the page's own, and the table names exactly the closed list", () => {
		expect(Object.keys(WALLET_REFUSAL_MESSAGES)).toEqual([...WALLET_REFUSALS])
		for (const [code, message] of Object.entries(WALLET_REFUSAL_MESSAGES)) {
			expect(message, code).not.toMatch(/[A-Z0-9]+_[A-Z0-9_]+/)
			expect(message, code).toMatch(/\.$/)
		}
	})
})

describe("the page's sentences", () => {
	// Fails if any sentence true on any page names Withdraw from a label for a code that a send other than a withdrawal
	// raises: a page that offers no exits would promise one it never opens.
	test("a sentence true on any page names Withdraw from a label only for the codes a withdrawal itself raises", () => {
		const WITHDRAWAL_ONLY = new Set(["WITHDRAW_REVERTED", "PUBLIC_WITHDRAW_REVERTED", "WAIT_LABEL_WITHDRAW", "WAIT_PUBLIC_WITHDRAW"])
		for (const code of UI_CODES.filter((c) => !WITHDRAWAL_ONLY.has(c)))
			expect(anyPageMessageOf(code), code).not.toMatch(/Withdraw from a label/)
	})

	// Fails typecheck if a sentence that depends on the page can be worded without one: by its code, or by a code typed
	// only as any code.
	test("messageOf takes no code whose sentence depends on the page", () => {
		// @ts-expect-error a code whose sentence depends on the page
		const literal = () => messageOf("WAIT_FINALITY")
		// @ts-expect-error a code typed only as any code
		const typed = (held: UiCode) => messageOf(held)
		expect([typeof literal, typeof typed]).toEqual(["function", "function"])
		expect(anyPageMessageOf("WAIT_FINALITY")).toBe(
			pageMessageOf("WAIT_FINALITY", {
				exits: false,
				privateExits: false,
				ragequit: false,
				send: false,
				unshield: false,
				requests: false,
			}),
		)
	})

	// Fails if a page that offers a label's private exit loses the withdrawal from these sentences, or one that offers
	// none gains it, or if a page that offers it without Unshield, as where the wallet seals it, says Unshield waits.
	test.each([
		{ privateExits: true, unshield: true, reverted: /^Unshield and Withdraw from a label wait .* They open by themselves/ },
		{ privateExits: false, unshield: true, reverted: /^Unshield waits .* It opens by itself/ },
		{ privateExits: true, unshield: false, reverted: /^Withdraw from a label waits .* It opens by itself/ },
	])(
		"a page that offers the private exit: $privateExits, Unshield: $unshield; its waits name Withdraw from a label as offered",
		({ privateExits, unshield, reverted }) => {
			const page = { exits: privateExits && unshield, privateExits, ragequit: true, send: true, unshield, requests: true }
			for (const code of ["UNSHIELD_REVERTED", "WAIT_FINALITY", "WAIT_REVERTED"] as const)
				expect(pageMessageOf(code, page).includes("Withdraw from a label"), code).toBe(privateExits)
			expect(pageMessageOf("WAIT_REVERTED", page)).toMatch(reverted)
			expect(pageMessageOf("NOT_GRANTED", page)).toBe(messageOf("NOT_GRANTED"))
		},
	)

	// Fails if a held account's sentences leave out leaving to Ethereum where the page offers a way back (an exit or the
	// ragequit), both of which the hold closes, or name it where the page offers none.
	test.each([
		{ exits: true, privateExits: true, ragequit: false, names: true },
		{ exits: false, privateExits: true, ragequit: false, names: true },
		{ exits: false, privateExits: false, ragequit: true, names: true },
		{ exits: false, privateExits: false, ragequit: false, names: false },
	])(
		"exits: $exits, private: $privateExits, ragequit: $ragequit; a held account's sentences name leaving to Ethereum: $names",
		({ names, ...offers }) => {
			const page = { ...offers, send: true, unshield: true, requests: true }
			for (const code of ["TX_DROPPED", "TX_UNCONFIRMED", "TX_UNSETTLED_NO_HASH"] as const)
				expect(pageMessageOf(code, page).includes("leaving to Ethereum"), code).toBe(names)
			expect(pageMessageOf("TX_UNSETTLED_NO_HASH", page)).toMatch(
				names ? / Sending, claiming and leaving to Ethereum stay closed / : / Sending and claiming stay closed /,
			)
		},
	)

	// Fails if a private withdrawal's revert names Unshield or the public withdrawal as waiting on a page that offers
	// neither, or if a missing seal leaves out a spend the page seals or names one it refuses.
	test.each([
		{
			offers: { exits: true, privateExits: true, ragequit: true, send: true, unshield: true },
			waits: "Unshield, Withdraw from a label and Withdraw to Ethereum from your public balance wait until then;",
			sealed: "On this page, leaving to Ethereum by ragequit, sending privately and withdrawing from a label need a wallet",
		},
		{
			offers: { exits: false, privateExits: true, ragequit: true, send: true, unshield: false },
			waits: "open. Withdraw from a label waits until then;",
			sealed: "On this page, leaving to Ethereum by ragequit, sending privately and withdrawing from a label need a wallet",
		},
		{
			offers: { exits: false, privateExits: true, ragequit: false, send: false, unshield: false },
			waits: "open. Withdraw from a label waits until then;",
			sealed: "On this page, withdrawing from a label needs a wallet",
		},
	])("$offers: a reverted withdrawal and a missing seal name what the page offers", ({ offers, waits, sealed }) => {
		const page = { ...offers, requests: false }
		expect(pageMessageOf("WITHDRAW_REVERTED", page)).toContain(waits)
		expect(pageMessageOf("SPEND_SEAL_MISSING", page)).toContain(sealed)
	})

	// Fails if a sentence names an action the page refuses as one that waits or still works: Send, Unshield and Request
	// a payment on a checked hub's page, Unshield where the wallet seals Send, Withdraw from a label on a page without exits.
	test.each([
		{
			page: { exits: true, privateExits: true, ragequit: true, send: true, unshield: true, requests: true },
			waits: "Send, Shield, Unshield, Withdraw from a label, Request a payment and Claim",
		},
		{
			page: { exits: false, privateExits: false, ragequit: false, send: true, unshield: true, requests: true },
			waits: "Send, Shield, Unshield, Request a payment and Claim",
		},
		{
			page: { exits: false, privateExits: false, ragequit: true, send: false, unshield: false, requests: false },
			waits: "Shield and Claim",
		},
		{
			page: { exits: false, privateExits: true, ragequit: true, send: true, unshield: false, requests: false },
			waits: "Send, Shield, Withdraw from a label and Claim",
		},
	])("on a page offering $page, the wait after a reverted shield names $waits", ({ page, waits }) => {
		expect(pageMessageOf("WAIT_FINALITY", page).startsWith(`${waits} wait until the reverted transaction's block is finalized;`)).toBe(
			true,
		)
		expect(pageMessageOf("EVENTS_UNREADABLE", page).includes("open")).toBe(page.requests)
		expect(anyPageMessageOf("EVENTS_UNREADABLE")).not.toMatch(/open/)
		expect(anyPageMessageOf("WAIT_FINALITY")).toMatch(/^Shield and Claim wait/)
	})

	test("no two codes share one; the codes raised where the step sent nothing say so of the step, and a mined one never says it", () => {
		expect(new Set(UI_CODES.map(anyPageMessageOf)).size).toBe(UI_CODES.length)
		for (const code of ["RPC_FAILED", "RPC_INCONSISTENT", "DEPLOYMENT_MISMATCH"] as const) {
			expect(messageOf(code), code).toMatch(/this step sent nothing/)
			expect(messageOf(code), code).not.toMatch(/nothing was sent/)
		}
		// A pin refusal ends at what was sent: the page's verdict line carries what to do, Check again, and no sentence
		// sends the user to a retry or a reload that would only hit the same refusal.
		for (const code of ["SIGNER_UNTRUSTED", "SIGNER_UNPINNED"] as const) {
			expect(messageOf(code), code).toMatch(/nothing was sent\.$/)
			expect(messageOf(code), code).not.toMatch(/reload|try again/i)
		}
		expect(messageOf("MINED_UNREAD")).toMatch(/went through/)
		expect(messageOf("MINED_UNREAD")).not.toMatch(/sent nothing|nothing was sent|try again/i)
	})

	// Fails if a stop raised after a transaction went out reads as one where nothing did, or names a resend as the next step.
	test("a stop after this run's transaction went out says it went out, and that the next step only reads", () => {
		// A replacement may be a cancel: what mined is "the transaction below", never named a registration call.
		expect(messageOf("REGISTRATION_UNREAD")).toMatch(
			/^This registration sent a call that reverted on Ethereum, or that your wallet replaced/,
		)
		expect(messageOf("REGISTRATION_STALLED")).toMatch(
			/^This registration sent two calls, and the keystore still asks for another, so the page stopped before sending a third\./,
		)
		for (const code of ["REGISTRATION_UNREAD", "REGISTRATION_STALLED"] as const)
			expect(messageOf(code), code).toMatch(/Check again reads Ethereum again, from .* block on, and sends nothing\.$/)
		expect(messageOf("CLAIMABLE_UNREAD")).toMatch(/^Your bridge was sent on Ethereum/)
		expect(messageOf("CLAIMABLE_UNREAD")).toMatch(/Check again reads it again and sends nothing\.$/)
		for (const code of ["REGISTRATION_UNREAD", "REGISTRATION_STALLED", "CLAIMABLE_UNREAD"] as const) {
			expect(messageOf(code), code).not.toMatch(/this step sent nothing|nothing was sent|try again|prove again/i)
		}
	})

	// Fails if a sentence sends the user to a version of this page that offers withdrawals, which no build here is for a
	// deployment that refuses them, or says an exit stays ready where nothing on the page can collect it.
	test("no sentence promises another version of this page, and the exit refusals say only what stays true", () => {
		for (const code of UI_CODES) expect(anyPageMessageOf(code), code).not.toMatch(/version of this page/)
		expect(anyPageMessageOf("EXITS_UNAVAILABLE")).toMatch(
			/Your funds stay in your Aztec wallet, and this page can't move them back to Ethereum\.$/,
		)
		expect(anyPageMessageOf("EXITS_UNAVAILABLE")).not.toMatch(/\byet\b/)
		expect(messageOf("COSIGNER_MISSING")).not.toMatch(/stays ready|nothing is lost/)
		expect(messageOf("COSIGNER_MISSING")).toMatch(/nothing was sent/)
	})

	// Fails if a page that offers the ragequit or a label's private exit says it refuses one, or that nothing there moves
	// funds back to Ethereum.
	test("the withdrawal refusal names as refused only what the page does not offer", () => {
		const page = { exits: false, privateExits: false, send: false, unshield: false, requests: false }
		expect(pageMessageOf("EXITS_UNAVAILABLE", { ...page, ragequit: false })).toMatch(/ragequit included/)
		const offered = pageMessageOf("EXITS_UNAVAILABLE", { ...page, ragequit: true })
		expect(offered).not.toMatch(/ragequit included|can't move them back/)
		expect(offered).toMatch(/go back to Ethereum by ragequit/)
		const sealed = pageMessageOf("EXITS_UNAVAILABLE", { ...page, privateExits: true, ragequit: true })
		expect(sealed).toMatch(/^Withdrawing a public balance to Ethereum isn't available/)
		expect(sealed).toMatch(/go back to Ethereum from their label's Withdraw or by ragequit; a public balance has no way back/)
	})

	// Fails if a refusal met before any claim exists, at the check before the Ethereum spend, speaks of a claim.
	test("the signer's refusal speaks of no claim, since the check before the spend meets it too", () => {
		expect(messageOf("SIGNER_REFUSED")).toMatch(/nothing was sent/)
		expect(messageOf("SIGNER_REFUSED")).not.toMatch(/claim/)
	})

	// Fails if the signer's limit reads as lasting until its next key, names one deposit for a request that may cover
	// several, or says the enclave reached it: the host can answer the code before any enclave answer is opened.
	test("a request at the signer's limit is told nothing was sent by this attempt and to try again in an hour", () => {
		const words = messageOf("SIGNER_CAP_REACHED")
		expect(words).toMatch(/reported a limit for this request.*nothing was sent by this attempt\. Try again in an hour\.$/s)
		expect(words).not.toMatch(/deposit|still yours|key|reached its limit/i)
	})

	// Fails if the signer's silence reads only as a signer that is down: a front that admits another origin than this
	// page's fails every check the same way in a browser, and no retry at this address mends it.
	test("a signer that did not answer names both causes a browser cannot tell apart, and what mends each", () => {
		const words = messageOf("SIGNER_UNREACHABLE")
		expect(words).toMatch(/nothing was sent/)
		expect(words).toMatch(/not running/)
		expect(words).toMatch(/another address/)
		expect(words).toMatch(/Try again/)
	})
})
