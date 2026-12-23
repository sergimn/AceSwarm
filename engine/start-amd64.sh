#!/bin/sh
# Starts the Acestream Linux engine (x86_64). The cache stays in memory to spare disks and SD cards,
# unless ACESWARM_CACHE_DIR names a folder for it.
set -eu
export HOME=/home/appuser
# shellcheck source=engine/engine-options.sh
. /usr/local/lib/aceswarm/engine-options.sh
cache_flags="${disk_flags:---cache-dir $HOME/.ACEStream/cache --cache-limit 1 --live-cache-type memory --live-mem-cache-size $live_bytes}"
# The options are split on purpose (see engine-options.sh). ACESWARM_ENGINE_FLAGS comes last, so an
# option there wins over the same one before.
# shellcheck disable=SC2086
exec /app/start-engine \
  --client-console \
  --bind-all \
  --log-stdout \
  --disable-sentry \
  $cache_flags \
  $cache_limit \
  $log_flags \
  ${ACESWARM_ENGINE_FLAGS:-} \
  "$@"
