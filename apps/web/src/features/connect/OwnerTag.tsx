import { useApp } from "../../app/context"
import type { AztecAddress } from "../../data/stack-types"
import { accountName } from "../../data/wallet/types"
import { AccountTag } from "../../ui"

/** An Aztec account as its tag, named as the connection names it, or generically when it lists no such account. */
export function OwnerTag({ address }: { address: AztecAddress }) {
	const { connection } = useApp()
	const listed = connection?.accounts.includes(address) === true
	return <AccountTag name={listed && connection ? accountName(connection, address) : "Aztec account"} address={address} />
}
