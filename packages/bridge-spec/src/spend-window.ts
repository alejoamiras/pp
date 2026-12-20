// A leaf outside `aztec/`, whose modules the web build treats as Barretenberg: the page imports this at start.

/**
 * Seconds from its anchor block to a checked spend's expiry: the token sets every screened call's expiry to
 * `anchor + SPEND_WINDOW`, and a reader of a screened S1 holds its landing block to the same bound. The registry's
 * `label_check.nr` global; `@pp/label-paths` pins it there.
 */
export const SPEND_WINDOW = 600n
