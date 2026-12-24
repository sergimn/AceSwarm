# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Throwaway WireGuard server for the end-to-end tests only.
FROM docker.io/library/alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
RUN --mount=type=secret,id=build_ca,required=false \
    if [ -f /run/secrets/build_ca ]; then export SSL_CERT_FILE=/run/secrets/build_ca; fi; \
    apk add --no-cache iproute2 iptables wireguard-go wireguard-tools-wg
COPY --chmod=0755 start.sh /usr/local/bin/start.sh
CMD ["/usr/local/bin/start.sh"]
