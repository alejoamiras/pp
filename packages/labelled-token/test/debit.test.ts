import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { callers, part, sources } from "./noir-source"

// A private debit nullifies notes and must give the excess back to their owner under the same label.
// One method does all of it, and nothing else in the token takes notes out of a set, so no caller can
// pair a spend with the wrong credit or skip the balance check.

const TOKEN = "labelled_token/src/"
const SET = `${TOKEN}balance_set.nr`
const literal = (s: string) => `"x${Buffer.from(s, "utf8").toString("hex")}"`

describe("private debit", () => {
	const all = sources(join(import.meta.dirname, "../../../contracts/bridge/aztec"))
	const token = new Map([...all].filter(([path]) => path.startsWith(TOKEN)))
	const set = token.get(SET) ?? ""

	test("is only LabelledBalanceSet::sub, which spends, checks the total and returns the change", () => {
		expect(part(set, "sub", "{")?.trim()).toBe(
			`let taken = self.try_sub(label, amount); assert(taken >= amount, ${literal("Balance too low")}); self.add_own(label, taken - amount);`,
		)
		expect(set.match(/\bfn (sub|try_sub)\b/g)).toEqual(["fn sub", "fn try_sub"])
		// Neither `try_sub` nor the set itself is visible outside the module, so `sub` is the only way in.
		expect(set.match(/\bpub(\(\w+\))? (fn try_sub|set:)/g)).toBeNull()
		expect(callers(token, "try_sub")).toEqual([`${SET}:sub`])
		expect(callers(token, "pop_notes", "remove")).toEqual([`${SET}:try_sub`])
	})
})
