// gen-list-key <generation>
// Creates `~/.config/pp/testnet-list-<generation>.key` (directory 0700, file 0600) holding one fresh list key,
// the generation's ASP key, drawn in this process from the OS's CSPRNG. Refuses an existing path, a link
// included. Prints the key's address, which goes into the file's `expected.aspSigner`; never the key.
import { GuardError } from "../guards"
import { createListKey, listKeyPath } from "../keyfile"
import { main, report } from "./common"

await main(async () => {
	const args = process.argv.slice(2)
	if (args.length !== 1) throw new GuardError("argv", "gen-list-key takes one generation name, such as own-g8")
	const path = listKeyPath(args[0] as string)
	report("list-key", { generation: args[0] as string, path, address: createListKey(path) })
	return 0
})
