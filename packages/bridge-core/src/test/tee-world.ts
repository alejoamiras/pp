/**
 * Bridge generations on an anvil this run owns, for the TEE pin tests: the Aztec fakes, an enclave registry over the
 * mock or the real Nitro contracts, a factory and one portal, all deployed from forge's `out/`. Test support only.
 */
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { boundedHttp } from "@pp/l1-http"
import { claimPort, releaseNamed } from "@pp/run-isolation/ports"
import { type CleanupStack, killGroup, spawnOwned } from "@pp/run-isolation/process"
import { type LocalEnclave, mockAttestation } from "@pp/tee-signer"
import {
	type Abi,
	type Address,
	createPublicClient,
	createWalletClient,
	defineChain,
	encodeAbiParameters,
	type Hex,
	keccak256,
	numberToHex,
	pad,
	type PublicClient,
	toHex,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { anvilKey } from "../../scripts/sandbox/constants"
import { predictPortal } from "../portal-address"
import type { TeePinInput } from "../client/tee-pin"

const OUT = fileURLToPath(new URL("../../../../contracts/bridge/evm/out", import.meta.url))
const ROLLUP_VERSION = 4242n // FakeRollup.getVersion
const HUB: Hex = pad("0x0b0b", { size: 32 })

const ANVIL = (process.env.PATH ?? "")
	.split(delimiter)
	.map((dir) => join(dir, "anvil"))
	.find((path) => existsSync(path))

/** Whether forge's `out/` and an anvil are both here; the tests that need them skip otherwise. */
export const haveWorld = (): boolean =>
	existsSync(join(OUT, "TeeRegistry.sol", "TeeRegistry.json")) &&
	existsSync(join(OUT, "AztecFakes.sol", "FakeRollup.json")) &&
	ANVIL !== undefined

function artifact(file: string, name = file): { abi: Abi; bytecode: Hex } {
	const j = JSON.parse(readFileSync(join(OUT, `${file}.sol`, `${name}.json`), "utf8"))
	return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex }
}

/** An anvil on chain `chainId` at a claimed loopback port, with no code-size limit (the real Nitro contracts exceed it). */
export async function startAnvil(chainId: number, cleanup: CleanupStack): Promise<string> {
	const runId = `bridge-core-tee-pin-${process.pid}`
	const service = `tee-pin-anvil-${chainId}`
	const port = await claimPort(runId, service)
	const args = ["--host", "127.0.0.1", "--port", String(port), "--chain-id", String(chainId), "--disable-code-size-limit"]
	const log = join(homedir(), ".cache", "pp", "bridge-core", "logs", `${runId}-${chainId}-anvil.log`)
	const row = { port, service, owner: runId }
	// Pushed before the spawn, so the row goes even when the spawn throws; the stack pops it after the kill below.
	cleanup.push(async () => {
		await releaseNamed([row])
	})
	// `release` covers only this process dying first; the step above covers a normal teardown.
	const anvil = spawnOwned(ANVIL as string, [...args, "--silent"], log, { PATH: process.env.PATH ?? "" }, { release: [row] })
	cleanup.push(async () => {
		if (!(await killGroup(anvil))) throw new Error(`process group ${anvil.child.pid} survived SIGKILL`)
	})
	const url = `http://127.0.0.1:${port}`
	const client = createPublicClient({ transport: boundedHttp(url, { timeout: 2_000, retryCount: 0 }), ccipRead: false })
	for (let i = 0; i < 300; i++) {
		if (
			await client.getChainId().then(
				() => true,
				() => false,
			)
		)
			return url
		if (anvil.exitReason()) break
		await sleep(100)
	}
	throw new Error(`anvil on ${url} did not answer: ${anvil.exitReason() ?? "timeout"}`)
}

export type WorldOptions = {
	/** The 48-byte PCR0 the registry pins the hash of. */
	pcr0: Hex
	nitro: "mock" | "real"
	/** `stub`: a registry that is not `TeeRegistry`, for the code check. */
	registry?: "tee" | "stub"
}

export type World = {
	url: string
	pub: PublicClient
	input: Omit<TeePinInput, "l1Rpc">
	implementation: Address
	validator: Address
	certs: Address
	/** Registers `enclave` through the mock validator, its encryption point replaced by `enc` when given. */
	register(enclave: LocalEnclave, enc?: { x: Hex; y: Hex }): Promise<void>
	/** Writes `keys` straight into the registry's storage under `tee`, as a registration with a real attestation leaves them. */
	plant(tee: Address, keys: readonly [Hex, Hex, Hex, Hex]): Promise<void>
}

/** Deploys one generation on the anvil at `url`, from anvil's key 0. */
export async function deployWorld(url: string, o: WorldOptions): Promise<World> {
	const pub = createPublicClient({ transport: boundedHttp(url, { timeout: 10_000 }), pollingInterval: 50, ccipRead: false })
	const chainId = await pub.getChainId()
	const chain = defineChain({
		id: chainId,
		name: "anvil",
		nativeCurrency: { name: "E", symbol: "E", decimals: 18 },
		rpcUrls: { default: { http: [url] } },
	})
	const account = privateKeyToAccount(anvilKey(0))
	const wallet = createWalletClient({ account, chain, transport: boundedHttp(url, { timeout: 10_000 }), ccipRead: false })
	const deploy = async (file: string, args: readonly unknown[] = [], name = file): Promise<Address> => {
		const { abi, bytecode } = artifact(file, name)
		const hash = await wallet.deployContract({ abi, bytecode, args: args as never })
		const { contractAddress, status } = await pub.waitForTransactionReceipt({ hash })
		if (status !== "success" || !contractAddress) throw new Error(`deploying ${name} failed`)
		return contractAddress
	}
	const write = async (to: Address, file: string, functionName: string, args: readonly unknown[] = []) => {
		const hash = await wallet.writeContract({ address: to, abi: artifact(file).abi, functionName, args } as never)
		if ((await pub.waitForTransactionReceipt({ hash })).status !== "success") throw new Error(`${file}.${functionName} reverted`)
	}

	const inbox = await deploy("AztecFakes", [], "CapturingInbox")
	const outbox = await deploy("AztecFakes", [], "CapturingOutbox")
	const rollup = await deploy("AztecFakes", [inbox, outbox], "FakeRollup")
	const aztecRegistry = await deploy("AztecFakes", [rollup], "FakeRegistry")
	const mock = o.nitro === "mock"
	const certs = await deploy(mock ? "MockCertManager" : "CertManager")
	const validator = await deploy(mock ? "MockNitroValidator" : "NitroValidator", mock ? [] : [certs])
	if (mock) await write(validator, "MockNitroValidator", "setCertManager", [certs])
	const l2Recipient = pad(toHex("pp tee-pin test"), { size: 32 })
	const pcr0Hash = keccak256(o.pcr0)
	const registry =
		o.registry === "stub"
			? await deploy("StubTeeRegistry")
			: await deploy("TeeRegistry", [pcr0Hash, certs, validator, aztecRegistry, ROLLUP_VERSION, l2Recipient])
	const pool = await deploy("MockPoolVault")
	const factory = await deploy("PortalFactory", [aztecRegistry, HUB, pool, registry, account.address])
	const asset = await deploy("MintableERC20", ["Pin", "PIN", 18, 1000n])
	await write(factory, "PortalFactory", "createPortal", [asset])
	const implementation = (await pub.readContract({
		address: factory,
		abi: artifact("PortalFactory").abi,
		functionName: "IMPLEMENTATION",
	})) as Address
	const input: World["input"] = {
		deployment: {
			chainId,
			factory,
			portal: predictPortal(factory, implementation, asset) as Address,
			asset,
			hub: HUB,
			poolVault: pool,
		},
		endpoints: { rollup, inbox, outbox, rollupVersion: ROLLUP_VERSION },
		pin: { teeRegistry: registry, pcr0Hash, teeL2Recipient: l2Recipient },
	}

	const register = async (enclave: LocalEnclave, enc?: { x: Hex; y: Hex }) => {
		const keys = enc ? { ...enclave.keys, encPubKeyX: enc.x, encPubKeyY: enc.y } : enclave.keys
		const { attestationTbs, pcr0Start, userDataStart } = mockAttestation(keys, o.pcr0)
		const { timestamp } = await pub.getBlock({ blockTag: "latest" })
		await write(validator, "MockNitroValidator", "setRegistrationPtrs", [timestamp * 1000n, BigInt(pcr0Start), BigInt(userDataStart)])
		const { pubKeyX, pubKeyY, encPubKeyX, encPubKeyY } = keys
		await write(registry, "TeeRegistry", "registerTee", [attestationTbs, "0x", pubKeyX, pubKeyY, encPubKeyX, encPubKeyY])
	}
	const plant = async (tee: Address, keys: readonly [Hex, Hex, Hex, Hex]) => {
		// `$teeKeys` is slot 0 (forge inspect TeeRegistry storageLayout); a TEEKeys struct fills four slots from its base.
		const base = BigInt(keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [tee, 0n])))
		for (const [i, value] of keys.entries())
			await pub.request({
				method: "anvil_setStorageAt" as never,
				params: [registry, numberToHex(base + BigInt(i), { size: 32 }), value] as never,
			})
	}
	return { url, pub, input, implementation, validator, certs, register, plant }
}
