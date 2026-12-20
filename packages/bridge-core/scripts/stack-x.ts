/**
 * The page origin the experimental stack's signer front admits in the stack suite (STACK-X). Port 1 is on the Fetch
 * standard's bad-ports list, so no browser loads a page from this origin or fetches from it: only the suite, outside a
 * browser, names it.
 */
export const STACK_X_PAGE_ORIGIN = "http://localhost:1"
