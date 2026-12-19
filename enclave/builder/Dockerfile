# The enclave builder: one image holding every tool that shapes the EIF, so the host's Docker never enters
# the result. scripts/enclave/build-enclave.sh runs it --privileged with its own dockerd on a fresh volume.
#
# Amazon Linux 2023 because nitro-cli ships for it: AWS's own RPMs carry nitro-cli and the blobs (kernel,
# init, nsm.ko, linuxkit) that every EIF embeds. The base digest fixes the release, and RELEASEVER locks dnf
# to that release's repository, so each NEVRA below resolves to one package. Docker, buildx and BuildKit are
# the upstream releases, not AL2023's packages: BuildKit's rewrite-timestamp needs a newer engine than AL ships.
#
# Rotating any pin changes PCR0 (blobs) or may change the image (Docker, buildx, BuildKit): build twice and
# compare before adopting it.
FROM amazonlinux:2023.12.20261204.0@sha256:386e13524bda53c8d004bb94298afa46ed683b5af2ffbda75f73912de14d6fb9

ARG RELEASEVER=2023.12.20261204
# report_instanceid: AL's dnf otherwise sends the host's EC2 instance identity with each repository request.
RUN dnf install -y --releasever="${RELEASEVER}" --setopt=install_weak_deps=False \
      --setopt=amazonlinux.report_instanceid=0 \
      findutils-1:4.8.0-2.amzn2023.0.2 \
      git-core-2.50.1-1.amzn2023.0.2 \
      gzip-1.12-1.amzn2023.0.1 \
      iptables-nft-1.8.8-3.amzn2023.0.2 \
      jq-1.8.1-60.amzn2023 \
      tar-2:1.34-1.amzn2023.0.4 \
    && dnf clean all && rm -rf /var/cache/dnf

# nitro-cli 1.5.0 and its blobs, from AL2023's content-addressed blobstore (the path is the file's sha256).
# Installed without dependencies or scriptlets: the RPM requires AL's docker and systemd, which this image
# replaces or lacks, and its scriptlets only set up the device group, udev rule and log file of a host that
# runs enclaves. build-enclave needs the log file alone.
RUN set -eu; mkdir /tmp/rpms; cd /tmp/rpms; \
    base=https://cdn.amazonlinux.com/al2023/blobstore; \
    cli=aws-nitro-enclaves-cli-1.5.0-0.amzn2023.x86_64.rpm; \
    devel=aws-nitro-enclaves-cli-devel-1.5.0-0.amzn2023.x86_64.rpm; \
    curl -fsS --proto '=https' -o "$cli" "$base/33378eb0b12428ac4f76819f4ab533f564a6bbc2618ab95777fce8973c487a4a/$cli"; \
    curl -fsS --proto '=https' -o "$devel" "$base/1f9cc92c696df144cb9883cb195b1ce5e4d95e850124bd8cdd9f73ed4bc8d07f/$devel"; \
    printf '%s\n' \
      "33378eb0b12428ac4f76819f4ab533f564a6bbc2618ab95777fce8973c487a4a  $cli" \
      "1f9cc92c696df144cb9883cb195b1ce5e4d95e850124bd8cdd9f73ed4bc8d07f  $devel" \
      | sha256sum -c --strict -; \
    rpm --import /etc/pki/rpm-gpg/RPM-GPG-KEY-amazon-linux-2023; \
    rpm -K "$cli" "$devel"; \
    rpm -i --nodeps --noscripts "$cli" "$devel"; \
    cd /; rm -rf /tmp/rpms; \
    mkdir -p /var/log/nitro_enclaves; touch /var/log/nitro_enclaves/nitro_enclaves.log

# Docker Engine 29.8.2 (static: dockerd, containerd, runc, docker CLI). download.docker.com publishes no
# checksum for static archives; this sha256 is the archive as fetched on 2026-12-19.
RUN set -eu; cd /tmp; \
    curl -fsS --proto '=https' -o docker.tgz https://download.docker.com/linux/static/stable/x86_64/docker-29.8.2.tgz; \
    echo '995d1ef289677f74fd58d8d2c35727b6a4ee389c69db8638a3e42d0487aa5b0f  docker.tgz' | sha256sum -c --strict -; \
    tar -xzf docker.tgz --strip-components=1 -C /usr/local/bin; \
    rm docker.tgz

# buildx v0.36.1; the sha256 is the release's checksums.txt entry.
RUN set -eu; mkdir -p /usr/local/lib/docker/cli-plugins; cd /usr/local/lib/docker/cli-plugins; \
    curl -fsSL --proto '=https' -o docker-buildx https://github.com/docker/buildx/releases/download/v0.36.1/buildx-v0.36.1.linux-amd64; \
    echo '48af8a397ebd60178778bf63611dbcebe5f5e7a9be90eb9147b24b9587455778  docker-buildx' | sha256sum -c --strict -; \
    chmod 755 docker-buildx

# BuildKit runs as buildx's docker-container driver from this image, pulled by digest inside the builder.
ENV BUILDKIT_IMAGE=moby/buildkit:v0.32.2@sha256:28a898719c18a33f4e8000685287fa36fd0dd9560c6440227d3a732d79bb41d8 \
    EXPECTED_DOCKER_VERSION=29.8.2 \
    EXPECTED_BUILDX_VERSION=v0.36.1 \
    EXPECTED_BUILDKIT_VERSION=0.32.2 \
    EXPECTED_NITRO_CLI_VERSION=1.5.0
