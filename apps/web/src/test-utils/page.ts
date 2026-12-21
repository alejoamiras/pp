import type { PageOffers } from "../data/errors"

/** What the fixture page offers unless a test sets its build: every action its sentences name. */
export const FIXTURE_PAGE: PageOffers = { exits: true, ragequit: true, sends: true, requests: true }

/** A page that offers none of them, as a pinned build without exits does. */
export const BARE_PAGE: PageOffers = { exits: false, ragequit: false, sends: false, requests: false }
