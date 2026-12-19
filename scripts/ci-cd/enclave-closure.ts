/**
 * The only bridge-spec files the policy's sources may load, so the only code outside the two packages an enclave
 * image holds: the wire hashes a settle is checked against, and what they import. Each new file widens the enclave's
 * code, so it joins this list in its own change, and the Dockerfile copies each one by name.
 */
export const SPEC_FILES = [
	"packages/bridge-spec/src/aztec/da.ts",
	"packages/bridge-spec/src/aztec/link.ts",
	"packages/bridge-spec/src/aztec/register-signer.ts",
	"packages/bridge-spec/src/aztec/validity.ts",
	"packages/bridge-spec/src/cosign.ts",
	"packages/bridge-spec/src/encode.ts",
	"packages/bridge-spec/src/fields.ts",
	"packages/bridge-spec/src/tags.ts",
]
