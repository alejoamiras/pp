// asp <deployment file> --owner <address> [--owner <address>] [--rehearse-fork <url>]
// asp <deployment file> --any-depositor [--owner <address>]… [--dry-run --previous <loopback url>] [--rehearse-fork <url>]
// Runs the own pool's mock ASP on the file's loopback port until SIGINT or SIGTERM: it approves the
// deposits of the owners named, each the file's canary owner or its demo owner, and with
// --any-depositor everyone else's within the file's mockAsp bounds; it posts each grown set's root
// with the postman key and serves reads only. --dry-run plans that restart against the ASP running at
// --previous, posting nothing and claiming no port.
import type { AnyDepositorPolicy } from "@pp/pp-env/sepolia"
import { verifiedCheckout } from "@pp/pp-env/verified-checkout"
import { claimRows, releaseNamed } from "@pp/run-isolation/ports"
import { type Address, getAddress, isAddress, isAddressEqual } from "viem"
import { l1AddressOf } from "../accounts"
import { GuardError, readKeys } from "../guards"
import { firstLine } from "../errors"
import { remember } from "../redact"
import { RUN_KEYS } from "../keys"
import { isLoopbackUrl, SEPOLIA } from "../network"
import type { TestnetDeployment } from "../schema"
import { assertOwnPool } from "./context"
import { cliArgs, guarded, logLine, main, report, sendLogPath } from "./common"
import { sendRpcOf } from "./wallet"

const SERVICE = "pp-testnet-asp"
const OPTIONS = {
	owner: { type: "string", multiple: true },
	"any-depositor": { type: "boolean" },
	"dry-run": { type: "boolean" },
	previous: { type: "string" },
} as const

type Pool = Required<Pick<TestnetDeployment, "expected" | "pool">>
type Depositors = { owners: [Address, ...Address[]]; anyDepositor?: undefined } | { owners: Address[]; anyDepositor: AnyDepositorPolicy }

/**
 * The run's flags, checked before the file is read.
 * @returns the running ASP's URL for a dry run, else undefined
 */
function flagsOf(v: { "any-depositor"?: boolean; "dry-run"?: boolean; previous?: string }): string | undefined {
	if (v["dry-run"] && !v["any-depositor"]) throw new GuardError("argv", "--dry-run plans an --any-depositor run: pass --any-depositor")
	if (v["dry-run"] && v.previous === undefined)
		throw new GuardError("argv", "--dry-run needs --previous <the running ASP's loopback URL>")
	if (!v["dry-run"] && v.previous !== undefined) throw new GuardError("argv", "--previous is read by --dry-run alone")
	if (v.previous !== undefined && !isLoopbackUrl(v.previous))
		throw new GuardError("argv", `--previous must be an http URL on loopback, not ${v.previous}`)
	return v.previous
}

/** Every `--owner`, checksummed; each must be one of the file's owners, since the ASP approves whatever they deposit. */
function ownersOf(given: readonly unknown[], e: Pool["expected"], allowNone: boolean): Address[] {
	const owners = given.filter((o): o is Address => typeof o === "string" && isAddress(o))
	if ((owners.length === 0 && !allowNone) || owners.length !== given.length)
		throw new GuardError("argv", "--owner <address> is required, once per owner")
	const allowed = e.demoOwner ? [e.canaryOwner, e.demoOwner] : [e.canaryOwner]
	const stray = owners.find((o) => !allowed.some((a) => isAddressEqual(o, a)))
	if (stray) throw new GuardError("account", `--owner ${stray} is neither the file's canary owner nor its demo owner`)
	return owners.map((o) => getAddress(o))
}

/** Owners alone, or with --any-depositor everyone within the file's `mockAsp` bounds, which no flag overrides. */
function depositorsOf(d: TestnetDeployment & Pool, given: readonly unknown[], anyDepositor: boolean): Depositors {
	if (!anyDepositor) return { owners: ownersOf(given, d.expected, false) as [Address, ...Address[]] }
	const m = d.mockAsp
	if (!m) throw new GuardError("file", "--any-depositor needs the file's mockAsp block, which bounds what others may deposit")
	const owners = ownersOf(given, d.expected, true)
	const { maxValue, valueCap, labelCap, postWindowSec } = m
	return { owners, anyDepositor: { asset: d.pool.asset, maxValue, valueCap, labelCap, postWindowMs: postWindowSec * 1000 } }
}

/** The policy as report fields; owners mode keeps the fields it always reported. */
const policyFields = (p: Depositors): Record<string, string | bigint | number> =>
	p.anyDepositor
		? { owners: p.owners.join(","), anyDepositor: "true", maxValue: p.anyDepositor.maxValue, valueCap: p.anyDepositor.valueCap }
		: { owners: p.owners.join(",") }

await main(async () => {
	const { file, mode, values } = cliArgs(process.argv.slice(2), OPTIONS)
	if (mode.kind === "rehearse") throw new GuardError("argv", "the local stack brings its own ASP; asp runs live or on a Sepolia fork")
	const previous = flagsOf(values)
	const { d } = await guarded(file, mode, ["expected", "pool"], false)
	assertOwnPool(d)
	const depositors = depositorsOf(d, values.owner ?? [], values["any-depositor"] === true)
	const { accessRouter, aspRegistry, poolVault, entrypoint, deployBlock } = d.pool
	if (!accessRouter) throw new GuardError("file", "the pool section names no access router")
	const keys = readKeys(RUN_KEYS.asp, mode, { env: process.env }, l1AddressOf)
	const postmanKey = keys.ASP_POSTMAN_KEY as `0x${string}`
	const postman = l1AddressOf(postmanKey)
	if (d.expected.aspPostman !== undefined && !isAddressEqual(postman, d.expected.aspPostman))
		throw new GuardError("account", `the postman key is for ${postman}, the file expects ${d.expected.aspPostman}`)
	// Past the guards, which a refusal must not need the checkout for. The Sepolia entry evaluates the fetched
	// SDKs as it loads, in this process that holds the postman key, so the checkout is verified first.
	await verifiedCheckout()
	const { planMockAsp, startMockAsp } = await import("@pp/pp-env/sepolia")
	const inputs = {
		rpcUrl: d.network.l1Rpc,
		sendRpcUrl: sendRpcOf(d),
		chainId: SEPOLIA as typeof SEPOLIA,
		postmanKey,
		onSecret: (value: `0x${string}`) => remember([value]),
		deployment: { accessRouter, aspRegistry, pool: poolVault, entrypoint, deployBlock },
		log: (line: string) => logLine(firstLine(line)),
		...depositors,
	}
	if (previous !== undefined) {
		const plan = await planMockAsp({ ...inputs, previous })
		report("asp-dry-run", { ...policyFields(depositors), previous, ...plan })
		return 0
	}
	const port = d.network.aspPort as number
	const runId = `pp-testnet-asp-${d.target}-${process.pid}`
	// reapDeadHolder relies on the recorded pid being the listener: startMockAsp serves the port in this process.
	await claimRows(runId, { [SERVICE]: port }, process.pid, { reapDeadHolder: true })
	const stop = new AbortController()
	for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort())
	try {
		const asp = await startMockAsp({ ...inputs, journalPath: sendLogPath(d, "asp", mode), port })
		report("asp-ready", { url: asp.url, ...policyFields(depositors), postman, approved: asp.approved().length })
		if (!stop.signal.aborted) await new Promise((resolve) => stop.signal.addEventListener("abort", resolve, { once: true }))
		await asp.stop()
		report("asp-stopped", { approved: asp.approved().length, scanned: asp.scanned() })
	} finally {
		if (!(await releaseNamed([{ port, service: SERVICE, owner: runId }])))
			logLine(`port row ${port} (${runId}) was not released; remove it from the registry by hand`)
	}
	return 0
})
