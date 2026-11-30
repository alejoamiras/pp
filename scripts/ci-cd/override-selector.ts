/**
 * The package a Bun override selector targets: the last of `a>b>c`, each part trimmed and either a name
 * or `name@range`. Any other shape is `undefined`, so a selector this cannot read fails the check.
 */
export function selectorTarget(selector: string): string | undefined {
	const names = selector.split(">").map((part) => /^((?:@[^@/\s>]+\/)?[^@/\s>]+)(?:@[^\s>/]+)?$/.exec(part.trim())?.[1])
	return names.every((n) => n !== undefined) ? names.at(-1) : undefined
}
