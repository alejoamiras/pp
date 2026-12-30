import { describe, expect, test } from "vitest"
import { pageOffers } from "./capabilities"
import { pageMessageOf, type UiCode } from "./errors"

const SWITCHING = "Switching to another account does not show that it failed: a payment from there could go out beside it."

describe("an account held by a send that may still land", () => {
	// Fails if a held account's notice reads as if another account were a safe way round the hold.
	test.each<UiCode>(["TX_DROPPED", "TX_UNCONFIRMED", "TX_UNSETTLED", "TX_UNSETTLED_NO_HASH"])(
		"%s ends by saying that switching accounts does not show the send failed, on a page with exits and one without",
		(code) => {
			for (const page of [pageOffers({}), pageOffers({ noExitCosigner: true })])
				expect(pageMessageOf(code, page).endsWith(` ${SWITCHING}`)).toBe(true)
		},
	)
})
