/**
 * The policy's recordings (`@pp/tee-policy/fixtures`), made on the experimental generation's stack by
 * `bun run record-fixtures`, and skipped unless it sets PP_RECORD_FIXTURES. Each case runs the stack suite's own
 * builders from a fixture account and writes `<name>.json` only once `fixtures:check` finds no problem in it: no
 * spend key of another account, and the policy's verdict on replay.
 */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { canonicalText, FIXTURES_DIR, fileProblems, fixtureSecretKey, type RecordedMethod, RECORDINGS } from "@pp/tee-policy/fixtures"
import type { SettleRequestV2, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest"
import { localStack } from "../../../scripts/record-fixtures"
import { settleRequestFor } from "../../../src/client/settle-request"
import { type Holder, keyedAccount } from "./support/actors"
import { exitKit, freshPayee } from "./support/exit-kit"
import { claimedWithS1, type PolicySigner, ragequitWithS1, suiteSigner, ticketsOf } from "./support/policy-kit"
import { landed, provenWithS1, screenedPairExit, screenedTransfer } from "./support/screened-kit"

/** `signer`, keeping each validity request it is asked to sign, in order. */
function taped(signer: PolicySigner) {
	const asked: ValidityRequestV1[] = []
	const signValidity = (req: ValidityRequestV1) => {
		asked.push(req)
		return signer.signValidity(req)
	}
	return { signer: { ...signer, signValidity }, last: () => asked.at(-1) ?? expect.fail("the signer was asked for no S1") }
}

/** Writes `request` as recording `name`, after `fixtures:check` finds no problem in its file's text. */
async function record(name: string, method: RecordedMethod, request: ValidityRequestV1 | SettleRequestV2) {
	const spec = RECORDINGS.find((s) => s.name === name)
	expect(spec?.method).toBe(method)
	const text = await canonicalText({ ...spec, request })
	expect(await fileProblems(name, text, RECORDINGS)).toEqual([])
	writeFileSync(join(FIXTURES_DIR, `${name}.json`), text)
}

describe.skipIf(process.env.PP_RECORD_FIXTURES !== "1")("the policy's recordings, from fixture accounts", () => {
	// Before the kit opens a device on the stack.
	localStack(inject("manifestPath"))
	const k = exitKit("record")
	let tape: ReturnType<typeof taped>
	let close = async () => {}

	beforeAll(async () => {
		if (!k.m.bridge.signer) throw new Error("recordings are made on the experimental generation, whose stack runs the signer")
		const signer = await suiteSigner(k.m)
		close = signer.close
		tape = taped(signer)
	})

	afterAll(() => close())

	/** Fixture account `i`, deployed on the kit's device. */
	async function fixtureHolder(i: number): Promise<Holder> {
		const holder = await keyedAccount(k.dev(), fixtureSecretKey(i))
		await holder.deploy()
		return holder
	}

	/** The request for `ticket`'s settle, once the signer co-signs it. */
	async function cosigned(client: Parameters<typeof k.until>[0], ticket: Parameters<typeof k.until>[1]) {
		await k.until(client, ticket, "ready")
		const req = await settleRequestFor(await k.settleContext(), ticket, (await k.witness(ticket))!.at)
		expect((await tape.signer.cosignSettleOnceFinal(req)).ok).toBe(true)
		return req
	}

	it("s1-claim: two bridged notes claimed in one transaction", async () => {
		await claimedWithS1(k, tape.signer, 100n, [40n, 30n], await fixtureHolder(0))
		await record("s1-claim", "signValidity", tape.last())
	})

	it("s1-transfer-self: a screened transfer of a claimed label to its holder", async () => {
		const { holder, label, notes } = await claimedWithS1(k, tape.signer, 100n, [40n], await fixtureHolder(1))
		const { request, proven } = await provenWithS1(k, tape.signer, await screenedTransfer(k, { holder, notes, label, amount: 10n }))
		await landed(k, proven)
		await record("s1-transfer-self", "signValidity", request)
	})

	it("s1-exit-private-pair, s2-exit-private-pair: one exit_private_pair of two labels, and its settle", async () => {
		const a = await claimedWithS1(k, tape.signer, 100n, [40n], await fixtureHolder(2))
		const b = await claimedWithS1(k, tape.signer, 100n, [20n], a.holder)
		const payee = freshPayee()
		const parts = [
			{ label: a.label, amount: 25n },
			{ label: b.label, amount: 10n },
		] as const
		const t = await screenedPairExit(k, { holder: a.holder, notes: [...a.notes, ...b.notes], payee, parts })
		const { request, proven } = await provenWithS1(k, tape.signer, t)
		const [ticket] = await ticketsOf(k, (await landed(k, proven)).txHash, payee, 1)
		await record("s1-exit-private-pair", "signValidity", request)
		await record("s2-exit-private-pair", "cosignSettle", await cosigned(a.client, ticket!))
	})

	it("s1-ragequit, s2-ragequit: a ragequit of part of a note, its change kept, and its settle", async () => {
		const { client, holder, label, notes } = await claimedWithS1(k, tape.signer, 100n, [40n], await fixtureHolder(3))
		const payee = freshPayee()
		const { tickets } = await ragequitWithS1(k, tape.signer, { holder, notes, label, payee, amounts: [25n] })
		await record("s1-ragequit", "signValidity", tape.last())
		await record("s2-ragequit", "cosignSettle", await cosigned(client, tickets[0]!))
	})

	it("s1-identical-exits, s2-identical-exits-*: two identical ragequits in one transaction, and each one's settle", async () => {
		const { client, holder, label, notes } = await claimedWithS1(k, tape.signer, 100n, [10n, 10n], await fixtureHolder(4))
		const payee = freshPayee()
		const { tickets } = await ragequitWithS1(k, tape.signer, { holder, notes, label, payee, amounts: [10n, 10n] })
		await record("s1-identical-exits", "signValidity", tape.last())
		await record("s2-identical-exits-first", "cosignSettle", await cosigned(client, tickets[0]!))
		await record("s2-identical-exits-second", "cosignSettle", await cosigned(client, tickets[1]!))
	})
})
