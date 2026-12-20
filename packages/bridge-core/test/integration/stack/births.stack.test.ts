import { Contract } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import type { LabelPath } from "@pp/bridge-spec"
import { type AspSnapshot, type Hex, labelState, parseAspSnapshot, pathFor, readRootRecord } from "@pp/label-paths"
import { describe, expect, it } from "vitest"
import { settled } from "../../../scripts/sandbox/context"
import { labelledTokenArtifact } from "../../../src/artifacts"
import { callPayload, sponsored } from "../../../src/client/payload"
import { outputSeedCapsule } from "../../../src/output-seed"
import { account, labelRows, publicBalance, publicNoteRows, send } from "./support/actors"
import { exitKit } from "./support/exit-kit"

const k = exitKit("births")
/** The bot ticks on each Aztec block and at least every 30 s; the births job allows the same bound. */
const APPROVAL_MS = 180_000

const pathArg = (p: LabelPath) => ({ index: p.index, depth: p.depth, siblings: [...p.siblings] })

describe("births", () => {
	const bot = k.m.bot
	const registry = k.m.bridge.registry
	const snapshot = async (at: "latest" | bigint): Promise<AspSnapshot> => {
		if (!bot) throw new Error("the stack runs no bot")
		return parseAspSnapshot(await (await fetch(`${bot.url}/v1/snapshots/${at}`)).json())
	}
	const record = (at: number | Hex) => readRootRecord({ aztecNode: k.m.aztecNode, registry, at })
	/** A poll miss once block `n` no longer has `hash` (a reorg dropped it before its checkpoint); any other failure stands. */
	const unlessDropped = async (n: number, hash: Hex, e: unknown): Promise<null> => {
		if ((await k.dev().node.getBlockData(n as never))?.blockHash.toString() === hash) throw e
		return null
	}
	const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
	/** A sponsored call of the token's: a protected spend carries its transaction's output seed; a shield and a public-note
	 * unshield write no protected output and carry none. */
	const tokenCall = (
		name: "unshield" | "shield" | "transfer_private" | "unshield_public_notes",
		args: unknown[],
	): Promise<ExecutionPayload> =>
		callPayload(
			labelledTokenArtifact,
			token,
			name,
			args,
			name === "shield" || name === "unshield_public_notes" ? [] : [outputSeedCapsule(token)],
		).then(sponsored)

	/**
	 * The bot's path for `label` once the record at the tip and the bot's latest snapshot hold the same
	 * roots and the label is in them: what a client checks before a checked spend.
	 */
	async function activePath(label: bigint, what: string): Promise<LabelPath> {
		const read = async () => {
			// One block, by hash: its record cannot come from another block at the same height.
			const n = await k.dev().node.getBlockNumber()
			const tip = await k.dev().node.getBlockData(n)
			if (!tip) return null
			const hash = tip.blockHash.toString() as Hex
			const [r, s] = await Promise.all([record(hash).catch((e: unknown) => unlessDropped(n, hash, e)), snapshot("latest")])
			if (!r) return null
			return labelState(r, s, label) === "ACTIVE" ? pathFor(s, label) : null
		}
		return (await settled(read, (p) => p !== null, what, APPROVAL_MS)) as LabelPath
	}

	it("BT1 a bridged note unshields, shields back under a birth label the stack's bot approves, and the born public note fails a checked transfer and unshields back", async () => {
		await k.timed("BT1", async () => {
			const { holder, label } = await k.claimed(100n, [60n])
			const dev = k.dev()
			const from = holder.address

			const pool = await activePath(label, "the pool label ACTIVE on the bot's snapshot")
			await send(dev, from, await tokenCall("unshield", [25n, new Fr(label), pathArg(pool)]))
			expect([await labelRows(dev, from), await publicBalance(dev, from)]).toEqual([[[label, 35n]], 25n])

			const shield = await send(dev, from, await tokenCall("shield", [from, 25n]))
			const rows = await settled(
				() => publicNoteRows(dev, from),
				(r) => r.length > 0,
				"the born note",
			)
			const born = rows[0]?.[0] as bigint
			expect(rows).toEqual([[born, 25n]])
			expect(await labelRows(dev, from)).toEqual([[label, 35n]])
			expect(await publicBalance(dev, from)).toBe(0n)

			// The record current at the shield's own block cannot hold the birth that block made.
			const shieldBlock = Number(shield.blockNumber)
			const before = await record(shieldBlock)
			expect(labelState(before, await snapshot(before.sequence), born)).toBe("ABSENT")

			const path = await activePath(born, "the bot's approval of the birth")
			const to = (await account(dev)).address
			// A well-formed path to another root (its first sibling changed): the label is checked against the one root.
			const wrong = {
				index: path.index,
				depth: path.depth,
				siblings: path.siblings.map((s, i) => (i === 0 ? s + 1n : s)),
			}
			const wrongly = (await Contract.at(dev.token, labelledTokenArtifact, dev.wallet as never)).methods
				.transfer_private(to, 25n, born, wrong)
				.with({ capsules: [outputSeedCapsule(token)] })
			await expect(wrongly.simulate({ from } as never)).rejects.toThrow(/NotMember/)

			// The right path passes the label check, and the transfer still finds no note: a protected spend draws on the
			// private balance alone.
			const rightly = (await Contract.at(dev.token, labelledTokenArtifact, dev.wallet as never)).methods
				.transfer_private(to, 25n, born, pathArg(path))
				.with({ capsules: [outputSeedCapsule(token)] })
			await expect(rightly.simulate({ from } as never)).rejects.toThrow(/Balance too low/)

			await send(dev, from, await tokenCall("unshield_public_notes", [25n, new Fr(born)]))
			expect(await publicNoteRows(dev, from)).toEqual([])
			expect(await publicBalance(dev, from)).toBe(25n)
			expect(await labelRows(dev, from)).toEqual([[label, 35n]])
		})
	})
})
