# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Tailscale's client for the end-to-end test runners (e2e/mesh.sh), taken from its official image so
# that the version is pinned by digest for both architectures. The build only exports the two programs.
FROM docker.io/tailscale/tailscale:v1.104.7@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4 AS tailscale

FROM scratch
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscaled /
