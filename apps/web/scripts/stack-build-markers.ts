/**
 * What each of `check-stack-build`'s builds must carry: every marker's needle in some output file of each build its
 * `in` names, and in no file of any other build. The sentinels are the positive controls of the modules a build target
 * swaps in; the keys and the mnemonic must reach no build at all.
 */
import { ANVIL_MNEMONIC, anvilKey } from "@pp/bridge-core/sandbox"
import { DEMO_SENDER_ADDRESS, DEMO_SENDER_INDEX } from "@pp/local-stack/accounts"
import { TEST_RECIPIENT_MARK } from "@pp/tee-seal"
import { DEV_ENCLAVE_ENC_POINT, DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { CLAIM_S1_SENTINEL } from "../src/data/adapters/claim-s1.ts"
import { DEMO_SENDER_SENTINEL } from "../src/data/adapters/demo-sender.ts"
import { DISCOVERY_PIN_SENTINEL } from "../src/data/adapters/discovery-pin.ts"
import { EXIT_COSIGNER_SENTINEL } from "../src/data/adapters/exit-cosigner.ts"
import { POLICY_COSIGNER_SENTINEL } from "../src/data/adapters/exit-cosigner.policy.ts"
import { RAGEQUIT_S1_SENTINEL } from "../src/data/adapters/ragequit-s1.ts"
import { SCREENED_EXIT_S1_SENTINEL } from "../src/data/adapters/screened-exit-s1.ts"
import { SCREENED_S1_SENTINEL } from "../src/data/adapters/screened-s1.ts"

/** The local stack, the same manifest naming the enclave signer, a remote stack, the testnet file, the fixture world. */
export type Kind = "local" | "sealing" | "remote" | "testnet" | "fixture"

/** One emitted file, lazy chunks and workers included, its text lower-cased. */
export type Output = { file: string; text: string }

export interface Marker {
	readonly what: string
	readonly needle: string
	/** The builds that must carry it; every other build must not. */
	readonly in: readonly Kind[]
}

/** Both builds of the local stack's manifest: with and without the enclave signer. */
const LOCAL_STACK: readonly Kind[] = ["local", "sealing"]
const SEALING: readonly Kind[] = ["sealing"]
const LOCAL_ENCLAVE: readonly Kind[] = ["local"]

export const MARKERS: readonly Marker[] = [
	{ what: "the demo sender's sentinel", needle: DEMO_SENDER_SENTINEL, in: LOCAL_STACK },
	{ what: "the demo sender's address", needle: DEMO_SENDER_ADDRESS.slice(2), in: LOCAL_STACK },
	{ what: "the demo sender's key", needle: anvilKey(DEMO_SENDER_INDEX).slice(2), in: [] },
	{ what: "the anvil mnemonic", needle: ANVIL_MNEMONIC, in: [] },
	{ what: "the local stack's exit co-signer", needle: EXIT_COSIGNER_SENTINEL, in: LOCAL_ENCLAVE },
	{ what: "the local enclave's signing key", needle: DEV_ENCLAVE_KEY.slice(2), in: LOCAL_ENCLAVE },
	{ what: "the local enclave's encryption point x", needle: DEV_ENCLAVE_ENC_POINT.x.slice(2), in: LOCAL_ENCLAVE },
	{ what: "the local enclave's encryption point y", needle: DEV_ENCLAVE_ENC_POINT.y.slice(2), in: LOCAL_ENCLAVE },
	{ what: "the enclave signer's policy co-signer", needle: POLICY_COSIGNER_SENTINEL, in: SEALING },
	{ what: "the claims S1's sealing", needle: CLAIM_S1_SENTINEL, in: SEALING },
	{ what: "the ragequit's sealing", needle: RAGEQUIT_S1_SENTINEL, in: SEALING },
	{ what: "the private send's sealing", needle: SCREENED_S1_SENTINEL, in: SEALING },
	{ what: "the private withdrawal's sealing", needle: SCREENED_EXIT_S1_SENTINEL, in: SEALING },
	{ what: "the discovery pin's policy", needle: DISCOVERY_PIN_SENTINEL, in: SEALING },
	{ what: "the test recipient's mark", needle: TEST_RECIPIENT_MARK, in: [] },
	{ what: "a beacon, which the test fence can neither block nor record", needle: "sendBeacon", in: [] },
]

/** The files of `files` whose text holds `needle`, case ignored. */
export const holding = (files: readonly Output[], needle: string): string[] =>
	files.filter((f) => f.text.includes(needle.toLowerCase())).map((f) => f.file)

/** Each way a `kind` build's `files` break `markers`: a marker it lost, or one it carries that only other builds may. */
export function markerFindings(kind: Kind, files: readonly Output[], markers: readonly Marker[] = MARKERS): string[] {
	return markers.flatMap((m) => {
		const found = holding(files, m.needle)
		if (m.in.includes(kind)) return found.length === 0 ? [`the ${kind} build lost ${m.what}`] : []
		return found.length > 0 ? [`the ${kind} build carries ${m.what}: ${found.join(", ")}`] : []
	})
}
