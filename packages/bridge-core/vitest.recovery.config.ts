import { defineConfig } from "vitest/config"
import stack from "./vitest.stack.config"

/*
 * The policy signer's recovery cases, nightly only (`policy-recovery` in `scripts/nightly.ts`): the stack suite's
 * setup on one running local stack, without its shards.
 */
export default defineConfig({
	test: {
		...stack.test,
		include: ["test/integration/stack/**/*.recovery.test.ts"],
		sequence: {},
	},
})
