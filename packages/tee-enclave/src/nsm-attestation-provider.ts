// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/nsm_attestation_provider.ts.
// Changed: file name, imports and formatting; empty output is refused; a broken stdin pipe is left to the exit status;
// the doc says how the helper reads user_data.

import type { AttestationProvider } from "./attestation-provider"

import { spawn } from "node:child_process"

const NSM_ATTEST_BIN = process.env.NSM_ATTEST_BIN ?? "/usr/bin/nsm-attest"

/**
 * Attestation provider: shells out to the Rust helper that talks /dev/nsm via aws-nitro-enclaves-nsm-api and prints the
 * COSE_Sign1 document on stdout. The helper reads user_data as raw bytes on stdin. Rejects when the helper fails or
 * prints nothing.
 */
export class NsmAttestationProvider implements AttestationProvider {
	constructor(private readonly bin: string = NSM_ATTEST_BIN) {}

	attest(userData: Buffer): Promise<Buffer> {
		return new Promise((resolve, reject) => {
			const proc = spawn(this.bin, [], { stdio: ["pipe", "pipe", "pipe"] })
			const chunks: Buffer[] = []
			const errChunks: Buffer[] = []
			proc.stdout.on("data", (c: Buffer) => chunks.push(c))
			proc.stderr.on("data", (c: Buffer) => errChunks.push(c))
			proc.on("error", reject)
			proc.on("close", (code) => {
				if (code !== 0) {
					reject(new Error(`nsm-attest exited ${code}: ${Buffer.concat(errChunks).toString("utf8")}`))
					return
				}
				const document = Buffer.concat(chunks)
				if (document.length === 0) reject(new Error("nsm-attest printed no document"))
				else resolve(document)
			})
			// A helper that exits unread breaks the pipe; its exit status and output decide the outcome.
			proc.stdin.on("error", () => {})
			proc.stdin.write(userData)
			proc.stdin.end()
		})
	}
}
