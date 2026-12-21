// Stands in for `cli.ts run` in the handle's tests. Modes: "ok" answers like the bot; "stubborn" does too but
// ignores SIGTERM and leaves a SIGTERM-proof grandchild in its group; "die" exits before ready; "claims <port>"
// registers that port as `cli.ts` registers its server, then dies on SIGTERM without releasing it; "signs" answers
// like "ok", then writes a signed line that does not parse and signs two observations with the config's `asp` key, the
// first before the registry's first post (sequence 0), and one more once its stdin closes.
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { registerHostPorts } from "@pp/bridge-core/sandbox"
import { aspLeaf, buildLeanImt, combineRoots } from "@pp/bridge-spec"
import { line, signedEvent } from "../src/protocol"
import { RecordSigner, type SignedRecord, signerConfig } from "../src/record-signer"

const mode = process.argv[2]
if (mode === "die") process.exit(3)
// It signs once more when its stdin closes, so it outlives the SIGTERM that comes with the close.
if (mode === "signs") process.on("SIGTERM", () => {})
if (mode === "stubborn") {
	process.on("SIGTERM", () => {})
	spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" })
}
const config = JSON.parse(process.env.PP_BOT_CONFIG ?? "{}")
const port = mode === "claims" ? Number(process.argv[3]) : 1
if (mode === "claims") await registerHostPorts(config.runId, "asp-bot", { http: port }, process.pid)
process.stdout.write("a stray dependency print\n")
process.stdout.write(
	line({ event: "ready", url: `http://127.0.0.1:${port}`, port, poster: "0x0b", birthIntake: "0x0c", runId: config.runId }),
)
const signs = (r: SignedRecord) => process.stdout.write(line(signedEvent(r)))
const settings = { ...config.asp, registry: config.registry, inclusionMarginSec: config.inclusionMarginSec }
const signer = mode === "signs" ? new RecordSigner(signerConfig(settings), signs) : undefined
const T0 = 1_800_000_000n
const sign = (labels: bigint[], at: bigint, sequence: bigint) => {
	const pool = labels.map(aspLeaf)
	const e = { number: at, hash: `0x${"11".repeat(32)}` as const, timestamp: at - 24n }
	return signer?.observe({ aztecTime: at, sequence, e, pool, poolRoot: buildLeanImt(pool).root, birth: [] }, 0n)
}
if (signer) {
	process.stdout.write(line({ event: "signed", record: { version: 1 } }))
	await sign([1n], T0, 0n)
	await sign([1n, 2n], T0 + 1n, 1n)
}
const stdin = createInterface({ input: process.stdin })
stdin.on("close", async () => {
	if (!signer) return
	await sign([1n, 2n, 3n], T0 + 2n, 2n)
	process.exit(0)
})
stdin.on("line", (text) => {
	const { id } = JSON.parse(text)
	const reply =
		id % 2 === 1
			? {
					ok: true,
					record: {
						sequence: "5",
						root: combineRoots(11n, 0n).toString(),
						poolRoot: "11",
						birthRoot: "0",
						l1Block: "30",
						rootTime: "1150",
						priorRoot: combineRoots(10n, 0n).toString(),
						poolSize: "2",
						birthSize: "0",
					},
				}
			: { ok: false, reason: "no_newer_block" }
	process.stdout.write(line({ event: "post-now", id, ...reply }))
})
setInterval(() => {}, 1000)
