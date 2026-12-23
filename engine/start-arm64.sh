#!/bin/sh
# Starts the Acestream Android engine (arm64) through its Linux wrapper. The stream cache stays in
# memory unless ACESWARM_CACHE_DIR names a folder for it.
set -eu
cd /acestream
# The cache on disk takes the same options as on x86_64. The bridge of the arm64 engine lacks the
# disk-space calls the engine makes for the cache folder, and the engine picks memory for its cache
# on a machine of the Pi's size: arm64-shim.py answers the calls, and shows the engine less memory in
# disk mode.
# shellcheck source=engine/engine-options.sh
. /usr/local/lib/aceswarm/engine-options.sh
cache_flags="${disk_flags:---live-cache-type memory --live-mem-cache-size $live_bytes}"
# The options are split on purpose (see engine-options.sh). ACESWARM_ENGINE_FLAGS comes last, so an
# option there wins over the same one before.
# The shim looks host names up for the engine's socket calls, answers the disk-space calls in the disk
# mode, and then runs the engine's main.py with these options.
# shellcheck disable=SC2086
exec python /usr/local/lib/aceswarm/arm64-shim.py \
  --bind-all \
  --log-stdout \
  --disable-sentry \
  --disable-upnp \
  $cache_flags \
  $cache_limit \
  $log_flags \
  ${ACESWARM_ENGINE_FLAGS:-} \
  "$@"
