// Hashes through bb.js's native sync server, which Aztec starts in this process's group at import, in 1 s
// macrotasks. On SIGTERM: 500 ms of teardown, one more hash, then `stopped` and exit 0.
import { poseidon2Hash } from "@aztec-labs/foundation/crypto/sync"

let stopping = false
process.once("SIGTERM", () => {
	stopping = true
	setTimeout(() => {
		poseidon2Hash([1n, 2n])
		console.log("stopped")
		process.exit(0)
	}, 500)
})
console.log("ready")
const chunk = () => {
	if (stopping) return
	for (const end = Date.now() + 1_000; Date.now() < end; ) poseidon2Hash([1n, 1n])
	setImmediate(chunk)
}
chunk()
