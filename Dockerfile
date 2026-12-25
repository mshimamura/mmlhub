# MML community site — container images (Phase 5, docs/PHASE5_DECISIONS.md P5-1/P5-2)
#
# IMPORTANT (P5-2): these images are built locally by each operator.
# They must NOT be published/redistributed: the worker image contains
# mucomDotNET (GPL-3.0) and MDSound.dll (GPL-3.0) binaries fetched at
# build time, and the corresponding-source obligations for binary
# redistribution are not yet settled. See THIRD_PARTY_NOTICES.md.
#
# Stages:
#   tools-build  fetch + build mucomDotNET via scripts/setup-mucomdotnet.sh
#                (network needed at BUILD time only; runtime needs none)
#   app          HTTP only (MML_ROLE=app). No .NET, no mucomDotNET.
#   worker       DB-queue compile worker only (MML_ROLE=worker,
#                scripts/worker.ts) with the pruned .tools/ tree.
# docker-compose.yml builds targets `app` and `worker`. A plain
# `docker build .` produces the worker image (last stage), which is a
# superset and can also run MML_ROLE=all for single-container trials.
#
# Base image choice: node:22-bookworm-slim.
#   - Node >= 22 is required (node:sqlite, TypeScript type stripping).
#   - Debian/glibc (not Alpine/musl): the .NET 8 runtime that runs the
#     net6.0 mucomDotNET tools (DOTNET_ROLL_FORWARD=LatestMajor) is
#     built for glibc; musl would need a separate .NET build and risks
#     subtle incompatibilities. slim keeps the image small while
#     keeping apt for the few runtime libraries below.
#   - Pin by digest in your own deployment if you need reproducibility;
#     the floating 22-bookworm-slim tag picks up Node/Debian patches.

# ---------------------------------------------------------------------------
# tools-build: acquire mucomDotNET exactly like a non-Docker install does.
# git/curl + .NET SDK are build-time only and never reach the final images
# (the SDK part of .tools/dotnet is pruned; only the runtime remains).
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS tools-build

# libicu72: .NET globalization support on Debian bookworm (the SDK and
# the mucomDotNET tools expect ICU; invariant mode is not assumed).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git libicu72 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /build
# Only what setup-mucomdotnet.sh needs: itself and the sidecar sources.
COPY scripts/setup-mucomdotnet.sh scripts/setup-mucomdotnet.sh
COPY backends/mucomdotnet/sidecar/ backends/mucomdotnet/sidecar/

ENV TOOLS_DIR=/build/.tools \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1
RUN bash scripts/setup-mucomdotnet.sh

# Prune to runtime needs. The adapter (backends/mucomdotnet/src/index.ts)
# invokes, via .tools/dotnet/dotnet:
#   mucomDotNET/Vgm_NET5/bin/Release/net6.0/mucomDotNET2vgm.dll
#   mucomDotNET/Wav_NET5/bin/Release/net6.0/mucomDotNET2wav.dll
#   sidecar/mucom-sidecar.dll
# so the mucomDotNET source tree, its .git, and the .NET SDK are dead
# weight at runtime. Keep: dotnet host + shared runtime, the two bin/
# output dirs (DLLs incl. MDSound.dll/musicDriverInterface.dll), sidecar/.
RUN rm -rf \
      .tools/dotnet/sdk \
      .tools/dotnet/sdk-manifests \
      .tools/dotnet/templates \
      .tools/dotnet/packs \
      .tools/dotnet/metadata \
      .tools/dotnet/dotnet-install.sh \
      .tools/mucomDotNET/.git \
 && find .tools/mucomDotNET -mindepth 1 -maxdepth 1 \
      ! -name Vgm_NET5 ! -name Wav_NET5 -exec rm -rf {} + \
 && find .tools/mucomDotNET/Vgm_NET5 .tools/mucomDotNET/Wav_NET5 \
      -mindepth 1 -maxdepth 1 ! -name bin -exec rm -rf {} + \
 && find .tools -type d -name obj -prune -exec rm -rf {} + \
 && test -x .tools/dotnet/dotnet \
 && test -f .tools/mucomDotNET/Vgm_NET5/bin/Release/net6.0/mucomDotNET2vgm.dll \
 && test -f .tools/mucomDotNET/Wav_NET5/bin/Release/net6.0/mucomDotNET2wav.dll \
 && test -f .tools/sidecar/mucom-sidecar.dll

# ---------------------------------------------------------------------------
# app: HTTP server only. Deliberately has no .NET/mucomDotNET: in app role
# the Phase 3 /api/compile endpoint returns 503 and Phase 4 compiles are
# queued in the DB for the worker. Runs as non-root on a read-only root
# filesystem; writable paths are the /data volume and /tmp (tmpfs).
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS app

RUN groupadd --gid 10001 mml \
 && useradd --uid 10001 --gid 10001 --no-create-home \
      --home-dir /tmp --shell /usr/sbin/nologin mml \
 && mkdir -p /app /data \
 && chown mml:mml /data

WORKDIR /app
COPY --chown=mml:mml apps/ apps/
COPY --chown=mml:mml packages/ packages/
COPY --chown=mml:mml backends/ backends/
COPY --chown=mml:mml scripts/ scripts/
COPY --chown=mml:mml THIRD_PARTY_NOTICES.md THIRD_PARTY_NOTICES.md
COPY --chown=mml:mml LICENSE LICENSE

ENV NODE_ENV=production \
    MML_ROLE=app \
    MML_DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=4173 \
    HOME=/tmp

USER 10001:10001
EXPOSE 4173
# /healthz is implemented by the app (Phase 5 S5). Compose also declares
# a healthcheck; this one covers plain `docker run`.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4173/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "apps/api/src/server.ts"]

# ---------------------------------------------------------------------------
# worker: compile queue consumer only. No HTTP, no listening socket;
# Compose runs it with network_mode: none, read-only root FS, tmpfs /tmp,
# and cgroup limits. Job temp dirs and .NET first-run state go to /tmp.
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS worker

# libicu72: .NET runtime globalization. util-linux: prlimit, used by the
# isolated runner for per-job CPU/memory/file-size caps when present.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libicu72 util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 mml \
 && useradd --uid 10001 --gid 10001 --no-create-home \
      --home-dir /tmp --shell /usr/sbin/nologin mml \
 && mkdir -p /app /data \
 && chown mml:mml /data

WORKDIR /app
COPY --chown=mml:mml apps/ apps/
COPY --chown=mml:mml packages/ packages/
COPY --chown=mml:mml backends/ backends/
COPY --chown=mml:mml scripts/ scripts/
COPY --chown=mml:mml THIRD_PARTY_NOTICES.md THIRD_PARTY_NOTICES.md
COPY --chown=mml:mml LICENSE LICENSE
# Built mucomDotNET tools + .NET runtime. Read-only for the worker user:
# compile jobs must never modify the toolchain.
COPY --from=tools-build /build/.tools/ .tools/

ENV NODE_ENV=production \
    MML_ROLE=worker \
    MML_DATA_DIR=/data \
    HOME=/tmp \
    DOTNET_CLI_HOME=/tmp \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1 \
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1

USER 10001:10001
CMD ["node", "scripts/worker.ts"]
