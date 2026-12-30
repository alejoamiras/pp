/**
 * The wallet frame's spend seal in a real browser, on the local stack, up to the account's key. Fails if the frame
 * cannot read its enclave pin from L1 (its CSP blocks the read, or the pin baked into it does not match the stack's
 * registry), or if the seal does not reach the wallet through the SDK's endpoint. No Bun test can show these: they live
 * in the frame's served headers and its build. The wallet asks consent only once the pin is read, so each consent the
 * spec sees proves a read in the browser.
 *
 * The spec reaches the wallet through the frame's control hook, which goes through the same `getWallet` the SDK's
 * handler holds. A seal that reaches an enclave needs a note to spend: `experimental/ragequit-s1.spec.ts` seals one in
 * the frame, and the stack's enclave opens it and answers the page.
 */
import { requireBlocks, parseStackManifest } from "@pp/bridge-core"
import { freshActorSecret } from "@pp/bridge-core/sandbox"
import { SealSpendResultSchema } from "@pp/bridge-core/wallet-schema"
import { stackRun } from "@pp/e2e-kit/env.ts"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import type { L1Account } from "@pp/e2e-kit/fixtures/network.ts"
import { LocalEnclave, mockAttestation } from "@pp/tee-signer"
import { readFileSync } from "node:fs"
import { type Address, createPublicClient, createWalletClient, getAddress, type Hex, http, parseAbi } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { addDedicatedAccount, connectWallet, inWallet } from "./support"

test.use({ family: "seal", cells: 1, spares: 0 })
test.skip(({ run }) => run.mode !== "stack", "only the local stack has an enclave registry to pin")

const REGISTRY = parseAbi([
	"function TEE_NITRO_VALIDATOR() view returns (address)",
	"function registerTee(bytes, bytes, bytes32, bytes32, bytes32, bytes32) returns (bytes32, uint256)",
	"function isTeeRegistered(address) view returns (bool)",
])
const MOCK_VALIDATOR = parseAbi(["function setRegistrationPtrs(uint64, uint256, uint256)"])

/** A ragequit's one exit; no note backs it, and none is read before the account's key. */
const EXIT = { payee: "0x00000000000000000000000000000000000000e1", amount: "1", label: `0x${"07".padStart(64, "0")}` } as const

/** Registers, in the stack's registry, an enclave of fresh keys; the spec never needs them. */
async function registerTestEnclave(registry: Address, l1: L1Account): Promise<Address> {
	const enclave = new LocalEnclave(generatePrivateKey())
	const { keys } = enclave
	const { attestationTbs, pcr0Start, userDataStart } = mockAttestation(keys)
	const chain = {
		id: l1.chainId,
		name: "stack",
		nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
		rpcUrls: { default: { http: [l1.rpcUrl] } },
	}
	const reads = createPublicClient({ chain, transport: http(l1.rpcUrl), ccipRead: false })
	const writes = createWalletClient({ chain, account: privateKeyToAccount(l1.privateKey), transport: http(l1.rpcUrl) })
	const send = async (hash: Promise<Hex>) => expect((await reads.waitForTransactionReceipt({ hash: await hash })).status).toBe("success")
	const validator = await reads.readContract({ address: registry, abi: REGISTRY, functionName: "TEE_NITRO_VALIDATOR" })
	// The registry refuses an attestation more than an hour older than the block that registers it.
	const { timestamp } = await reads.getBlock({ blockTag: "latest" })
	const ptrs = [timestamp * 1000n, BigInt(pcr0Start), BigInt(userDataStart)] as const
	await send(writes.writeContract({ address: validator, abi: MOCK_VALIDATOR, functionName: "setRegistrationPtrs", args: ptrs }))
	const args = [attestationTbs, "0x", keys.pubKeyX, keys.pubKeyY, keys.encPubKeyX, keys.encPubKeyY] as const
	await send(writes.writeContract({ address: registry, abi: REGISTRY, functionName: "registerTee", args }))
	expect(await reads.readContract({ address: registry, abi: REGISTRY, functionName: "isTeeRegistered", args: [enclave.address] })).toBe(
		true,
	)
	return getAddress(enclave.address)
}

test("reads its enclave pin from L1 in the browser, asks consent, and keeps the key of an account not imported for the bridge", async ({
	page,
	run,
	actor,
	network,
}) => {
	const manifest = requireBlocks(parseStackManifest(JSON.parse(readFileSync(stackRun(run).manifestPath, "utf8"))), ["bridge"])
	const registry = manifest.bridge.teeRegistry
	if (!registry) throw new Error("the stack's manifest pins no enclave registry")
	const tee = await registerTestEnclave(registry, network.l1(1))

	await page.goto("/")
	const frame = await connectWallet(page, { profile: "full", origin: run.testWalletOrigins.full, account: actor.address })
	const ragequit = (from: string) => JSON.stringify({ v: 1, kind: "ragequit", from, exits: [EXIT], outputSeed: `0x${"05".repeat(32)}` })
	const seal = async (from: string) => SealSpendResultSchema.parse(await inWallet(frame, "sealSpendRequest", ragequit(from), tee))

	// The suite's actors are not imported for the bridge, so their keys never leave the wallet.
	expect(await seal(actor.address)).toEqual({ ok: false, refusal: "ACCOUNT_NOT_DEDICATED" })

	const dedicated = await addDedicatedAccount(frame, freshActorSecret())
	await inWallet(frame, "denyNextConsent")
	expect(await seal(dedicated)).toEqual({ ok: false, refusal: "CONSENT_DENIED" })

	// Each consent says the approval sends the spend once, within the wallet's window of it.
	const asked = { tee, operation: "sealAndSend", sends: { once: true, withinMs: 10 * 60_000 }, exit: EXIT }
	expect(await inWallet(frame, "consents")).toMatchObject([
		{ ...asked, accounts: [actor.address] },
		{ ...asked, accounts: [dedicated] },
	])
})
