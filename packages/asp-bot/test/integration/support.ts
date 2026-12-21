import { createServer } from "node:http"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract, getContractInstanceFromInstantiationParams } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { PublicKeys } from "@aztec-labs/aztec.js/keys"
import { TxStatus } from "@aztec-labs/aztec.js/tx"
import { aspRootRegistryArtifact } from "@pp/bridge-core/asp-registry-artifact"
import { type L2Base, localAspArgs } from "@pp/bridge-core/sandbox"
import type { Hex } from "@pp/label-paths"
import { claimPort, releaseNamed } from "@pp/run-isolation/ports"
import { localBotAccounts } from "../../src/index"

export type RpcCall = { method: string; params?: unknown[] }

/**
 * A loopback JSON-RPC pass-through to `upstream`, on a port claimed under `runId`, that keeps every call's
 * method and params in order. `close` stops it and releases the row.
 */
export async function recordRpc(runId: string, upstream: string): Promise<{ url: string; calls: RpcCall[]; close(): Promise<void> }> {
	const calls: RpcCall[] = []
	const service = "rpc-recorder"
	const port = await claimPort(runId, service)
	const server = createServer((req, res) => {
		void (async () => {
			const chunks: Buffer[] = []
			for await (const chunk of req) chunks.push(chunk as Buffer)
			const body = Buffer.concat(chunks).toString()
			try {
				const parsed = JSON.parse(body) as RpcCall | RpcCall[]
				for (const { method, params } of Array.isArray(parsed) ? parsed : [parsed]) calls.push({ method, params })
				const up = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body })
				res.writeHead(up.status, { "content-type": "application/json" }).end(await up.text())
			} catch (e) {
				res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: String(e) }))
			}
		})()
	})
	const release = () => releaseNamed([{ port, service, owner: runId }])
	try {
		await new Promise<void>((ok, fail) => {
			server.once("error", fail)
			server.listen(port, "127.0.0.1", () => ok())
		})
	} catch (e) {
		await release()
		throw e
	}
	return {
		url: `http://127.0.0.1:${port}`,
		calls,
		async close() {
			server.closeAllConnections()
			await new Promise<void>((ok) => server.close(() => ok()))
			if (!(await release())) throw new Error(`the port registry stayed locked; ${port} is still listed for ${runId}`)
		},
	}
}

async function labelAdmin(aspApiUrl: string, route: "approve-label" | "revoke-label", label: bigint): Promise<void> {
	const res = await fetch(`${aspApiUrl}/admin/${route}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ label: `0x${label.toString(16)}` }),
	})
	if (!res.ok) throw new Error(`${route} ${label}: ${res.status} ${await res.text()}`)
}

/** The mock ASP publishes the grown root to the L1 ASPRegistry before it answers. */
export const approve = (aspApiUrl: string, label: bigint) => labelAdmin(aspApiUrl, "approve-label", label)

/** Publishes the shrunken root to L1 before it answers; a leaf must remain, since L1 refuses root 0. */
export const revoke = (aspApiUrl: string, label: bigint) => labelAdmin(aspApiUrl, "revoke-label", label)

/** A fresh registry whose poster and birth intake are the bot's accounts for `stackRunId`. */
export async function deployRegistry(base: L2Base, stackRunId: string): Promise<Hex> {
	const accounts = await localBotAccounts(stackRunId)
	const roles = [base.relayer, AztecAddress.fromStringUnsafe(accounts.poster), AztecAddress.fromStringUnsafe(accounts.birthIntake)]
	const args = [...roles, ...localAspArgs()]
	const salt = Fr.random()
	const instance = await getContractInstanceFromInstantiationParams(aspRootRegistryArtifact, {
		constructorArgs: args,
		salt,
		publicKeys: PublicKeys.default(),
		deployer: AztecAddress.ZERO,
		constructorArtifact: "constructor",
	})
	await Contract.deploy(base.wallet, aspRootRegistryArtifact, args, "constructor", { salt, universalDeploy: true } as never).send({
		...base.relayerOpts,
		wait: { waitForStatus: TxStatus.CHECKPOINTED, timeout: 300 },
	} as never)
	if (!(await base.node.getContract(instance.address))) throw new Error("registry is not at its derived address")
	return instance.address.toString() as Hex
}
