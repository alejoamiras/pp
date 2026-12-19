import type { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import type { MembershipWitness } from "@aztec-labs/foundation/trees"
import type { BlockHeader } from "@aztec-labs/stdlib/tx"
import { describe, expectTypeOf, it } from "vitest"
import type { ArchiveWitness, L1ToL2Witness, RegistrationWitness } from "./policy-signer"

describe("request witnesses", () => {
	it("hold one header and one leaf index each, so no two copies can disagree", () => {
		expectTypeOf<keyof RegistrationWitness>().toEqualTypeOf<"archive" | "leaf">()
		expectTypeOf<keyof ArchiveWitness>().toEqualTypeOf<"header" | "siblingPath">()
		expectTypeOf<L1ToL2Witness>().toEqualTypeOf<MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>>()
		const build = (archive: ArchiveWitness, leaf: L1ToL2Witness, header: BlockHeader): RegistrationWitness =>
			// @ts-expect-error a second header has no field to go in
			({ archive, leaf, header })
		expectTypeOf(build).returns.toEqualTypeOf<RegistrationWitness>()
	})
})
