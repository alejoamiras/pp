import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { type Address, concat, encodeAbiParameters, hashTypedData, keccak256, toHex, zeroAddress } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { bridgeKeysTypedData } from "./bridge-keys"
import { claimSecretHash, deriveClaimKey, deriveClaimSalt } from "./claim"
import { SpecRangeError } from "./fields"

const ACCOUNT: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
const PORTAL: Address = "0x5FbDB2315678afecb367f032d93F642f64180aa3"

const text = (s: string) => keccak256(toHex(s))
const words = (types: string[], values: unknown[]) =>
	keccak256(
		encodeAbiParameters(
			types.map((type) => ({ type })),
			values,
		),
	)

/** The EIP-712 digest from its definition, with the signed words written out here rather than read from the module. */
function byHand(account: Address, chainId: number, portal: Address) {
	const domainType = text("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
	const domain = words(
		["bytes32", "bytes32", "bytes32", "uint256", "address"],
		[domainType, text("Label bridge"), text("1"), BigInt(chainId), portal],
	)
	const keysType = text("BridgeKeys(string purpose,string scope,string cost,string warning,address account,address portal)")
	const message = words(
		["bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "address", "address"],
		[
			keysType,
			text("Derive your Label bridge keys, which find, track and claim your bridges to Aztec."),
			text("Valid only for this request's network and portal contract."),
			text("This is not a transaction. It sends nothing and costs no gas."),
			text("Anyone with this signature can test whether an Aztec account received your bridges. Sign only in an app you trust."),
			account,
			portal,
		],
	)
	return keccak256(concat(["0x1901", domain, message]))
}

const digest = (a: { l1Address: Address; chainId: number; portal: Address }) => hashTypedData(bridgeKeysTypedData(a))

describe("bridgeKeysTypedData", () => {
	it("is EIP-712 over the four texts, the account and the portal, in a domain naming the chain and the portal", () => {
		for (const chainId of [1, 31337, Number.MAX_SAFE_INTEGER])
			expect(digest({ l1Address: ACCOUNT, chainId, portal: PORTAL }), String(chainId)).toBe(byHand(ACCOUNT, chainId, PORTAL))
		expect(digest({ l1Address: ACCOUNT.toLowerCase() as Address, chainId: 1, portal: PORTAL.toLowerCase() as Address })).toBe(
			byHand(ACCOUNT, 1, PORTAL),
		)
	})

	it("gives another digest for another chain, portal or account", () => {
		const base = { l1Address: ACCOUNT, chainId: 31337, portal: PORTAL }
		const other: Address = "0x00000000000000000000000000000000000000a1"
		const digests = [base, { ...base, chainId: 11155111 }, { ...base, portal: other }, { ...base, l1Address: other }].map(digest)
		expect(new Set(digests).size).toBe(4)
	})

	it("refuses a chain id that is not a positive safe integer, and a malformed or zero address", () => {
		const base = { l1Address: ACCOUNT, chainId: 1, portal: PORTAL }
		const cases: [Partial<typeof base>, string][] = [
			...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN].map((chainId): [Partial<typeof base>, string] => [
				{ chainId },
				"FieldOutOfRange",
			]),
			[{ portal: zeroAddress }, "InvalidAddress"],
			[{ l1Address: zeroAddress }, "InvalidAddress"],
			[{ portal: "0x1234" as Address }, "InvalidAddress"],
		]
		for (const [edit, code] of cases) {
			const err = (() => {
				try {
					bridgeKeysTypedData({ ...base, ...edit })
				} catch (e) {
					return e
				}
			})()
			expect(err, JSON.stringify(edit)).toBeInstanceOf(SpecRangeError)
			expect((err as SpecRangeError).code, JSON.stringify(edit)).toBe(code)
		}
	})

	it("roots a key that tests a guessed Aztec account against public pool leaves and a bridge's public secret hash", async () => {
		const account = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
		const key = deriveClaimKey(
			await account.signTypedData(bridgeKeysTypedData({ l1Address: account.address, chainId: 1, portal: PORTAL })),
			account.address,
		)
		const leaves = [11n, 22n, 33n, 44n]
		const [recipient, stranger] = [AztecAddress.fromBigIntUnsafe(7n), AztecAddress.fromBigIntUnsafe(8n)]
		const published = await claimSecretHash(deriveClaimSalt(key, 33n), recipient)
		const received = async (guess: AztecAddress) =>
			(await Promise.all(leaves.map((leaf) => claimSecretHash(deriveClaimSalt(key, leaf), guess)))).includes(published)
		expect([await received(recipient), await received(stranger)]).toEqual([true, false])
	})
})
