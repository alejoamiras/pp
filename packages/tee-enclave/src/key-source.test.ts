import { beforeEach, describe, expect, it, vi } from "vitest"

const queued = vi.hoisted(() => ({ next: undefined as Buffer | undefined, size: undefined as number | undefined }))

vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>()
	const randomBytes = (size: number) => {
		if (queued.next === undefined) return actual.randomBytes(size)
		const out = queued.next
		queued.next = undefined
		queued.size = size
		return out
	}
	return { ...actual, default: { ...actual, randomBytes }, randomBytes }
})

const { createEnclaveKeyMaterial } = await import("./worker-data")

const STUB_ATTESTATION_PROVIDER = { attest: (userData: Buffer) => Promise.resolve(userData) }

describe("the enclave signing key", () => {
	beforeEach(() => {
		queued.next = undefined
		queued.size = undefined
	})

	it("is drawn from node:crypto", async () => {
		const drawn = Buffer.alloc(32, 0x07)
		queued.next = drawn
		const { signingKey } = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER)
		expect(queued.size).toBe(32)
		expect(signingKey.toBuffer().equals(drawn)).toBe(true)
	})
})
