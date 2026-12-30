/**
 * A claim on the experimental generation, whose claims publish an S1: the page seals the request in the browser to the
 * enclave key the generation's pin reads, the stack's enclave signer signs it through the front that admits this page's
 * origin alone, and the token publishes it in the claim's own transaction. No cheaper layer shows these: the browser's
 * CSP and CORS on the call to the front, WebCrypto's sealing, the wallet proving `emit_validity` at the page's anchor,
 * and a real PXE, its discovery pinned by the page before its first read of the token, storing the claim's note under
 * that S1. The same `plain` wallet has no `sealSpendRequest`, so the page's ragequit stops before anything is sent:
 * only the SDK's real iframe transport gives the page the answer it must read as the missing method. Payer: anvil's dev accounts and the SponsoredFPC. Estimated 3 min, the stack's boot aside.
 */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { discoveryPinFor, discoveryPinOf } from "@pp/bridge-core"
import { anvilKey } from "@pp/bridge-core/sandbox"
import { bridgeNode } from "@pp/bridge-core/node-transport"
import { httpSigner, signerAddress } from "@pp/bridge-core/policy-signer"
import type { LinkCore } from "@pp/bridge-spec/aztec"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { s1In } from "@pp/bridge-core/settle-request"
import { receiptFor } from "@pp/bridge-core/tx-effect"
import { SPEND_SEAL_REQUEST } from "@pp/bridge-core/wallet-schema"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import { s1Signer } from "@pp/tee-policy/s1"
import { DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { pageMessageOf } from "../../src/data/errors"
import { formatAmount, plainAmount } from "../../src/ui/format"
import { approvedNote, seededStack } from "../stack"
import { amountOf, connectWallet, inWallet, openForm, signInToPool, submitted, watchPage } from "../support"

test.use({ family: "claim-s1", cells: 1, spares: 0 })
test.skip(({ run }) => !run.experimental, "only the experimental generation runs an enclave signer a page reaches")

/** As the bridge spec measured them, with the S1's L1 reads and enclave round trip added to the claim. */
const WAIT = { mined: 45_000, claimable: 15_000, claimed: 120_000 }

// Fails if the build leaves the signer's front out of connect-src, if the page sends a claim without its S1 or with one
// the stack's signer did not sign for exactly this claim, or if the request leaves the page in the clear; if the
// wallet's discovery is not pinned to this deployment's link, or its pinned PXE does not show the claimed note; if a send
// whose notes no S1 covers, or a withdrawal, opens on this build; or if the ragequit, from a wallet that cannot build its
// request for the enclave, sends anything or does not say why.
test("claims a bridged note with an S1 the page sealed to the stack's enclave signer, published in the claim's own transaction, and stops a ragequit the wallet cannot build", async ({
	page,
	run,
	actor,
	l1,
}) => {
	test.setTimeout(300_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	const front = s.manifest.bridge.signer?.url
	if (!front) throw new Error("the experimental stack's manifest names no enclave signer")
	const posts: { method: unknown; keys: string[] }[] = []
	page.on("request", (r) => {
		if (new URL(r.url()).origin !== front || r.method() !== "POST") return
		const body = JSON.parse(r.postData() ?? "{}") as Record<string, unknown>
		posts.push({ method: body.method, keys: Object.keys(body).sort() })
	})
	const note = await approvedNote(s.pool)
	const screen = page.getByTestId("bridge-screen")

	await page.goto("/")
	await l1.setAccount(anvilKey(s.stack.accounts.user.index))
	await signInToPool(page)
	const frame = await connectWallet(page, { profile: "plain", origin: run.testWalletOrigins.plain, account: actor.address })
	await l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	const form = await openForm(page, note.commitment, plainAmount(note.value / 2n, s.decimals))
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", "claimable", { timeout: WAIT.mined + WAIT.claimable })
	const beforeClaim = posts.length
	await screen.getByRole("button", { name: "Claim on Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", "claimed", { timeout: WAIT.claimed })

	// Before the claim, the page only asked the front for the enclave's key: at each recipient check and again right
	// before the Ethereum spend, so at least twice, and sent it nothing sealed.
	const bridging = posts.slice(0, beforeClaim)
	expect(bridging.length).toBeGreaterThanOrEqual(2)
	expect(bridging.filter((p) => p.method !== "getAttestation" || p.keys.join() !== "method")).toEqual([])
	// The claim asked the front for the key, then sent it the request sealed, and nothing else.
	expect(posts.slice(beforeClaim)).toEqual([
		{ method: "getAttestation", keys: ["method"] },
		{ method: "encrypted", keys: ["method", "payload"] },
	])
	const sent = await submitted(frame)
	expect(sent).toHaveLength(1)
	const effect = (await receiptFor(bridgeNode(s.manifest.aztecNode), TxHash.fromString(sent[0]?.hash ?? "")))?.txEffect
	if (!effect) throw new Error("the node has no effect for the claim's transaction")
	const s1 = await s1In(effect, s.manifest.bridge.token)
	const enclave = (await signerAddress(httpSigner(front, { origin: run.appOrigin }))).toLowerCase()
	expect(s1Signer(s1)?.address).toBe(enclave)
	expect(enclave).not.toBe(privateKeyToAccount(DEV_ENCLAVE_KEY).address.toLowerCase())
	// Exactly this claim: its one nullifier, spent by this transaction, and every note hash the transaction wrote.
	expect(s1.kind).toBe("claims")
	expect(s1.exitMessageHashes).toEqual([])
	expect(s1.requiredNullifiers).toHaveLength(1)
	expect(effect.nullifiers.map((n) => n.toBigInt())).toContain(BigInt(s1.requiredNullifiers[0] ?? -1))
	// The transaction's j-th note hash is the S1's j-th siloed note hash under the j-th nonce.
	const first = effect.nullifiers[0]?.toBigInt()
	if (first === undefined) throw new Error("the claim's transaction has no first nullifier")
	const unique = await Promise.all(
		s1.siloedNoteHashes.map(async (h, noteIndex) =>
			uniqueNoteHash({ noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex }), siloedNoteHash: BigInt(h) }),
		),
	)
	expect(unique).toEqual(effect.noteHashes.map((h) => h.toBigInt()))

	// Pinned to the link the S1 carries, read from the manifest and the node apart from the page, and the claim's note
	// shows, which a pinned PXE stores only under that S1.
	const b = s.manifest.bridge
	if (!b.teeRegistry || !b.teeL2Recipient) throw new Error("the experimental stack's manifest names no enclave pin")
	const rollupVersion = BigInt((await bridgeNode(s.manifest.aztecNode).getNodeInfo()).rollupVersion)
	const { teeRegistry, teeL2Recipient, hub, token, portal } = b
	const core: LinkCore = { chainId: BigInt(s.manifest.chainId), rollupVersion, teeRegistry, teeL2Recipient, hub, token, portal }
	const pxe = {
		executeUtility: async (call: unknown) => ({
			result: (await inWallet(frame, "utility", jsonStringify(call))).map((f) => Fr.fromString(f)),
		}),
	}
	expect(await discoveryPinOf(pxe as never, AztecAddress.fromStringUnsafe(token))).toEqual(discoveryPinFor(core))
	await screen.getByRole("button", { name: "Back to balances" }).last().click()
	const row = page.locator(`[data-testid="label-row"][data-label="${note.label}"]`)
	await expect(amountOf(row)).toHaveText(`${formatAmount(note.value / 2n, s.decimals)}${s.symbol}`, { timeout: 30_000 })
	// Unshield makes notes no S1 covers, so it stays closed and says why. The private withdrawal goes out through the
	// wallet's seal, as a send does, so the build no longer refuses it.
	const offers = { exits: false, privateExits: true, ragequit: true, send: true, unshield: false, requests: false }
	const unshield = row.getByRole("button", { name: "Unshield" })
	await expect(unshield).toBeDisabled()
	await expect(unshield).toHaveAccessibleDescription(pageMessageOf("UNSIGNED_OUTPUTS", offers))
	await expect(row.getByRole("button", { name: "Withdraw to Ethereum" })).not.toHaveAccessibleDescription(
		pageMessageOf("EXITS_UNAVAILABLE", offers),
	)
	// The ragequit opens, and this wallet's answer to `sealSpendRequest` stops it: no transaction, nothing sealed to the front.
	// The SDK's handler refuses a method this wallet's schema lacks before the wallet itself is asked, so the wallet's own
	// call count never sees it; the handler's lines in the wallet's log are the requests the transport carried.
	const refused = `[error] Error handling ${SPEND_SEAL_REQUEST}: Unknown wallet method: ${SPEND_SEAL_REQUEST}`
	const sealRequests = async () =>
		((await frame.getByTestId("test-wallet-log").textContent()) ?? "").split("\n").filter((line) => line === refused).length
	expect(await sealRequests(), "the page asked the wallet to seal nothing before the ragequit opened").toBe(0)
	const beforeRagequit = posts.length
	await row.getByRole("button", { name: "Leave to Ethereum (ragequit)" }).click()
	const dialog = page.getByTestId("action-dialog")
	await dialog.getByRole("radio", { name: /Your largest note/ }).check()
	await dialog.getByLabel("Payee on Ethereum").fill(privateKeyToAccount(generatePrivateKey()).address)
	await dialog.getByRole("button", { name: "Review" }).click()
	await dialog
		.getByTestId("exit-review")
		.getByRole("button", { name: /^Leave to Ethereum/ })
		.click()
	await expect(dialog).toHaveAttribute("data-state", "failed")
	await expect(dialog.getByText(pageMessageOf("SPEND_SEAL_MISSING", offers))).toBeVisible()
	expect(await sealRequests(), "the wallet received one request to seal the ragequit").toBe(1)
	expect(posts.slice(beforeRagequit).filter((p) => p.method !== "getAttestation" || p.keys.join() !== "method")).toEqual([])
	expect(await submitted(frame)).toHaveLength(1)
	await watch.clean()
})
