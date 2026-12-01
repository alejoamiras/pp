/**
 * The labelled token's three limits live in its `balance_set.nr`, and the clients keep their own
 * copies of them. A copy below the contract's page size takes a full first page for the last and
 * hides labels or notes; a copy above its note cap offers amounts one transaction cannot take.
 */
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..", "..")
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")

const CONTRACT = "contracts/bridge/aztec/labelled_token/src/balance_set.nr"
const LIMITS = ["MAX_NOTES", "LABELS_PER_PAGE", "VALUES_PER_PAGE"] as const
type Limit = (typeof LIMITS)[number]

/** Each copy: its file, a pattern whose one capture is the value, and the contract limit it copies. */
const COPIES: { path: string; pattern: RegExp; limit: Limit }[] = [
	{ path: "packages/bridge-core/src/client/chunks.ts", pattern: /^export const MAX_NOTES_PER_BURN = (\d+)$/m, limit: "MAX_NOTES" },
	{ path: "packages/bridge-core/src/client/chunks.property.test.ts", pattern: /^const BURN_CAP = (\d+)$/m, limit: "MAX_NOTES" },
	{ path: "packages/bridge-core/scripts/ragequit.ts", pattern: /^const VALUES_PER_PAGE = (\d+)$/m, limit: "VALUES_PER_PAGE" },
	{ path: "apps/web/src/data/chunks.ts", pattern: /^export const MAX_NOTES_PER_BURN = (\d+)$/m, limit: "MAX_NOTES" },
	{ path: "apps/web/src/data/paging.ts", pattern: /^export const BALANCES_PAGE = (\d+)$/m, limit: "LABELS_PER_PAGE" },
	{ path: "apps/web/src/data/paging.ts", pattern: /^export const NOTES_PAGE = (\d+)$/m, limit: "VALUES_PER_PAGE" },
	// The spend dialogs' own sentence about the cap.
	{ path: "apps/web/src/features/actions/shared.tsx", pattern: /at most this label's (\d+) largest notes/, limit: "MAX_NOTES" },
	{ path: "packages/testnet/src/token.ts", pattern: /^const LABELS_PER_PAGE = (\d+)$/m, limit: "LABELS_PER_PAGE" },
	{ path: "packages/testnet/src/token.ts", pattern: /^const VALUES_PER_PAGE = (\d+)$/m, limit: "VALUES_PER_PAGE" },
]

/** The value a pattern's one capture holds in `text`, or `undefined` when it does not match. */
const captured = (text: string, pattern: RegExp) => {
	const m = text.match(pattern)?.[1]
	return m === undefined ? undefined : Number(m)
}

test("every client copy of the labelled token's limits equals the contract's", () => {
	const nr = read(CONTRACT)
	const contract = Object.fromEntries(LIMITS.map((l) => [l, captured(nr, new RegExp(`^pub global ${l}: u32 = (\\d+);$`, "m"))]))
	for (const l of LIMITS) expect(contract[l], `${CONTRACT} declares ${l}`).toBeGreaterThan(0)
	const found = COPIES.map(({ path, pattern, limit }) => ({ path, limit, value: captured(read(path), pattern) }))
	expect(found).toEqual(COPIES.map(({ path, limit }) => ({ path, limit, value: contract[limit] })))
})
