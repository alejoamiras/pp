import { defineConfig } from "vitest/config"
import stack from "./vitest.stack.config"

/*
 * The policy's recordings (`bun run record-fixtures`): the stack suite's setup on one running local stack, without
 * its shards.
 */
export default defineConfig({
	test: {
		...stack.test,
		include: ["test/integration/stack/**/*.record.test.ts"],
		sequence: {},
	},
})
