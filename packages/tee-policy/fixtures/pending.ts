/**
 * The recordings not made yet, each waiting for a call the stack's kits cannot build. `fixtures:check` fails on a name
 * here that has a file, and on a recording that has neither a file nor a name here.
 */
export const PENDING: readonly string[] = [
	// A screened transfer to another account, and the pair and label-list transfers.
	"s1-transfer-single",
	"s1-transfer-pair",
	"s1-transfer-labels",
	// A screened one-part `exit_private`, and its settle.
	"s1-exit-private",
	"s2-exit-private",
	// A second token instance whose validity-tagged log rides in the same transaction.
	"s1-unrelated-logs",
	"s2-unrelated-logs",
]
