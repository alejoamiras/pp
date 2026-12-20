import { describe, expect, test } from "vitest"
import { type CliDeps, type CliStack, parseArgs, runCli } from "./cli.ts"

function harness(start: CliDeps["startStack"]) {
	const lines: string[] = []
	let fire: (signal: string) => void = () => {}
	const deps: CliDeps = {
		startStack: start,
		newRunId: () => "stack-1-test",
		env: {},
		log: (l) => lines.push(l),
		error: (l) => lines.push(l),
		onSignal: (h) => {
			fire = h
		},
	}
	return { deps, lines, signal: (s: string) => fire(s) }
}

const fakeStack = (stopped: string[]): CliStack => ({
	manifestPath: "/runs/stack-1-test/manifest.json",
	manifest: { l1Rpc: "http://127.0.0.1:1", aztecNode: "http://127.0.0.1:2" },
	seeded: { user: "0x000000000000000000000000000000000000000d", sender: "0x000000000000000000000000000000000000000c" },
	pool: { clientConfig: { circuitsDir: "/checkout/ppv2/packages/circuits/build" } },
	stop: async () => {
		stopped.push("stop")
	},
})

describe("demo CLI", () => {
	test("auto-approval is on unless --no-auto-approve, and a repeated flag means what it says once", () => {
		expect([
			parseArgs(["demo"]),
			parseArgs(["demo", "--no-auto-approve", "--keep"]),
			parseArgs(["demo", "--keep", "--keep", "--no-auto-approve", "--no-auto-approve"]),
		]).toEqual([
			{ keep: false, autoApprove: true },
			{ keep: true, autoApprove: false },
			{ keep: true, autoApprove: false },
		])
	})

	test("the experimental generation needs --experimental with a loopback page origin, and only then is asked for", async () => {
		const origin = "http://localhost:5173"
		expect(parseArgs(["demo", "--keep", "--experimental", "--page-origin", origin])).toEqual({
			keep: true,
			autoApprove: true,
			experimental: { pageOrigin: origin },
		})
		expect(parseArgs(["demo", "--experimental", "--page-origin", "http://127.0.0.1:4173"])?.experimental).toEqual({
			pageOrigin: "http://127.0.0.1:4173",
		})
		for (const args of [
			["demo", "--experimental"],
			["demo", "--page-origin", origin],
			["demo", "--experimental", "--page-origin"],
			["demo", "--experimental", "--page-origin", "https://localhost:5173"],
			["demo", "--experimental", "--page-origin", "http://example.org:5173"],
			["demo", "--experimental", "--page-origin", "http://localhost"],
			["demo", "--experimental", "--page-origin", "http://localhost:5173/"],
			["demo", "--experimental", "--page-origin", "http://localhost:0"],
			["demo", "--experimental", "--page-origin", "http://localhost:99999"],
			["demo", "--experimental", "--page-origin", "http://localhost:80"],
			["demo", "--experimental", "--page-origin", "http://localhost:05173"],
			["demo", "--experimental", "--page-origin", origin, "--page-origin", origin],
			["demo", "--experimental", "--experimental", "--page-origin", origin],
		])
			expect(parseArgs(args), args.join(" ")).toBeUndefined()
		const asked: unknown[] = []
		const h = harness(async (o) => {
			asked.push(o)
			throw new Error("stop here")
		})
		await runCli(["demo"], h.deps)
		await runCli(["demo", "--experimental", "--page-origin", origin], h.deps)
		expect(asked.map((o) => Object.keys(o as object).sort())).toEqual([
			["autoApprove", "onStep", "runId", "signal"],
			["autoApprove", "experimental", "onStep", "runId", "signal"],
		])
		expect((asked[1] as { experimental: unknown }).experimental).toEqual({ pageOrigin: origin })
	})

	test("bad arguments and set attach variables exit 2 before anything starts", async () => {
		const h = harness(() => Promise.reject(new Error("must not start")))
		expect(await runCli(["demo", "--kep"], h.deps)).toBe(2)
		expect(await runCli([], h.deps)).toBe(2)
		expect(await runCli(["demo"], { ...h.deps, env: { SANDBOX_L1_RPC: "http://127.0.0.1:8545" } })).toBe(2)
		expect(h.lines.at(-1)).toContain("unset SANDBOX_L1_RPC SANDBOX_NODE_URL")
	})

	test("a failed boot exits 1; a boot stopped by a signal exits 130", async () => {
		expect(await runCli(["demo"], harness(() => Promise.reject(new Error("forge failed"))).deps)).toBe(1)
		const h = harness(async ({ signal }) => {
			h.signal("SIGINT")
			h.signal("SIGTERM")
			expect(signal.aborted).toBe(true)
			throw signal.reason
		})
		expect(await runCli(["demo"], h.deps)).toBe(130)
		expect(h.lines.filter((l) => l.includes("stopping once the current step returns"))).toHaveLength(2)
	})

	test("without --keep it prints the ready lines, tears down and exits 0", async () => {
		const stopped: string[] = []
		const h = harness(async ({ onStep }) => {
			onStep({ step: "network", seconds: 40.51 })
			return fakeStack(stopped)
		})
		expect(await runCli(["demo"], h.deps)).toBe(0)
		expect(stopped).toEqual(["stop"])
		expect(h.lines[0]).toBe(`[stack] run stack-1-test pid ${process.pid}`)
		expect(h.lines).toContain("[stack] network up in 40.5 s")
		expect(h.lines.some((l) => l.endsWith("PP_STACK_MANIFEST=/runs/stack-1-test/manifest.json"))).toBe(true)
		expect(h.lines.some((l) => l.includes("pool user 0x000000000000000000000000000000000000000d"))).toBe(true)
		expect(h.lines.at(-1)).toBe("SANDBOX_L1_RPC=http://127.0.0.1:1 SANDBOX_NODE_URL=http://127.0.0.1:2")
	})

	test("prints the pool checkout's circuits directory before the ready line", async () => {
		const h = harness(async () => fakeStack([]))
		expect(await runCli(["demo"], h.deps)).toBe(0)
		const circuits = h.lines.indexOf("[stack] circuits /checkout/ppv2/packages/circuits/build")
		expect(circuits).toBeGreaterThan(-1)
		expect(circuits).toBeLessThan(h.lines.findIndex((l) => l.includes("PP_STACK_MANIFEST=")))
	})

	test("with --keep it holds until a signal, then tears down and exits 130", async () => {
		const stopped: string[] = []
		const h = harness(async () => fakeStack(stopped))
		const run = runCli(["demo", "--keep"], h.deps)
		await Bun.sleep(10)
		expect(stopped).toEqual([])
		h.signal("SIGHUP")
		expect(await run).toBe(130)
		expect(stopped).toEqual(["stop"])
	})
})
