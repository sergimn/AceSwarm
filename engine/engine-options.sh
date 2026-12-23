# shellcheck shell=sh
# The engine options that start-amd64.sh and start-arm64.sh have in common, from the ACESWARM_*
# variables the controller sets. Both source this file, which sets:
#
#   live_bytes   how much of the stream the engine keeps in its live cache in memory
#   cache_limit  the option that caps the memory cache, or nothing
#   disk_flags   the options that move the cache to disk, or nothing
#   log_flags    how much the engine logs
#
# Each of these holds engine options with spaces between them, which the scripts split on purpose.
# No value has a space in it: the entrypoint names the cache folder. The scripts use the variables,
# which shellcheck doesn't see here.
# shellcheck disable=SC2034

# Stops the start script when the variable $1 ($2) is no number of bytes.
check_bytes() {
  case "$2" in
    "" | *[!0-9]*)
      echo "$1 must be a number of bytes, got '$2'" >&2
      exit 64
      ;;
  esac
}

live_bytes="${ACESWARM_LIVE_CACHE_BYTES:-104857600}"
check_bytes ACESWARM_LIVE_CACHE_BYTES "$live_bytes"

# ACESWARM_MEMORY_CACHE_BYTES caps the stream data the engine keeps in memory (--memory-cache-limit).
# Without a cap that cache grows for over an hour, past what an engine needs. 0 leaves the size to
# the engine, which picks it from the host's RAM: the x86_64 engine reached about 1.7 GB in testing,
# and the arm64 one takes 1 GiB on hosts with 4 GB or more.
cache_bytes="${ACESWARM_MEMORY_CACHE_BYTES:-134217728}"
check_bytes ACESWARM_MEMORY_CACHE_BYTES "$cache_bytes"
cache_limit=""
if [ "$cache_bytes" -gt 0 ]; then
  cache_limit="--memory-cache-limit $cache_bytes"
fi

# ACESWARM_CACHE_DIR is the folder the entrypoint made for this engine when the cache goes to disk
# (ENGINE_CACHE_DIR), and ACESWARM_DISK_CACHE_BYTES the most the engine keeps in it. The engine then
# writes the stream to a file there that it overwrites in place, and uses no memory cache.
# --cache-auto 0 matters: without it the engine sizes the cache by itself, ignores the limit and
# grows the file towards 10 GiB.
disk_bytes="${ACESWARM_DISK_CACHE_BYTES:-0}"
check_bytes ACESWARM_DISK_CACHE_BYTES "$disk_bytes"
disk_flags=""
if [ "$disk_bytes" -gt 0 ]; then
  if [ -z "${ACESWARM_CACHE_DIR:-}" ]; then
    echo "ACESWARM_DISK_CACHE_BYTES is set, but ACESWARM_CACHE_DIR names no folder for the cache" >&2
    exit 64
  fi
  disk_flags="--cache-dir $ACESWARM_CACHE_DIR --live-cache-type disk --disk-cache-limit $disk_bytes --cache-auto 0"
fi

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
