import { RECORDINGS } from "./schema"

/**
 * The recordings not made yet. Every one needs an S1 in its transaction, which no token emits until the token
 * publishes its validity logs; `fixtures:check` fails on a name here that has a file, and on a recording that has
 * neither a file nor a name here.
 */
export const PENDING: readonly string[] = RECORDINGS.map((r) => r.name)
