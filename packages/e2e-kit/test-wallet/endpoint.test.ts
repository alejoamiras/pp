import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import {
	registerWalletSchema,
	type SealSpendResult,
	type SendSealedSpendResult,
	SPEND_SEAL_REQUEST,
	SPEND_SEND_SEALED,
} from "@pp/bridge-core/wallet-schema"
import { afterEach, describe, expect, it, vi } from "vitest"
import { appSession } from "./app-session"

const CONSENT_DENIED: SealSpendResult = { ok: false, refusal: "CONSENT_DENIED" }

/** A frame endpoint over a wallet that answers `answer`, with an app session open on the SDK's handler. */
async function endpoint(answer: unknown = CONSENT_DENIED) {
	const wallet = { [SPEND_SEAL_REQUEST]: vi.fn(async () => answer) }
	const session = await appSession(wallet)
	return { ...session, wallet, appCall: (...args: unknown[]) => session.appCall(SPEND_SEAL_REQUEST, ...args) }
}

describe("the frame's endpoint", () => {
	afterEach(() => registerWalletSchema(WalletSchema))

	it("answers the hook's seal and an app's seal through the one getWallet the SDK's handler holds, with the same arguments", async () => {
		registerWalletSchema(WalletSchema)
		const e = await endpoint()
		expect(e.sdk.callbacks.getWallet).toBe(e.getWallet)
		expect(await e.appCall("{}", "0x01")).toMatchObject({ messageId: "1", result: CONSENT_DENIED })
		await expect(e.sealSpendRequest("{}", "0x01")).resolves.toEqual(CONSENT_DENIED)
		expect(e.getWallet.mock.calls).toHaveLength(2)
		expect(e.getWallet.mock.calls[1]).toEqual(e.getWallet.mock.calls[0])
		expect(e.wallet[SPEND_SEAL_REQUEST].mock.calls).toEqual([
			["{}", "0x01"],
			["{}", "0x01"],
		])
	})

	it("refuses the call as the SDK's handler does when WalletSchema lacks the method", async () => {
		delete (WalletSchema as Record<string, unknown>)[SPEND_SEAL_REQUEST]
		const e = await endpoint()
		const unknown = `Unknown wallet method: ${SPEND_SEAL_REQUEST}`
		expect(await e.appCall("{}", "0x01")).toMatchObject({ error: unknown })
		await expect(e.sealSpendRequest("{}", "0x01")).rejects.toThrow(unknown)
		expect(e.wallet[SPEND_SEAL_REQUEST]).not.toHaveBeenCalled()
	})

	it("refuses an argument the method's parameter schema refuses, before the wallet sees it", async () => {
		registerWalletSchema(WalletSchema)
		const e = await endpoint()
		expect(await e.appCall({}, "0x01")).toMatchObject({ error: expect.any(String) })
		await expect(e.sealSpendRequest({} as never, "0x01")).rejects.toThrow()
		expect(e.wallet[SPEND_SEAL_REQUEST]).not.toHaveBeenCalled()
	})

	it("checks the answer as the app receives it, carried as JSON, and rejects one the result schema refuses", async () => {
		registerWalletSchema(WalletSchema)
		const carried = await endpoint({ ...CONSENT_DENIED, detail: undefined })
		expect(await carried.appCall("{}", "0x01")).toMatchObject({ result: CONSENT_DENIED })
		await expect(carried.sealSpendRequest("{}", "0x01")).resolves.toEqual(CONSENT_DENIED)
		// JSON hands toJSON the property's key; the handler serializes the answer as its envelope's `result`.
		const keyed = await endpoint({ toJSON: (key: string) => (key === "result" ? CONSENT_DENIED : { ok: "neither" }) })
		expect(await keyed.appCall("{}", "0x01")).toMatchObject({ result: CONSENT_DENIED })
		await expect(keyed.sealSpendRequest("{}", "0x01")).resolves.toEqual(CONSENT_DENIED)
		const e = await endpoint({ ok: false, refusal: "CONSENT_DENIED", detail: "free text" })
		await expect(e.sealSpendRequest("{}", "0x01")).rejects.toThrow()
	})

	it("answers the hook's and an app's sendSealedSpend through the same getWallet, and rejects a result that carries anything beside its code", async () => {
		registerWalletSchema(WalletSchema)
		const unknown: SendSealedSpendResult = { ok: false, refusal: "SPEND_UNKNOWN" }
		const wallet = { [SPEND_SEND_SEALED]: vi.fn(async (): Promise<unknown> => unknown) }
		const e = await appSession(wallet)
		expect(await e.appCall(SPEND_SEND_SEALED, "0x01", "AA==")).toMatchObject({ result: unknown })
		await expect(e.sendSealedSpend("0x01", "AA==")).resolves.toEqual(unknown)
		expect(wallet[SPEND_SEND_SEALED].mock.calls).toEqual([
			["0x01", "AA=="],
			["0x01", "AA=="],
		])
		wallet[SPEND_SEND_SEALED].mockResolvedValue({ ...unknown, detail: "the node said why" })
		await expect(e.sendSealedSpend("0x01", "AA==")).rejects.toThrow()
	})
})
