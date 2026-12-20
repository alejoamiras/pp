import { EventEmitter } from "node:events"
import { PassThrough, Writable } from "node:stream"

import { beforeEach, describe, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({ next: undefined as (() => unknown) | undefined }))

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>()
	const spawn = ((...args: Parameters<typeof actual.spawn>) => fake.next?.() ?? actual.spawn(...args)) as typeof actual.spawn
	return { ...actual, default: { ...actual, spawn }, spawn }
})

const { NsmAttestationProvider } = await import("./nsm-attestation-provider")

/** A helper that prints `stdout` and exits `code`, after its stdin takes the write or fails it with EPIPE. */
function helper(stdout: string, stdinFails: boolean, code = 0) {
	const proc = Object.assign(new EventEmitter(), {
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		stdin: new Writable({
			write: (_chunk, _encoding, done) => done(stdinFails ? Object.assign(new Error("write EPIPE"), { code: "EPIPE" }) : null),
		}),
	})
	proc.stdin.on("finish", () => proc.emit("close", code))
	proc.stdin.on("error", () => setImmediate(() => proc.emit("close", code)))
	if (stdout) proc.stdout.write(stdout)
	return proc
}

const attest = () => new NsmAttestationProvider("nsm-attest").attest(Buffer.from("user-data"))

describe("the NSM attestation provider", () => {
	beforeEach(() => {
		fake.next = undefined
	})

	it("writes the user data to the helper and returns what it prints", async () => {
		const userData = Buffer.from("user-data")
		expect((await new NsmAttestationProvider("cat").attest(userData)).equals(userData)).toBe(true)
	})

	it("refuses a helper that exits 0 having printed nothing", async () => {
		fake.next = () => helper("", false)
		await expect(attest()).rejects.toThrow("no document")
	})

	it("refuses a document from a helper whose user data could not be written", async () => {
		fake.next = () => helper("document", true)
		await expect(attest()).rejects.toThrow("did not take user_data: EPIPE")
	})

	it("reports a failed helper's exit before a failed write of the user data", async () => {
		fake.next = () => helper("", true, 3)
		await expect(attest()).rejects.toThrow("nsm-attest exited 3")
	})
})
