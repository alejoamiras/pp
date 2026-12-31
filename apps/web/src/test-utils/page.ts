import type { PageOffers } from "../data/errors"

/** What the fixture page offers unless a test sets its build: every action its sentences name. */
export const FIXTURE_PAGE: PageOffers = { privateExits: true, ragequit: true, send: true }

/** A page that offers none of them, as a build with a checked hub and no exit co-signer does. */
export const BARE_PAGE: PageOffers = { privateExits: false, ragequit: false, send: false }
