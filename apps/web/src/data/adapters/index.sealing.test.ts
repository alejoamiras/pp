import { type ExitCosignerFactory, parseStackManifest } from "@pp/bridge-core"
import { type SignerTransport, SignerUnreachable } from "@pp/bridge-core/policy-signer"
import { expect, onTestFinished, test, vi } from "vitest"
import type { TeePinResult } from "@pp/bridge-core/tee-pin"
import { KEY } from "../../test-utils/screened-spend"
import type { SealerSeams } from "./claim-s1"
import { loadSource } from "./index"

/** What the bridge client is handed, and the claims sealer's node, front and pin read, which the test sets. */
const rig = vi.hoisted(() => ({ cosigner: undefined as unknown, seams: {} as SealerSeams }))

// A build whose manifest names the enclave signer.
vi.mock("../../target", async () => {
	const { A20, A32, MANIFEST } = await vi.importActual<typeof import("../../build/fixtures/stack-manifest")>(
		"../../build/fixtures/stack-manifest",
	)
	const bridge = {
		...MANIFEST.bridge,
		teeRegistry: A20("1e"),
		pcr0Hash: A32("3c"),
		teeL2Recipient: A32("1d"),
		registryArgs: { admin: A32("1a"), poster: A32("1b"), birthIntake: A32("1c"), aspSigner: A20("1f"), aspWindowSec: 900 },
		signer: { url: "http://127.0.0.1:40109" },
	}
	const stack = {
		manifest: { ...MANIFEST, bridge },
		sponsoredFpc: `0x${"0".repeat(62)}77`,
		demoSender: null,
		botUrl: "http://127.0.0.1:9",
	}
	return { target: { nodeUrl: "http://127.0.0.1:8080", stack }, claimsPublishS1: true, exitsCosigned: true }
})
// `#exit-cosigner` as that build's alias picks it; unawaited, `importActual` resolves the path from vitest's mocker.
vi.mock("./exit-cosigner", async () => await vi.importActual("./exit-cosigner.policy"))
// The client's reads need a chain, so it is replaced and the co-signer it is handed kept, to call as the client would.
vi.mock("@pp/bridge-core", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core")>()),
	createBridgeClient: (a: { cosigner?: unknown }) => {
		rig.cosigner = a.cosigner
		return {}
	},
}))
vi.mock("@pp/bridge-core/settle-request", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core/settle-request")>()),
	settleRequestFor: async () => ({ checkpointNumber: 5n }),
}))
// The session chunk is the build's own: the page loads it twice at once, and vitest answers a mock's second concurrent
// load with the real module. Its claims sealer takes the test's seams.
vi.mock("./claim-s1", async (actual) => {
	const m = await actual<typeof import("./claim-s1")>()
	return { ...m, claimSealerFor: (json: never, reads: never) => m.claimSealer(parseStackManifest(json), reads, rig.seams) }
})
vi.mock("./aztec", () => ({ aztecDeps: (_node: string, deployment: unknown) => ({ deployment }), stackAztec: () => ({}) }))
vi.mock("./l1", () => ({ stackL1: () => ({ reads: {} }) }))
vi.mock("./clock", () => ({ stackClock: () => ({}) }))
vi.mock("./token", () => ({ readToken: async () => ({ decimals: 6, symbol: "T" }) }))

const word = (n: string) => `0x${n.repeat(32)}`
const address = (n: string) => `0x${n.repeat(20)}`
const NODE_INFO = {
	rollupVersion: 7,
	l1ContractAddresses: { rollupAddress: address("61"), inboxAddress: address("62"), outboxAddress: address("63") },
}
const ATTESTED = JSON.stringify({ ok: true, result: { userData: { publicKeyX: word("4a"), publicKeyY: word("4b") } } })

// The adapters' wiring only: the target, the alias, `claimSealerFor`'s outer branch and the client are set above, and
// `check:stack-build` holds which modules the sealing build bundles. Fails if the adapters collect before the page's
// signer check, send a co-signature request while the page's verdict stands, or send one anywhere but the claims
// sealer's front, where a signer gone writes the page's verdict.
test("the adapters of a build naming the enclave signer check it before a collect, and co-sign through the claims sealer's front", async () => {
	const asked: string[] = []
	let pin: TeePinResult = { ok: false, refusal: "CODE_MISMATCH" }
	const front: SignerTransport = async (payload) => {
		const { method } = JSON.parse(payload) as { method: string }
		asked.push(method)
		if (method === "cosignSettle") throw new SignerUnreachable()
		return ATTESTED
	}
	rig.seams = {
		node: { getNodeInfo: async () => NODE_INFO } as never,
		signer: front,
		readPin: async () => pin,
	}
	// A co-signer built off the front would go out over fetch: none may leave the test.
	vi.stubGlobal("fetch", () => Promise.reject(new TypeError("no request leaves this test")))
	onTestFinished(() => void vi.unstubAllGlobals())
	const source = await loadSource()
	const collect = source.exits.settle({} as never, {} as never, { handoff: () => {} })
	await expect(collect).rejects.toMatchObject({ name: "BridgeFailure", code: "SIGNER_UNTRUSTED" })
	const cosign = () => (rig.cosigner as ExitCosignerFactory)({} as never).cosignTicket({} as never, {} as never)
	await expect(cosign()).rejects.toMatchObject({ name: "BridgeFailure", code: "SIGNER_UNTRUSTED" })
	expect(asked).toEqual(["getAttestation"])
	pin = KEY
	await source.signer?.check()
	await expect(cosign()).rejects.toBeInstanceOf(SignerUnreachable)
	expect([asked, source.signer?.verdict()]).toEqual([
		["getAttestation", "getAttestation", "cosignSettle"],
		{ kind: "unreachable", code: "SIGNER_UNREACHABLE" },
	])
})
