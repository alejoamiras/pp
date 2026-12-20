#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, deployer/bash/tee/build_enclave.sh.
# Changed: the whole build runs inside the pinned builder image (enclave/builder/Dockerfile) with a dockerd of its
# own on a fresh volume, so neither the host's Docker nor any cache reaches the result; the tool pins live in that
# image; the build context is exported from git with normalised modes; no S3 or registry step.
#
# usage: scripts/enclave/build-enclave.sh [--dirty] [--save-image] [--check] OUTPUT_DIR
#        scripts/enclave/build-enclave.sh --measure EIF [--check] OUTPUT_DIR
#   --dirty       build the working tree (tracked files and untracked, unignored ones) instead of a clean HEAD
#   --save-image  also write the enclave image to OUTPUT_DIR/image.tar (docker save), for diffing two builds
#   --check       fail unless the measured PCR0..2 equal enclave/measurements.json and, for a build, the image's
#                 package store equals enclave/closure.txt
#   --measure     build nothing: measure an existing EIF with the builder's nitro-cli (measurements.json,
#                 eif-sections.json, describe-eif.json, builder.json)
#
# Writes to OUTPUT_DIR (empty or new): enclave.eif, measurements.json (PCR0..2), closure.txt, image.id, eif-sections.json
# (sha256 per EIF section), builder.json (tool versions and the blobs hash), source.json (HEAD, dirty flag,
# `git status --porcelain`), describe-eif.json, nitro-build.json, build.log and dockerd.log. Two builds of one
# source agree on all of them but describe-eif.json, nitro-build.json, the logs, the EIF's metadata section and
# so the EIF's own sha256. Needs bash, git, jq and a Docker daemon that may run --privileged containers.
# ENCLAVE_BUILD_PREFIX (default pp-enclave) names the builder image and the run's container and volume; the
# script removes exactly that container and volume, on success and on failure.
set -euo pipefail

# sha256 over the sorted paths and file hashes of /usr/share/nitro_enclaves/blobs in the builder image.
readonly EXPECTED_NITRO_BLOBS_SHA256=86907be390cb2d6d008a0d4aefe867795625bc23cd93b6360b510bb9b71b4c3c

# A text match (grep -E) on a package's own .js, .mjs or .cjs files for network modules, fetch and WebSocket. A
# heuristic, not a boundary: a computed specifier, a Bun API or a minified form can open a socket without matching.
readonly NET_PATTERN=$'node:(net|http|https|http2|tls|dgram)|(require\\(|from )["\'](net|http|https|http2|tls|dgram|ws)["\']|\\bfetch\\(|new WebSocket\\('

fail() {
	echo "enclave build: $*" >&2
	exit 1
}

usage() {
	echo 'usage: build-enclave.sh [--dirty] [--save-image] [--check] OUTPUT_DIR' >&2
	echo '       build-enclave.sh --measure EIF [--check] OUTPUT_DIR' >&2
	exit 2
}

expect() { [[ $2 == "$3" ]] || fail "$1: got '$2', expected '$3'"; }

# ---------- host side: build the builder image, run the build inside it ----------

outer() {
	local flags=() output_dir='' check=0 eif=''
	while (($#)); do
		case $1 in
		--dirty | --save-image) flags+=("$1") ;;
		--check) check=1 ;;
		--measure)
			[[ $# -ge 2 ]] || usage
			eif=$(cd "$(dirname "$2")" && pwd -P)/$(basename "$2")
			[[ -f $eif ]] || fail "$2 is not a file"
			shift
			;;
		-*) usage ;;
		*)
			[[ -z $output_dir ]] || usage
			output_dir=$1
			;;
		esac
		shift
	done
	[[ -n $output_dir ]] || usage
	[[ -z $eif || ${#flags[@]} -eq 0 ]] || usage

	local repo common_dir
	repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
	common_dir=$(cd "$repo" && cd "$(git rev-parse --git-common-dir)" && pwd -P)
	mkdir -p "$output_dir"
	output_dir=$(cd "$output_dir" && pwd -P)
	[[ -z $(ls -A "$output_dir") ]] || fail "$output_dir is not empty"

	local prefix=${ENCLAVE_BUILD_PREFIX:-pp-enclave}
	local run_id
	run_id=$(date -u +%Y%m%dT%H%M%S)-$$
	container=$prefix-run-$run_id
	volume=$prefix-dockerd-$run_id

	# The repository and, for a linked worktree, its common git directory are mounted read-only at their own
	# paths, so git inside the builder resolves the worktree's gitdir link.
	local mounts=(-v "$repo:$repo:ro" -v "$output_dir:/out")
	[[ $common_dir == "$repo"/* ]] || mounts+=(-v "$common_dir:$common_dir:ro")
	[[ -z $eif ]] || mounts+=(-v "$eif:/in/enclave.eif:ro")

	# The run uses the image id this build printed, never the tag, which a concurrent run may move.
	local builder_id
	builder_id=$(docker build --quiet --tag "$prefix-builder" --file "$repo/enclave/builder/Dockerfile" "$repo/enclave/builder")

	# The trap alone removes the container (no --rm, which would race it), then the volume the container held.
	trap 'docker rm -f "$container" >/dev/null 2>&1 || true; docker volume rm "$volume" >/dev/null 2>&1 || true' EXIT
	trap 'exit 143' TERM
	trap 'exit 130' INT
	# In the background so a TERM or INT reaches the traps above while the build runs.
	if [[ -n $eif ]]; then
		# Reading an EIF needs no dockerd, so no privilege and no volume.
		docker run --name "$container" "${mounts[@]}" -w "$repo" \
			"$builder_id" bash "$repo/scripts/enclave/build-enclave.sh" --inside --measure &
	else
		docker volume create "$volume" >/dev/null
		docker run --privileged --name "$container" -v "$volume:/var/lib/docker" "${mounts[@]}" -w "$repo" \
			"$builder_id" bash "$repo/scripts/enclave/build-enclave.sh" --inside "${flags[@]}" &
	fi
	wait $!
	local pcr0
	pcr0=$(jq -r -e .PCR0 "$output_dir/measurements.json")
	echo "Measured ${eif:-$output_dir/enclave.eif}: PCR0 $pcr0"
	((check == 0)) || check_measurements "$output_dir/measurements.json" "$repo/enclave/measurements.json"
	if ((check)) && [[ -z $eif ]]; then check_closure "$output_dir/closure.txt" "$repo/enclave/closure.txt"; fi
}

# The image's package store against the committed list: a package added, removed, bumped or newly marked fails.
check_closure() {
	local built=$1 committed=$2
	[[ -s $built ]] || fail "$built is missing or empty"
	diff -u "$committed" "$built" >&2 ||
		fail "the image's package store differs from enclave/closure.txt (above: committed, then built)"
	echo "enclave: the package store matches enclave/closure.txt"
}

# The PCRs a build or an EIF gave against the committed ones: a change to anything the image holds moves PCR0,
# and the commit that makes it records the new values. jq reads each file whole and must find exactly one value,
# so an empty, padded or doubled file fails instead of comparing equal.
check_measurements() {
	local measured=$1 committed=$2 got want
	got=$(jq -S -e -s 'select(length == 1) | .[0] |
		select(keys == ["PCR0", "PCR1", "PCR2"] and all(.[]; type == "string" and test("\\A[0-9a-f]{96}\\z")))' "$measured") ||
		fail "$measured does not hold exactly PCR0..2 as 96 hex digits"
	want=$(jq -S -e -s 'select(length == 1) | .[0]' "$committed") || fail "$committed is not one JSON value"
	[[ $got == "$want" ]] || {
		diff <(echo "$want") <(echo "$got") >&2 || true
		fail "the measured PCRs differ from enclave/measurements.json (above: committed, then measured)"
	}
	echo "enclave: 3 PCRs match enclave/measurements.json"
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

# nitro-cli and its blobs: the kernel, init and nsm.ko every EIF embeds, so a different set moves PCR0.
check_nitro() {
	expect 'host' "$(uname -s)/$(uname -m)" 'Linux/x86_64'
	local nitro_output
	nitro_output=$(nitro-cli --version)
	[[ $nitro_output =~ [0-9]+\.[0-9]+\.[0-9]+ ]] || fail 'cannot read Nitro CLI version'
	nitro_version=${BASH_REMATCH[0]}
	local blobs=/usr/share/nitro_enclaves/blobs
	blobs_sha256=$(find "$blobs" -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
	expect 'Nitro CLI' "$nitro_version" "$EXPECTED_NITRO_CLI_VERSION"
	expect 'Nitro blobs' "$blobs_sha256" "$EXPECTED_NITRO_BLOBS_SHA256"
	jq -n -S --arg nitroCli "$nitro_version" --arg nitroBlobsSha256 "$blobs_sha256" --arg kernel "$(uname -r)" \
		'{nitroCli: $nitroCli, nitroBlobsSha256: $nitroBlobsSha256, hostKernel: $kernel}' >/out/builder.json
}

check_builder() {
	check_nitro
	local docker_version buildx_output buildx_version
	docker_version=$(docker version --format '{{.Server.Version}}')
	buildx_output=$(docker buildx version)
	[[ $buildx_output =~ v[0-9]+\.[0-9]+\.[0-9]+ ]] || fail 'cannot read buildx version'
	buildx_version=${BASH_REMATCH[0]}
	expect 'Docker Engine' "$docker_version" "$EXPECTED_DOCKER_VERSION"
	expect 'buildx' "$buildx_version" "$EXPECTED_BUILDX_VERSION"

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
				if [[ -e $path || -L $path ]]; then printf '%s\0' "$path"; fi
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
	measure_eif /out/enclave.eif
}

# The image's package store: a header, then each directory under /app/node_modules/.bun, sorted bytewise, with a
# tab and its marks: `net` when the package's own files match NET_PATTERN, `loaded` when the load trace TRACE
# gives it the verdict code. grep -r follows no symlink, so a package's links to its dependencies are not read as
# its files.
list_closure() {
	local tag=$1 trace=$2
	cat <<HEADER
# The enclave image's package store: each directory under /app/node_modules/.bun, sorted bytewise, then a tab and
# its marks. Written by scripts/enclave/build-enclave.sh, whose --check fails when a build's store differs from
# this file. The mark net names a package whose own .js, .mjs or .cjs files match this extended regular expression, a
# heuristic rather than a boundary:
# $NET_PATTERN
# The mark loaded names a package that enclave/load-trace.txt gives the verdict code. It is copied from that recorded
# trace, not measured by this build, so --check compares it with the trace and not with what the image loads.
HEADER
	docker run --rm --network none --entrypoint sh "$tag" -c '
		set -eu
		cd /app/node_modules/.bun
		for d in *@*; do
			if grep -rqE --include="*.js" --include="*.mjs" --include="*.cjs" -e "$1" "$d/node_modules"; then m=net; else m=; fi
			printf "%s\t%s\n" "$d" "$m"
		done' _ "$NET_PATTERN" |
		awk -F '\t' -v OFS='\t' 'NR == FNR { if ($0 !~ /^#/ && $2 == "code") code[$1] = 1; next }
			{ m = $2; if ($1 in code) m = m (m == "" ? "" : ",") "loaded"; print $1, m }' "$trace" - |
		LC_ALL=C sort
}

measure_eif() {
	local eif=$1
	nitro-cli describe-eif --eif-path "$eif" >/out/describe-eif.json
	jq -S -e '.Measurements | {PCR0, PCR1, PCR2} |
		select(all(.[]; type == "string" and test("^[0-9A-Fa-f]{96}$")))' /out/describe-eif.json >/out/measurements.json ||
		fail 'Nitro CLI returned no valid PCR0/1/2'
	eif_sections "$eif" >/out/eif-sections.json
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
	local dirty=0 save=0 measure=0
	while (($#)); do
		case $1 in
		--dirty) dirty=1 ;;
		--save-image) save=1 ;;
		--measure) measure=1 ;;
		*) usage ;;
		esac
		shift
	done
	# Files written into the bind-mounted output belong to the directory's owner, not to the builder's root.
	trap 'chown -R "$(stat -c %u:%g /out)" /out' EXIT
	if ((measure)); then
		check_nitro
		measure_eif /in/enclave.eif
		return
	fi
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
	list_closure "$tag" /work/context/enclave/load-trace.txt >/out/closure.txt
	if ((save)); then
		docker save --output /out/image.tar "$tag"
	fi
}

# Sourced, the script defines its functions and its shell options and runs nothing.
[[ ${BASH_SOURCE[0]} == "$0" ]] || return 0
if [[ ${1:-} == --inside ]]; then
	shift
	inner "$@"
else
	outer "$@"
fi
