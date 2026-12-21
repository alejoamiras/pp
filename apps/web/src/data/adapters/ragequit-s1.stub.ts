/** What every build whose manifest names no enclave signer bundles: its ragequit goes out through the exits adapter. */
import type { StackManifestJson } from "../../build/target"
import type { AztecPort } from "../ports"
import type { RagequitDeps } from "./ragequit-s1"

export function ragequitS1For(_json: StackManifestJson, _d: RagequitDeps): AztecPort["ragequit"] | undefined {
	return undefined
}
