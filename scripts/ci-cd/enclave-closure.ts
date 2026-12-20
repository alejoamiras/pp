import { type LockDeps, type ResolvedLock, resolveKey, runtimeDeps } from "./lockfile"

/**
 * The only bridge-spec files the policy's sources may load, so the only code outside the two packages an enclave
 * image holds: the wire hashes a settle is checked against, and what they import. Each new file widens the enclave's
 * code, so it joins this list in its own change, and the Dockerfile copies each one by name.
 */
export const SPEC_FILES = [
	"packages/bridge-spec/src/aztec/asp-record.ts",
	"packages/bridge-spec/src/aztec/da.ts",
	"packages/bridge-spec/src/aztec/link.ts",
	"packages/bridge-spec/src/aztec/notes.ts",
	"packages/bridge-spec/src/aztec/register-hash.ts",
	"packages/bridge-spec/src/aztec/register-signer.ts",
	"packages/bridge-spec/src/aztec/validity.ts",
	"packages/bridge-spec/src/claim-secret.ts",
	"packages/bridge-spec/src/cosign.ts",
	"packages/bridge-spec/src/encode.ts",
	"packages/bridge-spec/src/fields.ts",
	"packages/bridge-spec/src/hash.ts",
	"packages/bridge-spec/src/lean-imt-path.ts",
	"packages/bridge-spec/src/note-commitment.ts",
	"packages/bridge-spec/src/spend-window.ts",
	"packages/bridge-spec/src/tags.ts",
]

/**
 * Packages the production install of `@pp/tee-enclave` brings in that no file the image runs loads
 * (`enclave/load-trace.txt`). The Dockerfile deletes their store entries and the links to them, so no path can reach
 * their code; a `/*` entry is a whole scope.
 */
export const PRUNED = ["@zk-kit/*", "ethers", "viem", "ws"]

/** Whether the PRUNED entry `entry` covers the package `name`. */
export const prunes = (entry: string, name: string) => (entry.endsWith("/*") ? name.startsWith(entry.slice(0, -1)) : name === entry)

export const isPruned = (name: string) => PRUNED.some((entry) => prunes(entry, name))

/** The store-directory globs (`/app/node_modules/.bun`) of `PRUNED`, in its order. */
export const prunedGlobs = () => PRUNED.map((p) => (p.endsWith("/*") ? `${p.slice(0, -2)}+*` : `${p}@*`))

/** A store directory's `name@version`: the scope's `+` back to `/`, the peer-set hash dropped. */
export function storeIdentity(dir: string): string {
	return (dir.startsWith("@") ? dir.replace("+", "/") : dir).replace(/\+[0-9a-f]{16}$/, "")
}

type WorkspaceLock = ResolvedLock & { workspaces: Record<string, LockDeps & { name?: string }> }

/**
 * Every `name@version` the lockfile resolves for the workspace at `dir` over runtime edges (dependencies, optional
 * and peer dependencies), through the workspaces it depends on. Optional packages for other platforms are included,
 * so the set bounds an install from above.
 */
export function productionClosure(lock: WorkspaceLock, dir: string): Set<string> {
	const reached = new Set<string>()
	const seen = new Set<string>()
	const stack: [string, string][] = []
	const enter = (from: string, deps: LockDeps | undefined) => {
		for (const dep of runtimeDeps(deps)) stack.push([from, dep])
	}
	enter(lock.workspaces[dir]?.name ?? dir, lock.workspaces[dir])
	for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
		const key = resolveKey(lock, ...next)
		if (key === undefined || seen.has(key)) continue
		seen.add(key)
		const [id, , meta] = lock.packages[key]!
		const workspace = /@workspace:(.+)$/.exec(id)?.[1]
		if (workspace === undefined) reached.add(id)
		enter(key, workspace === undefined ? meta : lock.workspaces[workspace])
	}
	return reached
}
