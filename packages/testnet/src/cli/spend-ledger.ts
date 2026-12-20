// spend-ledger init <file> | spend-ledger show <file>
// `init` creates the program's Sepolia spend ledger with its header, refusing an existing file; `show` prints the
// program spend it records, every reserve without a receipt counted at its maximum. Reads no key and no chain.
import { closeSync } from "node:fs"
import { GuardError } from "../errors"
import { initLedger, openLedger, programSpend } from "../sepolia-spend"
import { main, report } from "./common"

await main(async () => {
	const [action, file, ...rest] = process.argv.slice(2)
	if (!file || rest.length || (action !== "init" && action !== "show"))
		throw new GuardError("argv", "spend-ledger init <file> | spend-ledger show <file>")
	if (action === "init") {
		initLedger(file)
		report("ledger-created", { file })
		return 0
	}
	const { fd, rows } = openLedger(file)
	closeSync(fd)
	const { spent, unreconciled, open } = programSpend(rows)
	report("ledger", { rows: rows.length, spentWei: spent, unreconciledWei: unreconciled, open: open.join(" ") })
	return 0
})
