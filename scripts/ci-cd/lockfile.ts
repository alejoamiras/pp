/** Reading `bun.lock` (lockfile v3): its package keys, identities and runtime edges. */

export type Specs = Record<string, string>
export type LockDeps = { dependencies?: Specs; optionalDependencies?: Specs; peerDependencies?: Specs }
export type ResolvedLock = { packages: Record<string, [string, string?, LockDeps?, string?]> }

/** The package names along a lockfile key, outermost first: `a/@s/b` is `a` then `@s/b`. */
export function keyNames(key: string): string[] {
	const parts = key.split("/")
	const names: string[] = []
	for (let i = 0; i < parts.length; i++) names.push(parts[i].startsWith("@") ? `${parts[i]}/${parts[++i]}` : parts[i])
	return names
}

/** A `name@version` identity split after the name, so a `workspace:` path holding `@` stays in the version. */
export function identity(id: string): { name: string; version: string } {
	const at = id.indexOf("@", id.startsWith("@") ? 1 : 0)
	return { name: id.slice(0, at), version: id.slice(at + 1) }
}

export const runtimeSpecs = (m: LockDeps | undefined): Specs => ({ ...m?.dependencies, ...m?.optionalDependencies, ...m?.peerDependencies })
export const runtimeDeps = (m: LockDeps | undefined) => Object.keys(runtimeSpecs(m))

/** The lockfile key `dep` resolves to from the package at `key`: the nearest nesting first, then the hoisted copy. */
export function resolveKey(lock: ResolvedLock, key: string, dep: string): string | undefined {
	const names = keyNames(key)
	for (let n = names.length; n >= 0; n--) {
		const candidate = [...names.slice(0, n), dep].join("/")
		if (candidate in lock.packages) return candidate
	}
	return undefined
}
