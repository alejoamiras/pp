/**
 * Writes the pins `.github/actions/setup-aztec` installs one Aztec version from:
 *
 *   bun scripts/ci-cd/aztec-toolchain-pins.ts <version>
 *
 * It reads the release's `versions` file and npm lockfile from Aztec's install host, takes each release
 * archive's SHA-256 from the bytes it downloads and requires it to equal the digest GitHub publishes for
 * that asset, and fills every lockfile entry that carries no integrity from the npm registry. It runs
 * nothing it downloads. The result goes to `.github/actions/setup-aztec/pins/<version>/`.
 */
import { spawnSync } from "node:child_process"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export const ROOT = join(import.meta.dir, "../..")
export const ACTION = join(ROOT, ".github/actions/setup-aztec")

const INSTALL_HOST = "https://install.aztec-labs.com"
const REGISTRY = "https://registry.npmjs.org/"

export type Archive = { name: string; version: string; url: string; sha256: string; members: string[] }
export type Toolchain = { version: string; node: string; archives: Archive[]; scripts: string[] }

/** The only packages whose install scripts setup-aztec runs: the aztec node loads bcrypto's native
 *  build, which only its install script (`node-gyp rebuild`) compiles. */
const SCRIPTS = ["bcrypto"]
type LockEntry = { version?: string; resolved?: string; integrity?: string }
type Lock = { packages: Record<string, LockEntry> }

/** Where each tool's linux x86_64 release lives, and the members setup-aztec unpacks from it. */
const RELEASES = {
	noir: (v: string) => ({
		repo: "noir-lang/noir",
		tag: `v${v}`,
		asset: "noir-x86_64-unknown-linux-gnu.tar.gz",
		members: ["./nargo", "./noir-profiler"],
	}),
	foundry: (v: string) => ({
		repo: "foundry-rs/foundry",
		tag: `v${v}`,
		asset: `foundry_v${v}_linux_amd64.tar.gz`,
		members: ["forge", "cast", "anvil", "chisel"],
	}),
}

async function get(url: string): Promise<Response> {
	const res = await fetch(url, { redirect: "follow" })
	if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
	return res
}

/** The `tool: version` lines of a release's `versions` file. */
export function parseVersions(text: string): { noir: string; foundry: string; node: string } {
	const found: Record<string, string> = {}
	for (const line of text.split("\n")) {
		const m = /^(\w+): (\S+)$/.exec(line.trim())
		if (m) found[m[1]!] = m[2]!
	}
	const { noir, foundry, node } = found
	if (!noir || !foundry || !node) throw new Error(`the versions file names no noir, foundry or node: ${JSON.stringify(found)}`)
	return { noir, foundry, node }
}

async function sha256Of(url: string): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256")
	for await (const chunk of (await get(url)).body!) hasher.update(chunk)
	return hasher.digest("hex")
}

async function archive(name: keyof typeof RELEASES, version: string): Promise<Archive> {
	const { repo, tag, asset, members } = RELEASES[name](version)
	const release = (await (await get(`https://api.github.com/repos/${repo}/releases/tags/${tag}`)).json()) as {
		assets: { name: string; digest?: string; browser_download_url: string }[]
	}
	const published = release.assets.find((a) => a.name === asset)
	if (!published?.digest?.startsWith("sha256:")) throw new Error(`${repo} ${tag} publishes no sha256 digest for ${asset}`)
	const sha256 = await sha256Of(published.browser_download_url)
	if (`sha256:${sha256}` !== published.digest) throw new Error(`${asset}: downloaded ${sha256}, GitHub publishes ${published.digest}`)
	return { name, version, url: published.browser_download_url, sha256, members }
}

/** The release's own package.json and lockfile, from its packages.tar.gz. */
async function releaseLock(version: string): Promise<{ manifest: string; lock: Lock }> {
	const dir = mkdtempSync(join(tmpdir(), "aztec-pins-"))
	try {
		const tarball = join(dir, "packages.tar.gz")
		writeFileSync(tarball, new Uint8Array(await (await get(`${INSTALL_HOST}/${version}/packages.tar.gz`)).arrayBuffer()))
		const tar = spawnSync("tar", ["-xzf", tarball, "-C", dir, "package.json", "package-lock.json"], { encoding: "utf8" })
		if (tar.status !== 0) throw new Error(`packages.tar.gz: ${tar.stderr}`)
		// A member the archive names as a link would read another file of this machine.
		const member = (name: string) => {
			if (!lstatSync(join(dir, name)).isFile()) throw new Error(`packages.tar.gz: ${name} is not a regular file`)
			return readFileSync(join(dir, name), "utf8")
		}
		return { manifest: member("package.json"), lock: JSON.parse(member("package-lock.json")) }
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

/** Fills each entry that has no integrity with the registry's, for the very tarball the entry resolves. */
async function fillIntegrity(lock: Lock): Promise<string[]> {
	const filled: string[] = []
	for (const [key, entry] of Object.entries(lock.packages)) {
		if (key === "" || entry.integrity) continue
		const name = key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length)
		const { dist } = (await (await get(`${REGISTRY}${name}/${entry.version}`)).json()) as {
			dist: { tarball: string; integrity?: string }
		}
		if (dist.tarball !== entry.resolved)
			throw new Error(`${key}: the registry serves ${dist.tarball}, the lock resolves ${entry.resolved}`)
		if (!dist.integrity?.startsWith("sha512-")) throw new Error(`${key}: the registry publishes no sha512 integrity`)
		entry.integrity = dist.integrity
		filled.push(`${name}@${entry.version}`)
	}
	return filled
}

async function main(version: string | undefined): Promise<void> {
	if (!version || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version))
		throw new Error("usage: bun scripts/ci-cd/aztec-toolchain-pins.ts <version>")
	const versions = parseVersions(await (await get(`${INSTALL_HOST}/${version}/versions`)).text())
	const toolchain: Toolchain = {
		version,
		node: versions.node,
		archives: [await archive("noir", versions.noir), await archive("foundry", versions.foundry)],
		scripts: SCRIPTS,
	}
	const { manifest, lock } = await releaseLock(version)
	const filled = await fillIntegrity(lock)
	const out = join(ACTION, "pins", version)
	mkdirSync(out, { recursive: true })
	writeFileSync(join(out, "toolchain.json"), `${JSON.stringify(toolchain, null, "\t")}\n`)
	writeFileSync(join(out, "package.json"), manifest)
	writeFileSync(join(out, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`)
	const check = spawnSync("bash", [join(ACTION, "check-lock.sh"), join(out, "package-lock.json")], { stdio: "inherit" })
	if (check.status !== 0) throw new Error("the written lockfile fails check-lock.sh")
	console.log(
		`wrote ${out}: noir ${versions.noir}, foundry ${versions.foundry}, node ${versions.node}; integrity filled for ${filled.length}`,
	)
}

if (import.meta.main) await main(process.argv[2])
