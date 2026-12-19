#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, deployer/bash/tee/build_enclave.sh.
# Changed: the whole build runs inside the pinned builder image (enclave/builder/Dockerfile) with a dockerd of its
# own on a fresh volume, so neither the host's Docker nor any cache reaches the result; the tool pins live in that
# image; the build context is exported from git with normalised modes; no S3 or registry step.
#
# usage: scripts/enclave/build-enclave.sh [--dirty] [--save-image] OUTPUT_DIR
#   --dirty       build the working tree (tracked files and untracked, unignored ones) instead of a clean HEAD
#   --save-image  also write the enclave image to OUTPUT_DIR/image.tar (docker save), for diffing two builds
#
# Writes to OUTPUT_DIR (empty or new): enclave.eif, measurements.json (PCR0..2), image.id, eif-sections.json
# (sha256 per EIF section), builder.json (tool versions and the blobs hash), source.json (HEAD, dirty flag,
# `git status --porcelain`), describe-eif.json, nitro-build.json, build.log and dockerd.log. Two builds of one
# source agree on all of them but describe-eif.json, nitro-build.json, the logs, the EIF's metadata section and
# so the EIF's own sha256. Needs bash, git and a Docker daemon that may run --privileged containers.
# ENCLAVE_BUILD_PREFIX (default pp-enclave) names the builder image and the run's container and volume; the
# script removes exactly that container and volume, on success and on failure.
set -euo pipefail

# sha256 over the sorted paths and file hashes of /usr/share/nitro_enclaves/blobs in the builder image.
readonly EXPECTED_NITRO_BLOBS_SHA256=86907be390cb2d6d008a0d4aefe867795625bc23cd93b6360b510bb9b71b4c3c

fail() {
	echo "enclave build: $*" >&2
	exit 1
}

usage() {
	echo 'usage: build-enclave.sh [--dirty] [--save-image] OUTPUT_DIR' >&2
	exit 2
}

expect() { [[ $2 == "$3" ]] || fail "$1: got '$2', expected '$3'"; }

# ---------- host side: build the builder image, run the build inside it ----------

outer() {
	local flags=() output_dir=
	while (($#)); do
		case $1 in
		--dirty | --save-image) flags+=("$1") ;;
		-*) usage ;;
		*)
			[[ -z $output_dir ]] || usage
			output_dir=$1
			;;
		esac
		shift
	done
	[[ -n $output_dir ]] || usage

	local repo common_dir
	repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
	common_dir=$(cd "$repo" && cd "$(git rev-parse --git-common-dir)" && pwd -P)
	mkdir -p "$output_dir"
	output_dir=$(cd "$output_dir" && pwd -P)
	[[ -z $(ls -A "$output_dir") ]] || fail "$output_dir is not empty"

	local prefix=${ENCLAVE_BUILD_PREFIX:-pp-enclave}
	local run_id
	run_id=$(date -u +%Y%m%dT%H%M%S)-$$
	builder_image=$prefix-builder
	container=$prefix-run-$run_id
	volume=$prefix-dockerd-$run_id

	# The repository and, for a linked worktree, its common git directory are mounted read-only at their own
	# paths, so git inside the builder resolves the worktree's gitdir link.
	local mounts=(-v "$repo:$repo:ro" -v "$output_dir:/out")
	[[ $common_dir == "$repo"/* ]] || mounts+=(-v "$common_dir:$common_dir:ro")

	docker build --quiet --tag "$builder_image" --file "$repo/enclave/builder/Dockerfile" "$repo/enclave/builder" >/dev/null

	trap 'docker rm -f "$container" >/dev/null 2>&1 || true; docker volume rm "$volume" >/dev/null 2>&1 || true' EXIT
	trap 'exit 143' TERM
	trap 'exit 130' INT
	docker volume create "$volume" >/dev/null
	# In the background so a TERM or INT reaches the traps above while the build runs.
	docker run --rm --privileged --name "$container" -v "$volume:/var/lib/docker" "${mounts[@]}" -w "$repo" \
		"$builder_image" bash "$repo/scripts/enclave/build-enclave.sh" --inside "${flags[@]}" &
	wait $!
	echo "Built $output_dir/enclave.eif with PCR0 $(jq -r .PCR0 "$output_dir/measurements.json")"
}

# ---------- builder side ----------

start_dockerd() {
	# cgroup v2: move this container's processes out of the root group so its controllers can be delegated to
	# the containers dockerd starts (as docker:dind does).
	if [[ -f /sys/fs/cgroup/cgroup.controllers ]]; then
		mkdir -p /sys/fs/cgroup/init
		xargs -rn1 </sys/fs/cgroup/cgroup.procs >/sys/fs/cgroup/init/cgroup.procs || true
		sed -e 's/ / +/g' -e 's/^/+/' </sys/fs/cgroup/cgroup.controllers >/sys/fs/cgroup/cgroup.subtree_control
	fi
	dockerd --log-level=warn >/out/dockerd.log 2>&1 &
	local _
	for _ in $(seq 120); do
		docker info >/dev/null 2>&1 && return 0
		sleep 1
	done
	fail 'dockerd did not start; see dockerd.log'
}

check_builder() {
	expect 'host' "$(uname -s)/$(uname -m)" 'Linux/x86_64'
	local docker_version buildx_output buildx_version nitro_output nitro_version blobs_sha256
	docker_version=$(docker version --format '{{.Server.Version}}')
	buildx_output=$(docker buildx version)
	[[ $buildx_output =~ v[0-9]+\.[0-9]+\.[0-9]+ ]] || fail 'cannot read buildx version'
	buildx_version=${BASH_REMATCH[0]}
	nitro_output=$(nitro-cli --version)
	[[ $nitro_output =~ [0-9]+\.[0-9]+\.[0-9]+ ]] || fail 'cannot read Nitro CLI version'
	nitro_version=${BASH_REMATCH[0]}
	local blobs=/usr/share/nitro_enclaves/blobs
	blobs_sha256=$(find "$blobs" -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
	expect 'Docker Engine' "$docker_version" "$EXPECTED_DOCKER_VERSION"
	expect 'buildx' "$buildx_version" "$EXPECTED_BUILDX_VERSION"
	expect 'Nitro CLI' "$nitro_version" "$EXPECTED_NITRO_CLI_VERSION"
	expect 'Nitro blobs' "$blobs_sha256" "$EXPECTED_NITRO_BLOBS_SHA256"

	docker buildx create --name enclave --driver docker-container --driver-opt "image=$BUILDKIT_IMAGE" \
		--bootstrap --use >/dev/null
	local buildkit_output buildkit_version
	buildkit_output=$(docker buildx inspect enclave)
	[[ $buildkit_output =~ Build[Kk]it([[:space:]]+version)?:[[:space:]]*v?([0-9]+\.[0-9]+\.[0-9]+) ]] ||
		fail 'cannot read BuildKit version'
	buildkit_version=${BASH_REMATCH[2]}
	expect 'BuildKit' "$buildkit_version" "$EXPECTED_BUILDKIT_VERSION"

	jq -n -S \
		--arg dockerEngine "$docker_version" --arg buildx "$buildx_version" \
		--arg buildkit "$buildkit_version" --arg buildkitImage "$BUILDKIT_IMAGE" \
		--arg nitroCli "$nitro_version" --arg nitroBlobsSha256 "$blobs_sha256" \
		--arg kernel "$(uname -r)" \
		'{dockerEngine: $dockerEngine, buildx: $buildx, buildkit: $buildkit, buildkitImage: $buildkitImage,
		  nitroCli: $nitroCli, nitroBlobsSha256: $nitroBlobsSha256, hostKernel: $kernel}' >/out/builder.json
}

# The context is git's view of the tree, never the checkout's leftovers (node_modules, build output), with every
# mode set from the executable bit alone: a checkout's umask would otherwise reach the image's layers.
export_context() {
	local dirty=$1 dest=$2 status
	status=$(git status --porcelain --untracked-files=all)
	if ((dirty)); then
		git ls-files -z --cached --others --exclude-standard |
			while IFS= read -r -d '' path; do
				[[ -e $path || -L $path ]] && printf '%s\0' "$path"
			done |
			tar --null --no-recursion -T - -cf - | tar -xf - -C "$dest"
	else
		[[ -z $status ]] || fail 'source tree must be clean and committed (or pass --dirty)'
		git archive --format=tar HEAD | tar -xf - -C "$dest"
	fi
	find "$dest" -type d -exec chmod 0755 {} +
	find "$dest" -type f -perm /0111 -exec chmod 0755 {} +
	find "$dest" -type f ! -perm /0111 -exec chmod 0644 {} +

	jq -n -S --arg commit "$(git rev-parse HEAD)" --argjson dirty "$dirty" --arg status "$status" \
		'{commit: $commit, dirty: ($dirty == 1), status: ($status | split("\n") | map(select(. != "")))}' \
		>/out/source.json
}

build_image() {
	local context=$1 tag=$2
	docker buildx build --builder enclave --platform linux/amd64 \
		--output type=docker,rewrite-timestamp=true --no-cache --pull --progress plain \
		--file "$context/enclave/Dockerfile" --iidfile /out/image.id --tag "$tag" \
		--build-arg SOURCE_DATE_EPOCH=0 "$context" >/out/build.log 2>&1 ||
		fail "image build failed; see build.log: $(tail -n 5 /out/build.log)"
}

build_eif() {
	local tag=$1
	nitro-cli build-enclave --docker-uri "$tag" --output-file /out/enclave.eif >/out/nitro-build.json
	nitro-cli describe-eif --eif-path /out/enclave.eif >/out/describe-eif.json
	jq -S -e '.Measurements | {PCR0, PCR1, PCR2} |
		select(all(.[]; type == "string" and test("^[0-9A-Fa-f]{96}$")))' /out/describe-eif.json >/out/measurements.json ||
		fail 'Nitro CLI returned no valid PCR0/1/2'
	eif_sections /out/enclave.eif >/out/eif-sections.json
}

# The EIF's sections with the sha256 of each one's data. Two builds of one source never share the file's
# sha256: nitro-cli's metadata section carries the build time, the image's tag time and dockerd's size
# accounting. Every other section (kernel, cmdline, both ramdisks) must match. EIF v4 layout, big-endian:
# section count at byte 26, section offsets from byte 28; each section is type (u16), flags (u16), size (u64),
# then its data.
eif_sections() {
	local eif=$1 count i offset type size sha256
	local -a names=(invalid kernel cmdline ramdisk signature metadata)
	read_be() { od -An -t "u$1" --endian=big -j "$2" -N "$1" "$eif" | tr -d ' '; }
	count=$(read_be 2 26)
	for ((i = 0; i < count; i++)); do
		offset=$(read_be 8 $((28 + 8 * i)))
		type=$(read_be 2 "$offset")
		size=$(read_be 8 $((offset + 4)))
		sha256=$(dd if="$eif" bs=4M iflag=skip_bytes,count_bytes skip=$((offset + 12)) count="$size" status=none |
			sha256sum | cut -d' ' -f1)
		jq -n -c --argjson index "$i" --arg type "${names[type]:-$type}" --argjson size "$size" --arg sha256 "$sha256" \
			'{index: $index, type: $type, size: $size, sha256: $sha256}'
	done | jq -s -S .
}

inner() {
	local dirty=0 save=0
	while (($#)); do
		case $1 in
		--dirty) dirty=1 ;;
		--save-image) save=1 ;;
		*) usage ;;
		esac
		shift
	done
	# Files written into the bind-mounted output belong to the directory's owner, not to the builder's root.
	trap 'chown -R "$(stat -c %u:%g /out)" /out' EXIT
	# Command-line config: the mounts belong to another uid, and the read-only repository takes no index lock.
	export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*' GIT_OPTIONAL_LOCKS=0
	export NITRO_CLI_ARTIFACTS=/work/nitro-artifacts
	mkdir -p /work/context "$NITRO_CLI_ARTIFACTS"

	start_dockerd
	check_builder
	export_context "$dirty" /work/context
	local tag=enclave:build
	build_image /work/context "$tag"
	build_eif "$tag"
	if ((save)); then
		docker save --output /out/image.tar "$tag"
	fi
}

if [[ ${1:-} == --inside ]]; then
	shift
	inner "$@"
else
	outer "$@"
fi
