# syntax=docker/dockerfile:1
# Throwaway WireGuard server for the end-to-end tests only.
FROM docker.io/library/alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2
RUN --mount=type=secret,id=build_ca,required=false \
    if [ -f /run/secrets/build_ca ]; then export SSL_CERT_FILE=/run/secrets/build_ca; fi; \
    apk add --no-cache iproute2 iptables wireguard-go wireguard-tools-wg
COPY --chmod=0755 start.sh /usr/local/bin/start.sh
CMD ["/usr/local/bin/start.sh"]
