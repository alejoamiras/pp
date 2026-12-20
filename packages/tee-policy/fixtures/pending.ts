import { RECORDINGS } from "./schema"

/**
 * The recordings not made yet. Every one needs an S1 in its transaction, which no token emits until the token
 * publishes its validity logs; `fixtures:check` fails on a name here that has a file, and on a recording that has
 * neither a file nor a name here.
 */
export const PENDING: readonly string[] = RECORDINGS.map((r) => r.name)

/**
 * Whether a token emits S1 yet. Set it once one does: from then on every name still in {@link PENDING} fails
 * `fixtures:check`, so the suite cannot stay green over recordings nobody made.
 */
export const S1_EMITTED = false
