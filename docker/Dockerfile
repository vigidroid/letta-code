# Use the upstream pull-through mirror and the patched Node runtime in both stages.
ARG NODE_IMAGE=mirror.gcr.io/library/node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
ARG BUN_BUILDER_IMAGE=oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
ARG PYTHON_BUILDER_IMAGE=public.ecr.aws/docker/library/python:3.11-slim-bookworm@sha256:0a310eeecf4e1f5a0743f9a6520c90c88d089c903ca5fd283f501e3a805f5f89

FROM ${BUN_BUILDER_IMAGE} AS bun-distribution

FROM ${PYTHON_BUILDER_IMAGE} AS jieba-builder

ARG JIEBA_VERSION=0.42.1
ARG JIEBA_SHA256=055ca12f62674fafed09427f176506079bc135638a14e23e25be909131928db2

RUN set -eux; \
    printf 'precedence ::ffff:0:0/96  100\n' >> /etc/gai.conf; \
    python -m pip download \
      --disable-pip-version-check \
      --no-deps \
      --no-binary=:all: \
      --index-url https://pypi.org/simple \
      --dest /tmp/jieba \
      "jieba==${JIEBA_VERSION}"; \
    printf '%s  %s\n' "${JIEBA_SHA256}" "/tmp/jieba/jieba-${JIEBA_VERSION}.tar.gz" | sha256sum -c -; \
    python -m pip install \
      --disable-pip-version-check \
      --no-deps \
      --no-compile \
      --target /install/lib/python3.11/dist-packages \
      "/tmp/jieba/jieba-${JIEBA_VERSION}.tar.gz"

FROM ${NODE_IMAGE} AS source-builder

ENV DEBIAN_FRONTEND=noninteractive \
    CI=1 \
    HUSKY=0 \
    LETTA_PYTHON=python3

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      git \
      make \
      g++ \
      python3; \
    rm -rf /var/lib/apt/lists/*

COPY --from=bun-distribution /usr/local/bin/bun /usr/local/bin/bun
COPY --from=jieba-builder /install/ /usr/local/
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx

WORKDIR /src
COPY . .

RUN printf 'precedence ::ffff:0:0/96  100\n' >> /etc/gai.conf \
    && test "$(bun --version)" = "1.3.14" \
    && bun install --frozen-lockfile
RUN bun run check:cycles --no-spinner \
    && bun run check:boundaries \
    && bun run check:exported-functions \
    && bun run check:filename-casing \
    && bun run check:file-size \
    && bun run check:module-ownership \
    && bun run runtime-graph:verify
# The feature's files follow the transcript-search* naming, so these globs
# keep covering them when files are added, renamed or split.
RUN bun x --bun @biomejs/biome@2.2.5 check \
      build.js \
      src/backend/message-search.ts \
      src/backend/local/runtime-config.ts \
      src/backend/local/transcript-search*.ts \
    && python3 -m py_compile src/backend/local/transcript-search-jieba.py \
    && sh -n docker/build-local-feature-image.sh
RUN bun test \
      src/backend/message-search.test.ts \
      src/backend/local/transcript-search*.test.ts \
      --timeout 120000
RUN set -eux; \
    bun run build; \
    test -s letta.js; \
    test -s letta.js.map; \
    test -s scripts/transcript-search-jieba.py; \
    mkdir -p /tmp/package; \
    npm pack --ignore-scripts --pack-destination /tmp/package; \
    mv /tmp/package/letta-ai-letta-code-*.tgz /tmp/letta-code.tgz; \
    tar -tzf /tmp/letta-code.tgz | grep -qx 'package/letta.js'; \
    tar -tzf /tmp/letta-code.tgz | grep -qx 'package/scripts/transcript-search-jieba.py'

FROM ${NODE_IMAGE}

ARG LETTA_CODE_VERSION=0.34.61
ARG LETTA_SOURCE_COMMIT

ENV DISABLE_AUTOUPDATER=1
ENV DEBIAN_FRONTEND=noninteractive \
    LETTA_PACKAGE_MANAGER=npm

LABEL org.opencontainers.image.title="Letta Code with local transcript search" \
      org.opencontainers.image.version="${LETTA_CODE_VERSION}-transcript-search" \
      org.opencontainers.image.revision="${LETTA_SOURCE_COMMIT}" \
      io.letta.local.base-version="${LETTA_CODE_VERSION}" \
      io.letta.local.feature.transcript-search="sqlite-jieba" \
      io.letta.local.builder.bun="1.3.14"

COPY --from=source-builder /tmp/letta-code.tgz /tmp/letta-code.tgz
COPY --from=jieba-builder /install/ /usr/local/

# Letta Code can execute tools and skills inside this image. Keep the common
# runtimes available while leaving project-specific dependencies to downstream
# images and mounted workspaces.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      cron \
      curl \
      dnsutils \
      file \
      git \
      iproute2 \
      iputils-ping \
      jq \
      lsof \
      make \
      g++ \
      netcat-openbsd \
      openssh-client \
      procps \
      python3 \
      wget; \
    ln -sf /usr/bin/python3 /usr/local/bin/python; \
    npm install --global /tmp/letta-code.tgz; \
    rm -f /tmp/letta-code.tgz; \
    rm -rf /root/.npm; \
    apt-get purge -y make g++; \
    apt-get autoremove -y; \
    rm -rf /var/lib/apt/lists/*

RUN set -eux; \
    test "$(node -p "require('/usr/local/lib/node_modules/@letta-ai/letta-code/package.json').version")" = "${LETTA_CODE_VERSION}"; \
    ! command -v bun; \
    node -e "require('/usr/local/lib/node_modules/@letta-ai/letta-code/node_modules/node-pty'); console.log('node-pty: OK')"; \
    node -e "require('/usr/local/lib/node_modules/@letta-ai/letta-code/node_modules/sharp'); console.log('sharp: OK')"; \
    test "$(node /usr/local/lib/node_modules/@letta-ai/letta-code/letta.js --version)" = "${LETTA_CODE_VERSION} (Letta Code)"; \
    python3 -c 'import jieba; assert jieba.__version__ == "0.42.1"'; \
    response="$(printf '%s\n' '{"id":"docker-build","texts":["中文搜索"]}' | python3 /usr/local/lib/node_modules/@letta-ai/letta-code/scripts/transcript-search-jieba.py)"; \
    python3 -c 'import json, sys; response=json.loads(sys.argv[1]); assert response["id"] == "docker-build"; assert len(response["tokens"]) == 1; tokens=response["tokens"][0]; assert "中文" in tokens and "搜索" in tokens' "$response"; \
    rm -f /tmp/jieba.cache

COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/letta-container-entrypoint

ENV LETTA_SYSTEM_CRON_DIR=/root/.letta/system-cron \
    LETTA_SYSTEM_ROOT_CRONTAB=/root/.letta/system-crontab/root

WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/letta-container-entrypoint"]
CMD ["letta", "--help"]
