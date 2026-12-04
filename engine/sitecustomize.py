# Adds each line's level to the Acestream engine's log, on both engines (x86_64 and arm64).
#
# The engine logs through Python's logging, with levels (debug, info, warning, error), but its
# format leaves the level out: "time|thread|logger|message". So nothing that reads its log could
# tell an error from a debug line. The start scripts put this file's folder first on PYTHONPATH, and
# Python imports it before the engine's own code, so the engine's format gets the level after the
# time: "time|level|thread|logger|message". Alloy reads it from there (monitoring/alloy).
#
# The lines after the first of a message of several lines, such as an error's traceback, stay as
# they are: Alloy joins them to their first line, which has the level.
#
# Only a format that starts with the time and names no level is changed, so another format of the
# engine, or a newer engine that prints the level itself, is left as it is. Nothing here may stop
# the engine: any error leaves the line as the engine wrote it.

import logging

_TIME = '%(asctime)s|'
_LEVEL = '%(levelname)s|'

_real_init = logging.Formatter.__init__


def _with_level(fmt):
    if isinstance(fmt, str) and fmt.startswith(_TIME) and '%(levelname)' not in fmt:
        return _TIME + _LEVEL + fmt[len(_TIME):]
    return fmt


def _init(self, fmt=None, *args, **kwargs):
    try:
        fmt = _with_level(fmt)
    except Exception:
        pass
    _real_init(self, fmt, *args, **kwargs)


logging.Formatter.__init__ = _init
