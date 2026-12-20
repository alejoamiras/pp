/**
 * The enclave envelope in a real browser, on the local stack. Fails if the wallet frame cannot seal a validity request
 * to an enclave the stack's registry holds: the browser's WebCrypto HPKE disagrees with the enclave's suite, the
 * frame's CSP blocks its L1 reads, or the pin baked into the frame does not match the stack. No Bun test can show
 * these: they live in the browser's crypto and the frame's served headers. The spec registers a second enclave whose
 * P-256 key it holds, opens what the browser sealed, and answers with a response the browser opens.
 *
 * The page does not call this method yet, so the spec reaches the wallet through the frame's control hook, which goes
 * through the same `getWallet` the SDK's handler holds. The page-to-frame call for this method is covered end to end
 * only once the page itself calls it.
 */
import { CompleteAddress } from "@aztec-labs/aztec.js/addresses"
import { requireBlocks, parseStackManifest } from "@pp/bridge-core"
import { freshActorSecret } from "@pp/bridge-core/sandbox"
import { SealValidityResultSchema } from "@pp/bridge-core/wallet-schema"
import { stackRun } from "@pp/e2e-kit/env.ts"
import { masterNhkOf } from "@pp/e2e-kit/fixtures/bridge-keys.ts"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import type { L1Account } from "@pp/e2e-kit/fixtures/network.ts"
import { syntheticValidityDraft } from "@pp/tee-policy/fixtures/synthetic"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { openRequest, sealResponse, type TestRecipient, testRecipient } from "@pp/tee-seal/testing"
import { LocalEnclave, mockAttestation } from "@pp/tee-signer"
import { readFileSync } from "node:fs"
import { type Address, bytesToHex, createPublicClient, createWalletClient, type Hex, hexToBytes, http, parseAbi } from "viem"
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

/** Registers, in the stack's registry, an enclave whose encryption key is `recipient`'s; its signing key is thrown away. */
async function registerTestEnclave(registry: Address, recipient: TestRecipient, l1: L1Account): Promise<Address> {
	const enclave = new LocalEnclave(generatePrivateKey())
	const keys = { ...enclave.keys, encPubKeyX: bytesToHex(recipient.point.x), encPubKeyY: bytesToHex(recipient.point.y) }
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
	return enclave.address
}

test("seals a validity request in the browser to an enclave the test holds, and opens the enclave's answer there", async ({
	page,
	run,
	actor,
	network,
}) => {
	const manifest = requireBlocks(parseStackManifest(JSON.parse(readFileSync(stackRun(run).manifestPath, "utf8"))), ["bridge"])
	const registry = manifest.bridge.teeRegistry
	if (!registry) throw new Error("the stack's manifest pins no enclave registry")
	const recipient = await testRecipient()
	const tee = await registerTestEnclave(registry, recipient, network.l1(1))

	await page.goto("/")
	const frame = await connectWallet(page, { profile: "full", origin: run.testWalletOrigins.full, account: actor.address })
	const ownerOf = async (address: string) => CompleteAddress.fromString(await inWallet(frame, "completeAddress", address))
	const seal = async (owner: CompleteAddress) =>
		SealValidityResultSchema.parse(
			await inWallet(frame, "sealValidityRequest", JSON.stringify(await syntheticValidityDraft(owner)), tee),
		)

	// The suite's actors are not imported for the bridge, so their keys never leave the wallet.
	expect(await seal(await ownerOf(actor.address))).toEqual({ ok: false, refusal: "ACCOUNT_NOT_DEDICATED" })

	const secret = freshActorSecret()
	const dedicated = await addDedicatedAccount(frame, secret)
	const owner = await ownerOf(dedicated)
	await inWallet(frame, "denyNextConsent")
	expect(await seal(owner)).toEqual({ ok: false, refusal: "CONSENT_DENIED" })

	const sealed = await seal(owner)
	if (!sealed.ok) throw new Error(`the wallet refused: ${sealed.refusal}`)
	const opened = await openRequest(recipient, hexToBytes(sealed.payload as Hex))
	expect(bytesToHex(opened.responseKey)).toBe(sealed.responseKey)
	const inner = JSON.parse(new TextDecoder().decode(opened.plaintext)) as { method: string; params: unknown }
	expect(inner.method).toBe("signValidity")
	const request = await ValidityRequestV1Schema.parseAsync(inner.params)
	expect(request.spends.map((s) => s.binder.nhkM.toString())).toEqual([(await masterNhkOf(secret)).toString()])

	const response = await sealResponse(opened.responseKey, new TextEncoder().encode("signed"))
	const answer = await inWallet(frame, "openResponse", sealed.responseKey, bytesToHex(response))
	expect(new TextDecoder().decode(hexToBytes(answer as Hex))).toBe("signed")

	expect(await inWallet(frame, "consents")).toEqual([
		{ accounts: [actor.address], tee, operation: "signValidity" },
		{ accounts: [dedicated], tee, operation: "signValidity" },
		{ accounts: [dedicated], tee, operation: "signValidity" },
	])
})
