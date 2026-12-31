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
 * page registers it with an extension wallet, captured on a local network: the bare assertion, never a source line.
 */
export const LEAN_TOKEN_MESSAGES = {
	notMember: "Assertion failed: NotMember",
} as const

/** A wallet's message as wallet-sdk's transports throw it to the page: the kit's test wallet's, or an extension's. */
export const sdkFailure = (message: string): Error => new Error(JSON.stringify(message))

/** The label check's failure, as the kit's test wallet throws it. */
export const kitNotMember = (message = NOT_MEMBER_MESSAGE): Error => sdkFailure(message)
