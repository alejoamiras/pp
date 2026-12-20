import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { ProtocolContractAddress } from "@aztec-labs/protocol-contracts"
import {
	DelayedPublicMutableValues,
	DelayedPublicMutableValuesWithHash,
	ScheduledDelayChange,
	ScheduledValueChange,
} from "@aztec-labs/stdlib/delayed-public-mutable"
import { describe, expect, it } from "vitest"
import { assertClassLocked, UPDATE_DELAY } from "./class-lock"

const INSTANCE = `0x00${"42".repeat(31)}`
/** The protocol's delay an instance holds before it sets its own. */
const DEFAULT_DELAY = 86_400n
/** The latest time the registry can schedule a change for: its timestamps are 32 bits. */
const LAST_TIMESTAMP = 2n ** 32n - 1n

/** A node whose protocol registry holds `values` for `INSTANCE`, and nothing anywhere else. */
async function nodeWith(values?: DelayedPublicMutableValues) {
	const store = new Map<string, Fr>()
	if (values) {
		const { delayedPublicMutableSlot } = await DelayedPublicMutableValuesWithHash.getContractUpdateSlots(
			AztecAddress.fromStringUnsafe(INSTANCE),
		)
		await values.writeToTree(delayedPublicMutableSlot, async (slot, value) => {
			store.set(`${ProtocolContractAddress.ContractInstanceRegistry.toString()}:${slot.toString()}`, value)
		})
	}
	return {
		getPublicStorageAt: async (_block: "latest", contract: AztecAddress, slot: Fr) =>
			store.get(`${contract.toString()}:${slot.toString()}`) ?? Fr.ZERO,
	}
}

const noUpdate = () => ScheduledValueChange.empty(1)
const delay = (pre: bigint | undefined, post: bigint | undefined, at = 1_000n) => new ScheduledDelayChange(pre, post, at)

describe("assertClassLocked", () => {
	it("passes an instance whose constructor raised its delay to UPDATE_DELAY", async () => {
		const node = await nodeWith(new DelayedPublicMutableValues(noUpdate(), delay(DEFAULT_DELAY, UPDATE_DELAY)))
		await expect(assertClassLocked(node, INSTANCE, "hub")).resolves.toBeUndefined()
	})

	it("refuses an instance that never set a delay", async () => {
		await expect(assertClassLocked(await nodeWith(), INSTANCE, "hub")).rejects.toThrow(/hub .* update delay/)
	})

	it("refuses a delay other than UPDATE_DELAY, shorter or longer", async () => {
		for (const post of [600n, UPDATE_DELAY + 1n]) {
			const node = await nodeWith(new DelayedPublicMutableValues(noUpdate(), delay(DEFAULT_DELAY, post)))
			await expect(assertClassLocked(node, INSTANCE, "hub")).rejects.toThrow(/update delay/)
		}
	})

	// A decrease is scheduled, not immediate: the delay still in force is UPDATE_DELAY, but it is leaving.
	it("refuses a scheduled change away from UPDATE_DELAY", async () => {
		const node = await nodeWith(new DelayedPublicMutableValues(noUpdate(), delay(UPDATE_DELAY, 600n, LAST_TIMESTAMP)))
		await expect(assertClassLocked(node, INSTANCE, "hub")).rejects.toThrow(/update delay/)
	})

	it("refuses an instance with a class update scheduled, however far off", async () => {
		const update = new ScheduledValueChange([Fr.ZERO], [new Fr(7n)], LAST_TIMESTAMP)
		const node = await nodeWith(new DelayedPublicMutableValues(update, delay(DEFAULT_DELAY, UPDATE_DELAY)))
		await expect(assertClassLocked(node, INSTANCE, "hub")).rejects.toThrow(/hub .* class update/)
	})
})
