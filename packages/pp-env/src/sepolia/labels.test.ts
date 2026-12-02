import { expect, test } from "bun:test"
import { createLabels } from "./labels.ts"

test("hands its derived private key, and nothing else, to the secret hook once", async () => {
	const postmanKey = `0x${"42".repeat(32)}` as const
	const seen: string[] = []
	const labels = await createLabels(postmanKey, (value) => seen.push(value))
	const [secret] = seen
	expect([seen.length, /^0x[0-9a-f]{64}$/.test(secret ?? ""), secret === postmanKey, secret === labels.publicKey]).toEqual([
		1,
		true,
		false,
		false,
	])
})
