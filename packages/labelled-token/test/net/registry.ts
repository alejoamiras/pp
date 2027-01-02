/** The ASP root registry on a live network, posted by the suite itself, and the label trees it posts. */
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import { type L2Base, localAspArgs } from "@pp/bridge-core/sandbox"
import { aspRootRegistryArtifact } from "@pp/bridge-core/asp-registry-artifact"
import { aspLeaf, buildLeanImt, registryPath, registryRoot } from "@pp/bridge-spec"
import { type Device, deployOpts, sendOpts } from "./token"

/** The `LabelPath` argument of a checked spend. */
export interface PathArg {
	index: number
	depth: number
	siblings: bigint[]
}

export interface Tree {
	root: bigint
	/** `label`'s path to the registry root over this tree. */
	path(label: bigint): PathArg
}

/** A LeanIMT of `labels` built by @pp/bridge-spec, posted as the pool tree, so every spend checks a TS path in the circuit. */
export function tree(labels: bigint[]): Tree {
	const imt = buildLeanImt(labels.map(aspLeaf))
	return {
		root: imt.root,
		path: (label) => {
			const i = labels.indexOf(label)
			if (i < 0) throw new Error(`label ${label.toString(16)} is not in this tree`)
			const p = registryPath(imt.path(i))
			return { index: p.index, depth: p.depth, siblings: [...p.siblings] }
		},
	}
}

export interface Registry {
	address: AztecAddress
	/**
	 * Posts `pool`, observed at the latest block. The post lands in a later block, so its
	 * `root_time` precedes every anchor that sees it. With `keep`, the post names the last posted root
	 * as the one to keep as its prior, as the bot does for a post that drops no leaf; otherwise it
	 * retires every earlier root. Returns the `root_time` posted.
	 */
	post(pool: bigint, keep?: boolean): Promise<bigint>
}

/** Deploys a registry with `d` as its admin and poster. */
export async function deployRegistry(d: Device, node: L2Base["node"]): Promise<Registry> {
	const { contract } = await Contract.deploy(d.wallet, aspRootRegistryArtifact, [d.from, d.from, ...localAspArgs()]).send(
		deployOpts(d) as never,
	)
	let sequence = 0n
	let last = 0n
	return {
		address: contract.address,
		async post(pool, keep = false) {
			const head = await node.getBlockData("latest")
			if (!head) throw new Error("the node has no latest block")
			sequence += 1n
			const rootTime = head.header.globalVariables.timestamp
			// The sequence doubles as the L1 block, which must rise whenever the time does. The token
			// reads no list length, so any length the registry accepts will do.
			await contract.methods.post_root(sequence, pool, sequence, rootTime, 1, keep ? last : 0n).send(sendOpts(d) as never)
			last = registryRoot(pool)
			return rootTime
		},
	}
}
