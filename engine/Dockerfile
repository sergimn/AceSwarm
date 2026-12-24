# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
#
# Acestream engine image used by AceSwarm. The controller creates the containers: one per stream, or one per
# network path that streams share (see docs/modes.md).
#
#  - linux/amd64: the official Linux build (3.2.11), packaged by martinbjeldbak/acestream-http-proxy.
#  - linux/arm64: the Android build (3.2.17) wrapped for Linux by jopsis/acestream. On a Raspberry Pi
#    it needs a kernel with 4 KB pages (see Raspberry Pi 5 in docs/configuration.md).
#
# Both variants share one entrypoint: it points the default route at the AceSwarm network gateway,
# then drops root and every capability before the engine starts. Nothing here runs at build time,
# so the multi-arch build needs no emulation.

FROM docker.io/library/busybox:1.38.0-musl@sha256:80e38f9a1b39188b8bdb28879178edb322a4402b081a9aedda1924609decd6f6 AS busybox

FROM ghcr.io/martinbjeldbak/acestream-http-proxy:3.5.1@sha256:2679f0473013d1b73ca56c77866ab77f4fd8874012d3f7c36b43c5adf6a8bdca AS engine-amd64
COPY --chmod=0755 engine/start-amd64.sh /usr/local/lib/aceswarm/start-engine

FROM docker.io/jopsis/acestream:v3.2.17-fix@sha256:506c4215115d8b0ac1e24f4c67c954f0dbf86e4b4ea508582e497d8c920e9933 AS engine-arm64
COPY --chmod=0755 engine/start-arm64.sh /usr/local/lib/aceswarm/start-engine
COPY --chmod=0644 engine/arm64-shim.py /usr/local/lib/aceswarm/arm64-shim.py

# hadolint ignore=DL3006
FROM engine-${TARGETARCH}
# The entrypoint needs root to point the default route at the gateway; it then drops to an
# unprivileged user without capabilities before the engine starts.
# hadolint ignore=DL3002
USER 0:0
COPY --from=busybox /bin/busybox /usr/local/lib/aceswarm/busybox
COPY --chmod=0755 engine/entrypoint.sh /usr/local/lib/aceswarm/entrypoint.sh
COPY --chmod=0644 engine/engine-options.sh /usr/local/lib/aceswarm/engine-options.sh
# The license of AceSwarm's own scripts in this image, which travels with every copy of it.
COPY --chmod=0644 LICENSE /usr/local/lib/aceswarm/LICENSE
# Adds each line's level to the engine's log; the start scripts put its folder on PYTHONPATH. The
# mode also goes to the folder this creates, which needs its execute bit, and Podman's builder takes
# only numeric modes, so the file is 0755 too.
COPY --chmod=0755 engine/sitecustomize.py /usr/local/lib/aceswarm/python/sitecustomize.py
# ACESWARM_DISK_CACHE_BYTES above 0 moves the x86 engine's stream cache from memory to a folder of
# its own under /cache, where the controller mounts ENGINE_CACHE_DIR (see entrypoint.sh). The arm64
# engine uses it through arm64-shim.py (see start-arm64.sh). ACESWARM_ENGINE_LOG_LEVEL is how much
# the engine logs: debug, info or error (see engine-options.sh).
ENV ACESWARM_ENGINE_USER=1000:1000 \
    ACESWARM_LIVE_CACHE_BYTES=104857600 \
    ACESWARM_MEMORY_CACHE_BYTES=134217728 \
    ACESWARM_DISK_CACHE_BYTES=0 \
    ACESWARM_ENGINE_LOG_LEVEL=debug \
    ACESWARM_ENGINE_FLAGS=""
EXPOSE 6878
# The version the image reports: a release's, "edge" for the published builds of main, "dev" for
# any other build. Last, so that only this layer changes with it.
ARG ACESWARM_VERSION=dev
ARG ACESWARM_COMMIT=""
ENV ACESWARM_VERSION=${ACESWARM_VERSION} \
    ACESWARM_COMMIT=${ACESWARM_COMMIT}
ENTRYPOINT ["/usr/local/lib/aceswarm/entrypoint.sh"]
CMD []
