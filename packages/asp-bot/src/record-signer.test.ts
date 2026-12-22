import { aspLeaf, buildLeanImt, combineRoots } from "@pp/bridge-spec"
import { type AspRecordBindingV1, aspRecordDigestV1, MAX_OBSERVATION_LAG } from "@pp/bridge-spec/aztec/asp-record"
import { type Hex, recoverAddress } from "viem"
import { privateKeyToAddress } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { checkSignerConfig, type Observation, RecordSigner, type SignedRecord, type SignerConfig } from "./record-signer"
import { scheduleSec, signingSchedule } from "./schedule"

// A throwaway key from a public seed, for this test only.
const KEY: Hex = "0x5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed0001"
const BINDING: AspRecordBindingV1 = { chainId: 31337n, rollupVersion: 1n, registry: `0x${"0a".repeat(31)}01` }
const CONFIG: SignerConfig = {
	privateKey: KEY,
	binding: BINDING,
	cadenceSec: 300n,
	windowSec: 600n,
	inclusionMarginSec: 144n,
	checkpointLagSec: 60n,
}
const T0 = 1_800_000_000n

const leaves = (labels: bigint[]) => labels.map(aspLeaf)
const rootOf = (pool: bigint[], birth: bigint[]) =>
	combineRoots(buildLeanImt(leaves(pool)).root, birth.length ? buildLeanImt([...leaves(birth)].sort()).root : 0n)

function observed(pool: bigint[], birth: bigint[], at: bigint, l1Block = at): Observation {
	return {
		aztecTime: at,
		sequence: 4n,
		e: { number: l1Block, hash: `0x${"11".repeat(32)}`, timestamp: at - 24n },
		pool: leaves(pool),
		poolRoot: buildLeanImt(leaves(pool)).root,
		birth: [...leaves(birth)].sort((a, b) => (a < b ? -1 : 1)),
	}
}

function signer() {
	const out: SignedRecord[] = []
	return { s: new RecordSigner(CONFIG, (r) => out.push(r)), out, last: () => out.at(-1)?.signed }
}

describe("RecordSigner", () => {
	it("signs a fresh observation at its tip time, bound to the deployment, recoverable to its key", async () => {
		const t = signer()
		const o = observed([1n, 2n], [7n], T0)
		expect(await t.s.observe(o, 0n)).toHaveProperty("signed")
		// The lists it keeps are its own: the caller's arrays may change after the call.
		;(o.pool as bigint[]).push(9n)
		;(o.birth as bigint[]).push(9n)
		expect(t.out[0]!.lists).toEqual({ pool: leaves([1n, 2n]), birth: leaves([7n]) })
		const s = t.last()!
		expect(s.record).toMatchObject({ sequence: 4n, root: rootOf([1n, 2n], [7n]), priorRoot: 0n, rootTime: T0 - 24n })
		expect(s.signedAt).toBe(T0)
		const digest = aspRecordDigestV1(BINDING, s.record, s.signedAt)
		expect(await recoverAddress({ hash: digest, signature: s.signature })).toBe(privateKeyToAddress(KEY))
		expect(t.s.address).toBe(privateKeyToAddress(KEY))
	})

	it("re-signs unchanged lists once a cadence of tip time has passed, and a change at once", async () => {
		const t = signer()
		await t.s.observe(observed([1n], [], T0), 0n)
		expect(await t.s.observe(observed([1n], [], T0 + 299n), 0n)).toEqual({ skipped: "not_due" })
		expect(await t.s.observe(observed([1n], [], T0 + 300n), 0n)).toHaveProperty("signed")
		expect(await t.s.observe(observed([1n, 2n], [], T0 + 301n), 0n)).toHaveProperty("signed")
		expect(await t.s.observe(observed([2n], [], T0 + 302n), 0n)).toHaveProperty("signed")
		expect(t.out.map((o) => o.signed.signedAt)).toEqual([T0, T0 + 300n, T0 + 301n, T0 + 302n])
	})

	describe("keep_prior: the signed prior is its own last signed root, over a superset of that root's lists", () => {
		it("keeps the last root over an addition, keeps the live prior over a re-sign, and retires it over a removal", async () => {
			const t = signer()
			await t.s.observe(observed([1n], [7n], T0), 0n)
			await t.s.observe(observed([1n, 2n], [7n], T0 + 1n), 0n)
			expect(t.last()!.record.priorRoot).toBe(rootOf([1n], [7n]))
			await t.s.observe(observed([1n, 2n], [7n], T0 + 301n), 0n)
			expect(t.last()!.record.priorRoot).toBe(rootOf([1n], [7n]))
			await t.s.observe(observed([1n, 2n], [7n, 8n], T0 + 302n), 0n)
			expect(t.last()!.record.priorRoot).toBe(rootOf([1n, 2n], [7n]))
			await t.s.observe(observed([2n], [7n, 8n], T0 + 303n), 0n)
			expect(t.last()!.record.priorRoot).toBe(0n)
			await t.s.observe(observed([2n, 3n], [8n], T0 + 304n), 0n)
			expect(t.last()!.record.priorRoot).toBe(0n)
		})

		it("signs 0 as the prior after a restart, whatever the registry's record holds", async () => {
			const a = signer()
			await a.s.observe(observed([1n], [], T0), 0n)
			const b = signer()
			await b.s.observe(observed([1n, 2n], [], T0 + 1n), 0n)
			expect(b.last()!.record.priorRoot).toBe(0n)
		})
	})

	// Fails if the callback is handed the signer's own record, or the one `observe` returns, through which it could
	// change what the signer signs next or what its caller logs.
	it("hands its callback a copy of its own: changing it there changes neither what it returns nor signs next", async () => {
		const out: SignedRecord[] = []
		const s = new RecordSigner(CONFIG, (r) => {
			out.push(r)
			;(r.lists.pool as bigint[]).push(aspLeaf(9n))
			;(r.lists.birth as bigint[]).push(aspLeaf(9n))
			Object.assign(r.signed.record, { root: 1n, priorRoot: 1n })
			r.signed.signedAt = T0 + 1_000n
		})
		const first = await s.observe(observed([1n, 2n], [7n], T0), 0n)
		expect("signed" in first && [first.signed.signed.signedAt, first.signed.signed.record.root]).toEqual([T0, rootOf([1n, 2n], [7n])])
		expect("signed" in first && first.signed.lists).toEqual({ pool: leaves([1n, 2n]), birth: leaves([7n]) })
		// An addition keeps the first root as its prior, at a time after the first, as had the callback changed nothing.
		const next = await s.observe(observed([1n, 2n, 3n], [7n], T0 + 10n), 0n)
		expect("signed" in next && [next.signed.signed.record.root, next.signed.signed.record.priorRoot]).toEqual([
			rootOf([1n, 2n, 3n], [7n]),
			rootOf([1n, 2n], [7n]),
		])
		expect(out).toHaveLength(2)
	})

	it("never moves back in (l1Block, rootTime), nor signs an observation past the lag or one too late to use", async () => {
		const t = signer()
		await t.s.observe(observed([1n], [], T0, 1000n), 0n)
		expect(await t.s.observe(observed([1n, 2n], [], T0 + 400n, 999n), 0n)).toEqual({ skipped: "regressed" })
		const sameBlockNewTime = { ...observed([1n, 2n], [], T0 + 400n, 1000n) }
		expect(await t.s.observe(sameBlockNewTime, 0n)).toEqual({ skipped: "regressed" })
		const laterBlock = observed([1n, 2n], [], T0 + 400n, 1001n)
		expect(await t.s.observe({ ...laterBlock, e: { ...laterBlock.e, timestamp: T0 - 25n } }, 0n)).toEqual({ skipped: "regressed" })
		const earlierTip = observed([1n, 2n], [], T0 - 1n, 1001n)
		expect(await t.s.observe({ ...earlierTip, e: { ...earlierTip.e, timestamp: T0 - 24n } }, 0n)).toEqual({ skipped: "regressed" })
		const stale = observed([1n, 2n], [], T0 + 401n, 1001n)
		const lagged = { ...stale, e: { ...stale.e, timestamp: stale.aztecTime - MAX_OBSERVATION_LAG - 1n } }
		const ahead = { ...stale, e: { ...stale.e, timestamp: stale.aztecTime + 1n } }
		// On a fresh signer, so no earlier signature makes them regress first.
		expect(await signer().s.observe(lagged, 0n)).toEqual({ skipped: "lag" })
		expect(await signer().s.observe(ahead, 0n)).toEqual({ skipped: "lag" })
		const atLag = { ...stale, e: { ...stale.e, timestamp: stale.aztecTime - MAX_OBSERVATION_LAG } }
		expect(await signer().s.observe(atLag, 0n)).toHaveProperty("signed")
		// A tick that took this long would sign a record its clients could no longer use within the window.
		expect(await t.s.observe(stale, 600n - 144n - 60n)).toEqual({ skipped: "late" })
		expect(await t.s.observe(stale, 600n - 144n - 61n)).toHaveProperty("signed")
	})
})

describe("checkSignerConfig", () => {
	it("refuses a window at the time its schedule takes, as a deploy computes it from the same settings, and takes one second more", () => {
		const s = signingSchedule({ inclusionMarginSec: 300 })
		expect(s).toEqual({ cadenceSec: 300n, inclusionMarginSec: 300n, checkpointLagSec: 60n })
		const at = (windowSec: bigint) => () => checkSignerConfig({ ...CONFIG, ...s, windowSec })
		expect(at(scheduleSec(s))).toThrow("windowSec 660 must exceed")
		expect(at(scheduleSec(s) + 1n)).not.toThrow()
	})

	it("refuses a window out of u32, a zero cadence, a schedule that leaves no time, and a key out of range", () => {
		const bad: [string, Partial<SignerConfig>][] = [
			["windowSec", { windowSec: 0n }],
			["windowSec", { windowSec: 1n << 32n }],
			["cadenceSec", { cadenceSec: 0n }],
			["windowSec", { cadenceSec: 396n }],
			["privateKey", { privateKey: `0x${"00".repeat(32)}` }],
			["privateKey", { privateKey: `0x${"ff".repeat(32)}` }],
			["privateKey", { privateKey: "0x01" }],
		]
		for (const [field, c] of bad)
			expect(
				() => checkSignerConfig({ ...CONFIG, ...c }),
				JSON.stringify(c, (_, v) => String(v)),
			).toThrow(field)
		expect(() => checkSignerConfig({ ...CONFIG, cadenceSec: 395n })).not.toThrow()
	})

	it("names the four numbers of a schedule that leaves no time, and the settings to change", () => {
		expect(() => checkSignerConfig({ ...CONFIG, cadenceSec: 396n })).toThrow(
			"windowSec 600 must exceed cadenceSec 396 + inclusionMarginSec 144 + checkpointLagSec 60 = 600: " +
				"lower cadenceSec, inclusionMarginSec or checkpointLagSec, or use a windowSec above 600",
		)
	})
})
