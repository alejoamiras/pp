/**
 * A claim on the experimental generation, whose claims publish an S1: the page seals the request in the browser to the
 * enclave key the generation's pin reads, the stack's enclave signer signs it through the front that admits this page's
 * origin alone, and the token publishes it in the claim's own transaction. No cheaper layer shows these: the browser's
 * CSP and CORS on the call to the front, WebCrypto's sealing, and the wallet proving `emit_validity` at the page's
 * anchor. Payer: anvil's dev accounts and the SponsoredFPC. Estimated 3 min, the stack's boot aside.
 */
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { anvilKey } from "@pp/bridge-core/sandbox"
import { bridgeNode } from "@pp/bridge-core/node-transport"
import { httpSigner, signerAddress } from "@pp/bridge-core/policy-signer"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { s1In } from "@pp/bridge-core/settle-request"
import { receiptFor } from "@pp/bridge-core/tx-effect"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import { s1Signer } from "@pp/tee-policy/s1"
import { DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { privateKeyToAccount } from "viem/accounts"
import { plainAmount } from "../../src/ui/format"
import { approvedNote, seededStack } from "../stack"
import { connectWallet, openForm, signInToPool, submitted, watchPage } from "../support"

test.use({ family: "claim-s1", cells: 1, spares: 0 })
test.skip(({ run }) => !run.experimental, "only the experimental generation runs an enclave signer a page reaches")

/** As the bridge spec measured them, with the S1's L1 reads and enclave round trip added to the claim. */
const WAIT = { mined: 45_000, claimable: 15_000, claimed: 120_000 }

// Fails if the build leaves the signer's front out of connect-src, if the page sends a claim without its S1 or with one
// the stack's signer did not sign for exactly this claim, or if the request leaves the page in the clear.
test("claims a bridged note with an S1 the page sealed to the stack's enclave signer, published in the claim's own transaction", async ({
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
	await screen.getByRole("button", { name: "Claim on Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", "claimed", { timeout: WAIT.claimed })

	// The page asked the front for the enclave's key, then sent it the request sealed, and nothing else.
	expect(posts).toEqual([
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
	await watch.clean()
})
