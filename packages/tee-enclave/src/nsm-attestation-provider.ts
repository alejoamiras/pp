// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/nsm_attestation_provider.ts.
// Changed: file name, imports and formatting; empty output and a failed write of user_data are refused; the doc says
// how the helper reads user_data.

import type { AttestationProvider } from "./attestation-provider"

import { spawn } from "node:child_process"

const NSM_ATTEST_BIN = process.env.NSM_ATTEST_BIN ?? "/usr/bin/nsm-attest"

/**
 * Attestation provider: shells out to the Rust helper that talks /dev/nsm via aws-nitro-enclaves-nsm-api and prints the
 * COSE_Sign1 document on stdout. The helper reads user_data as raw bytes on stdin. Rejects when the helper fails, when
 * user_data could not be written to it, or when it prints nothing.
 */
export class NsmAttestationProvider implements AttestationProvider {
	constructor(private readonly bin: string = NSM_ATTEST_BIN) {}

	attest(userData: Buffer): Promise<Buffer> {
		return new Promise((resolve, reject) => {
			const proc = spawn(this.bin, [], { stdio: ["pipe", "pipe", "pipe"] })
			const chunks: Buffer[] = []
			const errChunks: Buffer[] = []
			let inputError: NodeJS.ErrnoException | undefined
			proc.stdout.on("data", (c: Buffer) => chunks.push(c))
			proc.stderr.on("data", (c: Buffer) => errChunks.push(c))
			proc.on("error", reject)
			proc.on("close", (code) => {
				if (code !== 0) {
					reject(new Error(`nsm-attest exited ${code}: ${Buffer.concat(errChunks).toString("utf8")}`))
					return
				}
				const document = Buffer.concat(chunks)
				if (inputError) reject(new Error(`nsm-attest did not take user_data: ${inputError.code ?? inputError.message}`))
				else if (document.length === 0) reject(new Error("nsm-attest printed no document"))
				else resolve(document)
			})
			// Kept for the close handler: a helper that exits unread can break the pipe, and its exit status comes first.
			proc.stdin.on("error", (err: NodeJS.ErrnoException) => {
				inputError = err
			})
			proc.stdin.write(userData)
			proc.stdin.end()
		})
	}
}
