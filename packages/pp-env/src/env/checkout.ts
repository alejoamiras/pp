import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { CIRCUITS_DIR, CONTRACTS_DIR } from "./pins.ts"

/** packages/pp-env, from this file's location. */
export const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "../..")
/** Gitignored symlink to the fetched checkout; the only source for imports, circuits and contracts. */
export const CHECKOUT_LINK = join(PACKAGE_DIR, ".ppv2")

export type Checkout = { src: string; contracts: string; circuits: string; target: string }

export function checkout(): Checkout {
	return checkoutAt(CHECKOUT_LINK)
}

/**
 * The checkout `link` resolves to. The fetch is verified from `target`, so the link must name that target's
 * `src`: one resolving anywhere else would be checked in one tree and built and loaded from another.
 * @throws Error when `link` is missing or resolves to a directory not named `src`
 */
export function checkoutAt(link: string): Checkout {
	if (!existsSync(link)) throw new Error(`no Privacy Pools v2 checkout at ${link}; run \`bun run fetch\` in packages/pp-env`)
	const src = realpathSync(link)
	if (basename(src) !== "src")
		throw new Error(`${link} resolves to ${src}, not a fetched checkout's src; run \`bun run fetch\` in packages/pp-env`)
	return { src, contracts: join(src, CONTRACTS_DIR), circuits: join(src, CIRCUITS_DIR), target: dirname(src) }
}
