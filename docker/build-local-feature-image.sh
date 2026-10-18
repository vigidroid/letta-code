#!/bin/sh
set -eu

script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
repo_root="$(CDPATH= cd -- "${script_dir}/.." && pwd)"

node_image="${LETTA_NODE_IMAGE:-public.ecr.aws/docker/library/node:22.19-bookworm-slim@sha256:cff78eb5aa1cf27dc2b6aeea9d31366415a43e9a9ea0ddec00d780b2b66fad0f}"
bun_builder_image="${LETTA_BUN_BUILDER_IMAGE:-oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4}"
python_builder_image="${LETTA_PYTHON_BUILDER_IMAGE:-public.ecr.aws/docker/library/python:3.11-slim-bookworm@sha256:0a310eeecf4e1f5a0743f9a6520c90c88d089c903ca5fd283f501e3a805f5f89}"
base_version="${LETTA_BASE_VERSION:-0.34.14}"
requested_commit="${LETTA_SOURCE_COMMIT:?Set LETTA_SOURCE_COMMIT to the verified source commit}"
source_commit="$(git -C "$repo_root" rev-parse --verify "${requested_commit}^{commit}")"
short_commit="$(printf '%s' "$source_commit" | cut -c1-8)"
image_tag="${LETTA_IMAGE_TAG:-letta-code:${base_version}-transcript-search-${short_commit}}"
platform="${LETTA_BUILD_PLATFORM:-linux/amd64}"
build_network="${LETTA_BUILD_NETWORK:-default}"
output_dir="${LETTA_OUTPUT_DIR:-${repo_root}/artifacts}"
archive_stem="$(printf '%s' "$image_tag" | tr '/:' '--')"
archive_path="${LETTA_IMAGE_ARCHIVE:-${output_dir}/${archive_stem}-${platform#*/}.tar}"

command -v docker >/dev/null
docker buildx version >/dev/null
for required_path in \
  docker/Dockerfile \
  src/backend/local/transcript-search-jieba.py \
  src/backend/local/transcript-search-tokenizer.ts \
  src/backend/local/transcript-search-sqlite-source.ts \
  src/backend/local/transcript-search-sqlite.ts
do
  git -C "$repo_root" cat-file -e "${source_commit}:${required_path}" || {
    printf 'Required feature file is absent from source commit: %s\n' "$required_path" >&2
    exit 1
  }
done
git -C "$repo_root" show "${source_commit}:docker/Dockerfile" \
  | grep -Fq 'AS source-builder' || {
    printf 'Source commit does not contain the containerized source build stage.\n' >&2
    exit 1
  }
mkdir -p "$(dirname -- "$archive_path")"
temporary_archive="${archive_path}.tmp-$$"
temporary_sha256="${archive_path}.sha256.tmp-$$"
temporary_report="${archive_path}.build.txt.tmp-$$"
trap 'rm -f "$temporary_archive" "$temporary_sha256" "$temporary_report"' EXIT HUP INT TERM

# The context contains exactly the tracked files from the requested commit.
# The official Dockerfile builds, packs, and installs the tracked local source.
git -C "$repo_root" archive --format=tar "$source_commit" \
  | docker buildx build \
      --pull=false \
      --platform "$platform" \
      --file docker/Dockerfile \
      --network "$build_network" \
      --build-arg "NODE_IMAGE=${node_image}" \
      --build-arg "BUN_BUILDER_IMAGE=${bun_builder_image}" \
      --build-arg "PYTHON_BUILDER_IMAGE=${python_builder_image}" \
      --build-arg "LETTA_CODE_VERSION=${base_version}" \
      --build-arg "LETTA_SOURCE_COMMIT=${source_commit}" \
      --tag "$image_tag" \
      --output "type=docker,dest=${temporary_archive}" \
      -

archive_sha256="$(sha256sum "$temporary_archive" | awk '{print $1}')"
printf '%s  %s\n' "$archive_sha256" "$(basename -- "$archive_path")" > "$temporary_sha256"
cat > "$temporary_report" <<EOF
image_tag=${image_tag}
platform=${platform}
source_commit=${source_commit}
base_version=${base_version}
package_source=local-git-archive
node_image=${node_image}
bun_builder_image=${bun_builder_image}
python_builder_image=${python_builder_image}
bun_version=1.3.14
jieba_version=0.42.1
archive_sha256=${archive_sha256}
EOF
mv -f "$temporary_archive" "$archive_path"
mv -f "$temporary_sha256" "${archive_path}.sha256"
mv -f "$temporary_report" "${archive_path}.build.txt"
trap - EXIT HUP INT TERM

printf 'Built %s from %s\n' "$image_tag" "$source_commit"
printf 'Archive: %s\n' "$archive_path"
printf 'SHA256: %s\n' "$archive_sha256"
