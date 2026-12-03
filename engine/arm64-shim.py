# Runs the Acestream Android engine (arm64) for AceSwarm. start-arm64.sh runs this file instead of
# the engine's own main.py, which then runs unchanged from its folder.
#
# The engine differs from the x86_64 one in three ways that this file works around:
#
# 1. The engine asks its Android bridge (app_bridge.py, in the engine's folder) for the free space of
#    its cache folder through getAvailableBlocks, getBlockSize and getBlockCount, which the image's
#    bridge does not answer. This file answers those three calls from the file system, and passes
#    every other call on to the bridge (install_disk_calls). This is done in the disk mode only.
#
# 2. The engine picks its stream cache type from the machine's memory when it starts, and the option
#    --live-cache-type disk does not change that pick: on a machine the size of a Raspberry Pi it
#    keeps the stream in memory. When the options ask for disk, this file shows the engine a smaller
#    memory figure from /proc/meminfo while it runs, so that the pick is disk (show_capped_meminfo).
#
# 3. The engine's C library is Android's, which looks names up through Android's network service,
#    through a library the image does not have (libnetd_client.so). So every lookup that goes through
#    the C library fails at once, with "No address associated with hostname". The image's wrapper
#    (main.py) puts its own resolver (dnspython, with the container's name servers) in place of
#    Python's lookups: socket.getaddrinfo, gethostbyname and so on, which is how most of the engine's
#    lookups work, and why its streams play. But a socket call given a host name, such as
#    sock.connect((name, port)) or sock.sendto(data, (name, port)), looks the name up in C (CPython's
#    setipaddr), past that resolver, so it fails for every name. The engine's check on whether it is
#    connected to the Internet is such a call (it connects to the names of four websites), and so
#    are its announces to UDP trackers. This file makes those three calls (connect, connect_ex and
#    sendto) look a name up with socket.getaddrinfo, the wrapper's resolver, when the C library could
#    not (install_name_lookups).
#
# Nothing of the engine or of its wrapper is copied into this file: it only changes what they call.

import builtins
import io
import os
import runpy
import socket
import sys
import threading

ENGINE_DIR = '/acestream'
ENGINE_MAIN = os.path.join(ENGINE_DIR, 'main.py')

# The calls answered here. The engine names the folder it asks about as the first argument.
DISK_CALLS = ('getAvailableBlocks', 'getBlockSize', 'getBlockCount')

# The memory the engine sees in disk mode, in kB as /proc/meminfo counts them: 512 MB, the value
# that made the engine pick disk in testing. The fields below are capped to it, as they are read.
MEMINFO = '/proc/meminfo'
DISK_MODE_RAM_KB = 512 * 1024
CAPPED_FIELDS = ('MemTotal:', 'MemFree:', 'MemAvailable:')

# The most host names (each with the call that got it) the shim says a line about, so that an engine
# that runs for weeks keeps its log quiet. Each name is said once, with its answer.
LOGGED_LOOKUPS_MAX = 50

# The least a lookup may take, whatever the socket's timeout. The wrapper's resolver asks its second
# name server only after the first one has not answered in 2 s, so a lookup cut off at 2 s would never
# get that far. It is also what a socket that does not wait (a timeout of 0) gets, so that the
# engine's own threads do not stall on a name server that does not answer. The engine's check on
# whether it is connected to the Internet asks four websites one after the other, and the controller
# waits 20 s for its answer: four lookups of this length stay well under that.
LOOKUP_SECONDS_MIN = 3.0

_announced = False
_real_open = builtins.open
_logged_lookups = set()
_logged_lookups_lock = threading.Lock()
# Set in a thread while it looks a name up: a socket call that lookup makes itself (to a name server
# given by name, say) is not looked up again, which would never end.
_looking_up = threading.local()


def say(text):
    # A line in the engine's log (the container's stderr). Python 3.8 buffers stderr in blocks when it
    # is not a terminal, as under Docker: a line then waits in the buffer, and is lost when the container
    # stops, so each is flushed.
    sys.stderr.write(text + '\n')
    sys.stderr.flush()


def existing_folder(path):
    # The engine may name a folder it has not made yet: ask about the closest one that exists.
    path = os.path.abspath(path)
    while not os.path.isdir(path):
        parent = os.path.dirname(path)
        if parent == path:
            return '/'
        path = parent
    return path


def disk_folder(method, args):
    if args and isinstance(args[0], str) and args[0]:
        return args[0]
    # Without a folder argument, the cache folder the entrypoint made for this engine.
    folder = os.environ.get('ACESWARM_CACHE_DIR', '')
    if not folder:
        raise ValueError('%s: no folder was given and ACESWARM_CACHE_DIR is not set' % method)
    return folder


def disk_call(method, args):
    global _announced
    folder = disk_folder(method, args)
    st = os.statvfs(existing_folder(folder))
    if not _announced:
        _announced = True
        say('arm64-shim: answering disk-space calls for %s' % folder)
    if method == 'getAvailableBlocks':
        return st.f_bavail
    if method == 'getBlockSize':
        return st.f_frsize
    return st.f_blocks  # getBlockCount


def install_disk_calls():
    # The bridge module the engine imports: its folder is first on sys.path once main() runs.
    import app_bridge
    bridge = app_bridge.Android
    fake_rpc = bridge._fake_rpc

    def _fake_rpc(self, method, *args):
        if method in DISK_CALLS:
            return disk_call(method, args)
        return fake_rpc(self, method, *args)

    bridge._fake_rpc = _fake_rpc


def lookup_failure(code, text):
    return socket.gaierror(getattr(socket, code), text)


def look_up_now(family, host, port):
    _looking_up.active = True
    try:
        return socket.getaddrinfo(host, port, family)
    finally:
        _looking_up.active = False


def look_up(family, host, port, timeout):
    # The address of a host name, found with socket.getaddrinfo. That is looked up when this runs,
    # not when this file does: the wrapper puts its own resolver in its place only after this file has
    # run. The resolver gives up after 5 s without an answer, so a socket with a timeout of its own
    # does not wait longer than that timeout, but for LOOKUP_SECONDS_MIN: the engine's check on whether
    # it is connected to the Internet gives each of four websites 2 s, and name servers that do not
    # answer would make it 20 s without this.
    if timeout is None:
        found = look_up_now(family, host, port)
    else:
        box = []

        def work():
            try:
                box.append(look_up_now(family, host, port))
            except BaseException as err:  # given to the caller, in its own thread
                box.append(err)

        thread = threading.Thread(target=work, name='arm64-shim-lookup', daemon=True)
        thread.start()
        thread.join(max(timeout, LOOKUP_SECONDS_MIN))
        if not box:
            raise lookup_failure('EAI_AGAIN', 'Temporary failure in name resolution')
        found = box[0]
        if isinstance(found, BaseException):
            raise found
    if not found:
        raise lookup_failure('EAI_NONAME', 'Name or service not known')
    return found[0][4]


def is_address(host):
    # Whether a host is an IP address (of either family) and not a name. A call that fails with an
    # address has nothing a lookup can help with: the resolver would ask a name server about it.
    host = host.split('%')[0]
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            socket.inet_pton(family, host)
            return True
        except (OSError, ValueError):
            pass
    return False


def say_lookup(call, host, outcome):
    # One line in the engine's log for each host name and call, and for the answer it got. A log
    # that cannot be written to never changes what a socket call does.
    try:
        key = (call, host, isinstance(outcome, BaseException))
        with _logged_lookups_lock:
            if key in _logged_lookups or len(_logged_lookups) >= LOGGED_LOOKUPS_MAX:
                return
            _logged_lookups.add(key)
        if isinstance(outcome, BaseException):
            say('arm64-shim: %s could not look up %s: %s' % (call, host, outcome))
        else:
            say('arm64-shim: %s looked up %s: %s' % (call, host, outcome[0]))
    except Exception:
        pass


def address_of_name(sock, address, call):
    # The address a socket call can use in place of the one it was given, when that has a host name
    # to look up; None when it has not (another address family, a numeric address, an empty host).
    if getattr(_looking_up, 'active', False):
        return None
    if sock.family not in (socket.AF_INET, socket.AF_INET6):
        return None
    if not isinstance(address, tuple) or len(address) < 2:
        return None
    host = address[0]
    if not isinstance(host, str) or not host or is_address(host):
        return None
    try:
        found = look_up(sock.family, host, address[1], sock.gettimeout())
    except Exception as err:
        say_lookup(call, host, err)
        if isinstance(err, socket.gaierror):
            raise
        raise lookup_failure('EAI_AGAIN', 'Temporary failure in name resolution')
    say_lookup(call, host, found)
    return found


def install_name_lookups(sock_class=socket.socket):
    # Only a call the C library could not do is done again: a name it looks up (a numeric address, or
    # a name it finds on its own) goes as before, so nothing that worked changes. The call has not
    # started when a lookup fails, so it can be made again with the address that was found.
    real_connect = sock_class.connect
    real_connect_ex = sock_class.connect_ex
    real_sendto = sock_class.sendto

    def connect(self, address):
        try:
            return real_connect(self, address)
        except socket.gaierror:
            found = address_of_name(self, address, 'connect')
            if found is None:
                raise
            return real_connect(self, found)

    def connect_ex(self, address):
        try:
            return real_connect_ex(self, address)
        except socket.gaierror:
            found = address_of_name(self, address, 'connect_ex')
            if found is None:
                raise
            return real_connect_ex(self, found)

    def sendto(self, data, *args):
        # sendto(data, address) or sendto(data, flags, address)
        try:
            return real_sendto(self, data, *args)
        except socket.gaierror:
            found = address_of_name(self, args[-1], 'sendto') if args else None
            if found is None:
                raise
            return real_sendto(self, data, *args[:-1], found)

    sock_class.connect = connect
    sock_class.connect_ex = connect_ex
    sock_class.sendto = sendto


def capped_meminfo(text, limit_kb):
    # The text of /proc/meminfo with its memory fields capped at limit_kb; the other lines are kept.
    lines = []
    for line in text.splitlines(True):
        parts = line.split()
        if len(parts) == 3 and parts[0] in CAPPED_FIELDS and parts[1].isdigit() and parts[2] == 'kB':
            line = '%s %d kB\n' % (parts[0], min(int(parts[1]), limit_kb))
        lines.append(line)
    return ''.join(lines)


def show_capped_meminfo(limit_kb):
    # Every open of /proc/meminfo in this process gives the capped text from now on. Python code reads
    # the memory figures through open() (psutil does), so that is where the engine's pick is answered.
    # Code that reads the file another way, such as a C library, does not see the cap.
    def open_meminfo(file, mode='r', *args, **kwargs):
        if file != MEMINFO:
            return _real_open(file, mode, *args, **kwargs)
        with _real_open(MEMINFO, 'r') as f:
            text = capped_meminfo(f.read(), limit_kb)
        if 'b' in mode:
            return io.BytesIO(text.encode('ascii'))
        return io.StringIO(text)

    builtins.open = open_meminfo


def option_value(argv, name):
    # The value of the last occurrence of an option, or None.
    value = None
    for i, arg in enumerate(argv[:-1]):
        if arg == name:
            value = argv[i + 1]
    return value


def main():
    # Imports and file names resolve as when the engine runs from its own folder.
    sys.path[0] = ENGINE_DIR
    argv = sys.argv[1:]
    # In both cache modes: the engine's name lookups do not depend on where it keeps its stream.
    install_name_lookups()
    if option_value(argv, '--live-cache-type') == 'disk':
        # Only the disk mode changes the disk-space calls and the memory figure: in the memory mode
        # the engine's cache runs as it did without this file, with the bridge answering its calls.
        install_disk_calls()
        # Before the engine starts: the pick of its cache type happens when it starts.
        show_capped_meminfo(DISK_MODE_RAM_KB)
        say('arm64-shim: showing the engine %d MB of memory for its cache type' % (DISK_MODE_RAM_KB // 1024))
    sys.argv = [ENGINE_MAIN] + argv
    runpy.run_path(ENGINE_MAIN, run_name='__main__')


if __name__ == '__main__':
    main()
