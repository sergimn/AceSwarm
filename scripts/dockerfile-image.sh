#!/usr/bin/env bash
# Prints the image that a stage of a Dockerfile starts from, with its digest. Scripts and workflows
# that need one of those images ask here, so that they always use the version the Dockerfile has:
# Renovate updates it there, and only there.
#
#   scripts/dockerfile-image.sh DOCKERFILE STAGE
#   scripts/dockerfile-image.sh Dockerfile ffmpeg
set -euo pipefail

dockerfile="$1" stage="$2"
image="$(awk -v stage="$stage" '$1 == "FROM" && $2 ~ /@sha256:/ && $3 == "AS" && $4 == stage { print $2 }' "$dockerfile")"
if [[ -z "$image" ]]; then
  echo "$dockerfile has no line \"FROM <image>@sha256:... AS $stage\"" >&2
  exit 1
fi
echo "$image"
