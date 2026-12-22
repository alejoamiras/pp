// verify-inputs <deployment file>
// Loads no key. Checks, in order: the deployment file and its pinned endpoints, a clean working tree
// (its line names the HEAD commit), the frozen lockfile, the forge a keyed run uses (PP_FORGE, else
// ~/.cache/pp/tools/foundry-1.7.1/forge) against pp-env's pin, and from that checked copy: FFI off, a
// forced bridge build against its pins, the own pool's pins, the pool as `deploy` holds it (the own pool's
// code on Sepolia, an operator's against its `operator` block, bindings and deploy block), the canary
// owner's balance of the pool's asset against one deposit, the L2 class ids, the file's token class
// against this tree's, and both endpoints' reads. Prints one line per check; exits 1 if any fails.
import { assertTransport, GuardError } from "../guards"
import {
	type CheckResult,
	checkBuild,
	checkCanaryFunds,
	checkClassIds,
	checkFfi,
	checkForge,
	checkLockfile,
	checkPoolOnChain,
	checkPoolPins,
	checkTokenClass,
	checkTree,
	probeL1,
	probeNode,
} from "../inputs"
import { checkedForge } from "@pp/pp-env/toolchain"
import { clientsOf, cliArgs, loadDeployment, main, report } from "./common"

await main(async () => {
	const { file, mode, rest } = cliArgs(process.argv.slice(2), {})
	if (mode.kind !== "live" || rest.length > 0)
		throw new GuardError("argv", "verify-inputs takes the deployment file alone and checks live inputs")
	const d = loadDeployment(file)
	assertTransport(d, mode, true)
	const forge = await checkedForge().catch((e: unknown) => e as Error)
	const results: CheckResult[] = [checkTree(), checkLockfile(), checkForge(forge)]
	if (results.every((r) => r.ok) && typeof forge === "string") results.push(checkFfi(forge), checkBuild(forge))
	if (d.target === "own") results.push(checkPoolPins())
	const { l1, node } = clientsOf(d)
	const pool = await checkPoolOnChain(l1, d)
	results.push(pool, await checkCanaryFunds(l1, d, pool.ok))
	results.push(await checkClassIds(), await checkTokenClass(d))
	results.push(await probeL1(l1, d), await probeNode(node() as never, d))
	for (const r of results) report("check", r)
	return results.every((r) => r.ok) ? 0 : 1
})
