#!/bin/sh
# Starts the Acestream Linux engine (x86_64). The cache stays in memory to spare disks and SD cards,
# unless ACESWARM_CACHE_DIR names a folder for it (see below).
set -eu
export HOME=/home/appuser
# ACESWARM_MEMORY_CACHE_BYTES caps the stream data the engine keeps in memory (--memory-cache-limit).
# Without a cap that cache grows for over an hour, past what an engine needs. 0 leaves the size to
# the engine, which picks it from the host's RAM (it reached about 1.7 GB in testing).
cache_bytes="${ACESWARM_MEMORY_CACHE_BYTES:-134217728}"
cache_limit=""
case "$cache_bytes" in
  *[!0-9]*)
    echo "ACESWARM_MEMORY_CACHE_BYTES must be a number of bytes, got '$cache_bytes'" >&2
    exit 64
    ;;
  *[!0]*) cache_limit="--memory-cache-limit $cache_bytes" ;;
esac
# ACESWARM_CACHE_DIR is the folder the entrypoint made for this engine when the cache goes to disk
# (ENGINE_CACHE_DIR), and ACESWARM_DISK_CACHE_BYTES the most the engine keeps in it. The engine then
# writes the stream to a file there that it overwrites in place, and uses no memory cache.
# --cache-auto 0 matters: without it the engine sizes the cache by itself, ignores the limit and
# grows the file towards 10 GiB.
disk_bytes="${ACESWARM_DISK_CACHE_BYTES:-0}"
case "$disk_bytes" in
  *[!0-9]*)
    echo "ACESWARM_DISK_CACHE_BYTES must be a number of bytes, got '$disk_bytes'" >&2
    exit 64
    ;;
  *[!0]*)
    if [ -z "${ACESWARM_CACHE_DIR:-}" ]; then
      echo "ACESWARM_DISK_CACHE_BYTES is set, but ACESWARM_CACHE_DIR names no folder for the cache" >&2
      exit 64
    fi
    cache_flags="--cache-dir $ACESWARM_CACHE_DIR --live-cache-type disk --disk-cache-limit $disk_bytes --cache-auto 0"
    ;;
  *)
    cache_flags="--cache-dir $HOME/.ACEStream/cache --cache-limit 1 --live-cache-type memory --live-mem-cache-size ${ACESWARM_LIVE_CACHE_BYTES:-104857600}"
    ;;
esac
# ACESWARM_ENGINE_LOG_LEVEL is how much the engine logs (ENGINE_LOG_LEVEL): debug, info or error.
# Without options the x86_64 engine logs at info, and the arm64 engine at debug (its acestream.conf
# asks for it), so info and error keep the lines below them out of the engine's output on both
# (--log-stdout-level). Its lines say their level through sitecustomize.py, which the engine's
# Python loads from the first folder on PYTHONPATH.
log_level="${ACESWARM_ENGINE_LOG_LEVEL:-debug}"
case "$log_level" in
  debug) log_flags="--log-debug 1 --log-modules root:D" ;;
  info) log_flags="--log-stdout-level info" ;;
  error) log_flags="--log-stdout-level error" ;;
  *)
    echo "ACESWARM_ENGINE_LOG_LEVEL must be debug, info or error, got '$log_level'" >&2
    exit 64
    ;;
esac
export PYTHONPATH="/usr/local/lib/aceswarm/python${PYTHONPATH:+:$PYTHONPATH}"
# cache_flags, cache_limit, log_flags and ACESWARM_ENGINE_FLAGS hold space separated engine options,
# so they are split on purpose. None of them holds a value with a space: the entrypoint names the
# cache folder. ACESWARM_ENGINE_FLAGS comes last, so an option there wins over the same one before.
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
