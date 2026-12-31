import { defineConfig } from "vitest/config"
import stack from "./vitest.stack.config"

/*
 * The stack files whose cases need the policy signer only the experimental generation's bridge carries, which the
 * stack suite leaves out: each runs whole in a job of its own, against a stack booted with `--experimental`.
 */
export default defineConfig({
	test: {
		...stack.test,
		include: ["test/integration/stack/policy.stack.test.ts", "test/integration/stack/policy-labels.stack.test.ts"],
		exclude: ["**/node_modules/**"],
	},
})
