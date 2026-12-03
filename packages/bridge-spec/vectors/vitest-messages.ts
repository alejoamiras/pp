/**
 * The vitest reporter `mutate.ts` reads: each test's state and its errors' messages, written as JSON to
 * the path in `BRIDGE_SPEC_MESSAGES_REPORT`. It reads each error's `message`, never its `stack`: Bun can
 * write an unread error's stack during a garbage collection without its name or message, and vitest's JSON
 * reporter prefers the stack.
 */
import { writeFileSync } from "node:fs"
import type { Reporter, SerializedError, TestModule } from "vitest/node"

export const REPORT_ENV = "BRIDGE_SPEC_MESSAGES_REPORT"

export type MessagesReport = {
	tests: { name: string; state: string; messages: string[] }[]
	/** Errors outside any test: a file that failed to load, or an unhandled rejection. */
	errors: string[]
}

export default class MessagesReporter implements Reporter {
	onTestRunEnd(modules: ReadonlyArray<TestModule>, unhandled: ReadonlyArray<SerializedError>): void {
		const path = process.env[REPORT_ENV]
		if (!path) throw new Error(`${REPORT_ENV} is not set`)
		const report: MessagesReport = {
			tests: modules.flatMap((m) =>
				[...m.children.allTests()].map((t) => {
					const r = t.result()
					return { name: t.name, state: r.state, messages: (r.errors ?? []).map((e) => e.message) }
				}),
			),
			errors: [...modules.flatMap((m) => m.errors()), ...unhandled].map((e) => e.message),
		}
		writeFileSync(path, JSON.stringify(report))
	}
}
