/** The PXE's message for a proof that failed the token's label check, as the kit's test wallet's log showed it. */
export const NOT_MEMBER_MESSAGE = [
	`Assertion failed: NotMember 'assert(computed == root, "NotMember")'`,
	"Context:",
	`TxExecutionRequest(0x${"01".repeat(32)} called 0x9d57a239)`,
	"simulatePublic=true",
	"skipTxValidation=true",
	`scopes=0x${"1c".repeat(32)}`,
].join("\n")

/** That failure as the kit's test wallet throws it to the page, through wallet-sdk's iframe transport. */
export const kitNotMember = (message = NOT_MEMBER_MESSAGE): Error => new Error(JSON.stringify(message))
