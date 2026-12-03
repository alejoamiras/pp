/** The PXE's message for a proof that failed the token's label check, as the kit's test wallet's log showed it. */
export const NOT_MEMBER_MESSAGE = [
	`Assertion failed: NotMember 'assert(computed == root, "NotMember")'`,
	"Context:",
	`TxExecutionRequest(0x${"01".repeat(32)} called 0x9d57a239)`,
	"simulatePublic=true",
	"skipTxValidation=true",
	`scopes=0x${"1c".repeat(32)}`,
].join("\n")

/**
 * The PXE's messages for the token's refusals when the wallet holds it without its source-line data, as the
 * page registers it with an extension wallet, captured on a local network: the bare assertion, or the
 * simulator's own words, never a source line.
 */
export const LEAN_TOKEN_MESSAGES = {
	notMember: "Assertion failed: NotMember",
	siblingOutOfRange: "Assertion failed: SiblingOutOfRange",
	birthIntakeUnset: "Assertion failed: birth intake unset",
	intakeChanged: "Assertion failed: intake changed",
	unknownNullifier:
		"Nullifier read request at index 2 is reading an unknown nullifier: 0x259df18c704f5bf7db17e4a975d42d6fc699def24b9b37a81e3cc3fa1d2c3e54",
	duplicateNullifier: (siloed: string) =>
		`AVM simulation failed: [R_NULLIFIER_INSERTION] UNRECOVERABLE ERROR! Nullifier collision: Attempted to emit duplicate siloed nullifier ${siloed}.`,
} as const

/** A wallet's message as wallet-sdk's transports throw it to the page: the kit's test wallet's, or an extension's. */
export const sdkFailure = (message: string): Error => new Error(JSON.stringify(message))

/** The label check's failure, as the kit's test wallet throws it. */
export const kitNotMember = (message = NOT_MEMBER_MESSAGE): Error => sdkFailure(message)
