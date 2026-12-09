// The arm64 engine's shim (engine/arm64-shim.py) runs under python3: these tests load it and check
// the memory figure the engine reads in disk mode, and the host names its socket calls look up. The
// shim is not part of the controller, so the tests only run the file; nothing of it is imported.

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const SHIM = fileURLToPath(new URL("../../../engine/arm64-shim.py", import.meta.url));

/**
 * How long a test of this file may take. Each test starts python3 and waits for it (the first one
 * may also pay for loading it), and on a slow CI runner (a unit test step that took 185 s, twice
 * as long as usual) the first one took more than the 5 seconds vitest gives a test, though the shim
 * did nothing wrong.
 */
const SLOW_RUNNER_MS = 20_000;
vi.setConfig({ testTimeout: SLOW_RUNNER_MS });

/** Loads the shim as a module, runs the Python snippet in it, and returns the JSON the snippet prints. */
function runShim(snippet: string): unknown {
  const script = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('shim', sys.argv[1])",
    "shim = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(shim)",
    snippet,
  ].join("\n");
  // The shim says what it does on stderr: that is kept out of the test run's output.
  const out = execFileSync("python3", ["-I", "-B", "-c", script, SHIM], {
    encoding: "utf8",
    // The test's own limit cannot end a call that blocks, so a python3 that hangs is ended here.
    timeout: SLOW_RUNNER_MS,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

describe("arm64 shim, disk mode memory", () => {
  it("caps the memory fields of /proc/meminfo and keeps the other lines", () => {
    const result = runShim(`
real = 'MemTotal:        8146692 kB\\nMemFree:         5000000 kB\\nMemAvailable:    6000000 kB\\nSwapTotal:             0 kB\\n'
print(json.dumps(shim.capped_meminfo(real, 524288)))
`);
    expect(result).toBe(
      "MemTotal: 524288 kB\nMemFree: 524288 kB\nMemAvailable: 524288 kB\nSwapTotal:             0 kB\n",
    );
  });

  it("keeps a memory figure that is already below the cap", () => {
    const result = runShim(`
print(json.dumps(shim.capped_meminfo('MemTotal: 1000 kB\\nMemFree: 500 kB\\n', 524288)))
`);
    expect(result).toBe("MemTotal: 1000 kB\nMemFree: 500 kB\n");
  });

  it("answers every open of /proc/meminfo with the capped text, in text and binary mode", () => {
    const result = runShim(`
import os, tempfile
fd, meminfo = tempfile.mkstemp()
os.write(fd, b'MemTotal: 8146692 kB\\nMemFree: 5000000 kB\\nSwapTotal: 0 kB\\n')
os.close(fd)
fd, other = tempfile.mkstemp()
os.write(fd, b'plain text\\n')
os.close(fd)
shim.MEMINFO = meminfo
shim.show_capped_meminfo(524288)
with open(meminfo) as f:
    text = f.read()
with open(meminfo, 'rb') as f:
    raw = f.read().decode('ascii')
with open(other) as f:
    untouched = f.read()
print(json.dumps({'text': text, 'raw': raw, 'untouched': untouched}))
`);
    const expected = "MemTotal: 524288 kB\nMemFree: 524288 kB\nSwapTotal: 0 kB\n";
    expect(result).toEqual({ text: expected, raw: expected, untouched: "plain text\n" });
  });
});

// The shim's name lookups: a socket call given a host name that the C library could not look up is made
// again with the address socket.getaddrinfo (the engine wrapper's resolver) finds. These tests use a
// socket class of their own, whose calls fail for a name as the Android C library does, and the real
// socket class with a name no C library finds either, with socket.getaddrinfo replaced.
const FAKE_SOCKETS = `
import socket, time

def failure():
    return socket.gaierror(7, 'No address associated with hostname')

def is_name(address):
    if not isinstance(address, tuple) or not isinstance(address[0], str) or not address[0]:
        return False
    try:
        socket.inet_pton(socket.AF_INET6 if ':' in address[0] else socket.AF_INET, address[0])
        return False
    except OSError:
        return True

def make_fake_class(fail_all=False):
    # A socket whose C library finds no name (with fail_all, no address at all), and which notes the
    # calls it gets.
    class Fake:
        def __init__(self, family=socket.AF_INET, timeout=None):
            self.family = family
            self.timeout = timeout
            self.calls = []
        def gettimeout(self):
            return self.timeout
        def connect(self, address):
            self.calls.append(('connect', address))
            if fail_all or is_name(address):
                raise failure()
        def connect_ex(self, address):
            self.calls.append(('connect_ex', address))
            if fail_all or is_name(address):
                raise failure()
            return 0
        def sendto(self, data, *args):
            self.calls.append(('sendto', data.decode()) + args)
            if fail_all or is_name(args[-1]):
                raise failure()
            return len(data)
    return Fake

asked = []

def fake_getaddrinfo(host, port, family=0, *rest):
    asked.append((host, port, int(family)))
    if host == 'gone.example':
        raise socket.gaierror(socket.EAI_NONAME, 'Name or service not known')
    if host == 'broken.example':
        raise RuntimeError('the resolver broke')
    if host == 'slow.example':
        time.sleep(1.5)
    ip = '2001:db8::1' if family == socket.AF_INET6 else '192.0.2.7'
    return [(family, socket.SOCK_STREAM, 6, '', (ip, port) if family != socket.AF_INET6 else (ip, port, 0, 0))]

socket.getaddrinfo = fake_getaddrinfo
`;

describe("arm64 shim, host names in socket calls", () => {
  it("makes connect, connect_ex and sendto again with the address found for a name the C library could not look up", () => {
    const result = runShim(`
${FAKE_SOCKETS}
Fake = make_fake_class()
shim.install_name_lookups(Fake)
s = Fake()
s.connect(('www.example.com', 443))
r = s.connect_ex(('www.example.com', 443))
a = s.sendto(b'abc', ('tracker.example', 6969))
b = s.sendto(b'abcd', 0, ('tracker.example', 6969))
print(json.dumps({'calls': s.calls, 'ex': r, 'sent': [a, b], 'asked': asked}))
`);
    const got = result as { calls: unknown[][]; ex: number; sent: number[]; asked: unknown[][] };
    expect(got.calls).toEqual([
      ["connect", ["www.example.com", 443]],
      ["connect", ["192.0.2.7", 443]],
      ["connect_ex", ["www.example.com", 443]],
      ["connect_ex", ["192.0.2.7", 443]],
      ["sendto", "abc", ["tracker.example", 6969]],
      ["sendto", "abc", ["192.0.2.7", 6969]],
      ["sendto", "abcd", 0, ["tracker.example", 6969]],
      ["sendto", "abcd", 0, ["192.0.2.7", 6969]],
    ]);
    expect(got.ex).toBe(0);
    expect(got.sent).toEqual([3, 4]);
    // Looked up for the socket's family (AF_INET is 2).
    expect(got.asked).toEqual([
      ["www.example.com", 443, 2],
      ["www.example.com", 443, 2],
      ["tracker.example", 6969, 2],
      ["tracker.example", 6969, 2],
    ]);
  });

  it("looks an IPv6 socket's name up for IPv6", () => {
    const result = runShim(`
${FAKE_SOCKETS}
Fake = make_fake_class()
shim.install_name_lookups(Fake)
s = Fake(socket.AF_INET6)
s.connect(('www.example.com', 443, 0, 0))
print(json.dumps({'calls': s.calls, 'asked': asked}))
`);
    const got = result as { calls: unknown[][]; asked: unknown[][] };
    expect(got.calls[1]).toEqual(["connect", ["2001:db8::1", 443, 0, 0]]);
    expect(got.asked).toEqual([["www.example.com", 443, 10]]);
  });

  it("leaves numeric addresses alone, and does not look up an empty host, another family or another kind of address", () => {
    const result = runShim(`
${FAKE_SOCKETS}
Fake = make_fake_class()
shim.install_name_lookups(Fake)
s = Fake()
s.connect(('198.51.100.1', 80))
s.sendto(b'x', ('::1', 80))
# The C call fails here for any address: with nothing to look up, the failure is the call's.
Failing = make_fake_class(fail_all=True)
shim.install_name_lookups(Failing)
errors = []
for family, address in ((socket.AF_INET, ('', 80)), (socket.AF_UNIX, '/tmp/some.sock'), (socket.AF_INET, 'not a tuple'), (socket.AF_INET, (b'bytes.example', 80)), (socket.AF_INET, ('only-a-host',))):
    try:
        Failing(family).connect(address)
    except socket.gaierror as err:
        errors.append(list(err.args))
print(json.dumps({'calls': s.calls, 'asked': asked, 'errors': errors}))
`);
    const got = result as { calls: unknown[][]; asked: unknown[][]; errors: unknown[][] };
    expect(got.calls).toEqual([
      ["connect", ["198.51.100.1", 80]],
      ["sendto", "x", ["::1", 80]],
    ]);
    expect(got.asked).toEqual([]);
    expect(got.errors).toEqual(Array.from({ length: 5 }, () => [7, "No address associated with hostname"]));
  });

  it("raises the lookup's own failure when the name is not found, and a lookup failure for any other error", () => {
    const result = runShim(`
${FAKE_SOCKETS}
Fake = make_fake_class()
shim.install_name_lookups(Fake)
errors = {}
for host in ('gone.example', 'broken.example'):
    try:
        Fake().connect((host, 80))
    except socket.gaierror as err:
        errors[host] = [err.args[0] == socket.EAI_NONAME, err.args[0] == socket.EAI_AGAIN]
print(json.dumps(errors))
`);
    expect(result).toEqual({ "gone.example": [true, false], "broken.example": [false, true] });
  });

  it("does not wait for a lookup longer than the socket's timeout, nor less than the least a lookup may take", () => {
    const result = runShim(`
${FAKE_SOCKETS}
Fake = make_fake_class()
shim.install_name_lookups(Fake)
shim.LOOKUP_SECONDS_MIN = 0.3
outcomes = {}
for label, timeout in (('shorter', 0.1), ('longer', 0.7), ('none', 0.0)):
    started = time.monotonic()
    try:
        Fake(timeout=timeout).connect(('slow.example', 443))
        outcome = 'connected'
    except socket.gaierror as err:
        outcome = err.args[0] == socket.EAI_AGAIN
    outcomes[label] = [outcome, time.monotonic() - started]
print(json.dumps(outcomes))
`);
    const got = result as Record<string, [unknown, number]>;
    // A timeout below the least: the least (0.3 s), and the same for a socket that does not wait.
    for (const label of ["shorter", "none"]) {
      expect(got[label]?.[0]).toBe(true);
      expect(got[label]?.[1]).toBeGreaterThan(0.25);
      expect(got[label]?.[1]).toBeLessThan(1.2);
    }
    // A timeout above it: the timeout (0.7 s).
    expect(got["longer"]?.[0]).toBe(true);
    expect(got["longer"]?.[1]).toBeGreaterThan(0.65);
    expect(got["longer"]?.[1]).toBeLessThan(1.4);
  });

  it("gives a lookup more time than the resolver waits for its first name server, and less than it takes in all", () => {
    // The shim's own figure: the resolver (dnspython 2.0.0) waits 2 s for each name server and gives up
    // after 5 s, and the engine's check gives each of four websites 2 s. A lookup cut off at 2 s would
    // never reach the second name server.
    const result = runShim(`
print(json.dumps(shim.LOOKUP_SECONDS_MIN))
`);
    expect(result).toBeGreaterThan(2);
    expect(result).toBeLessThan(5);
  });

  it("does not look a name up again for a socket call that the lookup itself makes", () => {
    const result = runShim(`
${FAKE_SOCKETS}
Fake = make_fake_class()
shim.install_name_lookups(Fake)
inner = []
def nested_getaddrinfo(host, port, family=0, *rest):
    # A resolver whose name server is given by name: its own call would be looked up forever.
    asked.append((host, port, int(family)))
    if host == 'www.example.com':
        try:
            Fake().sendto(b'query', ('ns.example', 53))
        except socket.gaierror as err:
            inner.append(list(err.args))
    return [(family, socket.SOCK_STREAM, 6, '', ('192.0.2.7', port))]
socket.getaddrinfo = nested_getaddrinfo
# With no timeout the lookup runs in the caller's thread, with one in a thread of its own.
last = []
for timeout in (None, 2.0):
    s = Fake(timeout=timeout)
    s.connect(('www.example.com', 443))
    last.append(s.calls[-1])
print(json.dumps({'calls': last, 'inner': inner, 'asked': asked}))
`);
    expect(result).toEqual({
      calls: [
        ["connect", ["192.0.2.7", 443]],
        ["connect", ["192.0.2.7", 443]],
      ],
      inner: [
        [7, "No address associated with hostname"],
        [7, "No address associated with hostname"],
      ],
      asked: [
        ["www.example.com", 443, 2],
        ["www.example.com", 443, 2],
      ],
    });
  });

  it("flushes each line it says, since stderr is buffered in blocks under Docker", () => {
    const result = runShim(`
${FAKE_SOCKETS}
import sys
Fake = make_fake_class()
shim.install_name_lookups(Fake)
class Pipe:
    # Like Python 3.8's stderr when it is not a terminal: nothing is seen before the flush.
    def __init__(self):
        self.pending = ''
        self.seen = []
    def write(self, text):
        self.pending += text
    def flush(self):
        self.seen.append(self.pending)
        self.pending = ''
pipe = Pipe()
sys.stderr = pipe
Fake().connect(('www.example.com', 443))
sys.stderr = sys.__stderr__
print(json.dumps({'seen': pipe.seen, 'pending': pipe.pending}))
`);
    expect(result).toEqual({ seen: ["arm64-shim: connect looked up www.example.com: 192.0.2.7\n"], pending: "" });
  });

  it("makes the call whatever happens to the log", () => {
    const result = runShim(`
${FAKE_SOCKETS}
import sys
Fake = make_fake_class()
shim.install_name_lookups(Fake)
class Broken:
    def write(self, text):
        raise OSError('the log is gone')
sys.stderr = Broken()
s = Fake()
s.connect(('www.example.com', 443))
sys.stderr = sys.__stderr__
print(json.dumps(s.calls[-1]))
`);
    expect(result).toEqual(["connect", ["192.0.2.7", 443]]);
  });

  it("waits for the lookup of a socket with no timeout", () => {
    const result = runShim(`
${FAKE_SOCKETS}
Fake = make_fake_class()
shim.install_name_lookups(Fake)
s = Fake()
s.connect(('slow.example', 443))
print(json.dumps(s.calls[-1]))
`);
    expect(result).toEqual(["connect", ["192.0.2.7", 443]]);
  });

  it("says each name and call once, with the answer, and stops at the cap", () => {
    const result = runShim(`
${FAKE_SOCKETS}
import contextlib, io
Fake = make_fake_class()
shim.install_name_lookups(Fake)
shim.LOGGED_LOOKUPS_MAX = 3
log = io.StringIO()
with contextlib.redirect_stderr(log):
    for host in ('www.example.com', 'www.example.com', 'gone.example', 'a.example', 'b.example'):
        try:
            Fake().connect((host, 80))
        except socket.gaierror:
            pass
    Fake().sendto(b'x', ('www.example.com', 80))
print(json.dumps(log.getvalue().splitlines()))
`);
    expect(result).toEqual([
      "arm64-shim: connect looked up www.example.com: 192.0.2.7",
      "arm64-shim: connect could not look up gone.example: [Errno -2] Name or service not known",
      "arm64-shim: connect looked up a.example: 192.0.2.7",
    ]);
  });

  it("changes nothing for a name the C library finds itself, nor for another error", () => {
    const result = runShim(`
${FAKE_SOCKETS}
Fake = make_fake_class()
# The C library finds this name, and refuses a connection to another.
def connect(self, address):
    self.calls.append(('connect', address))
    if address[0] == 'refused.example':
        raise ConnectionRefusedError(111, 'Connection refused')
Fake.connect = connect
shim.install_name_lookups(Fake)
s = Fake()
s.connect(('found.example', 443))
try:
    s.connect(('refused.example', 443))
    refused = False
except ConnectionRefusedError:
    refused = True
print(json.dumps({'calls': s.calls, 'refused': refused, 'asked': asked}))
`);
    expect(result).toEqual({
      calls: [
        ["connect", ["found.example", 443]],
        ["connect", ["refused.example", 443]],
      ],
      refused: true,
      asked: [],
    });
  });

  it("does not look up an IP address that a call failed with", () => {
    const result = runShim(`
${FAKE_SOCKETS}
Failing = make_fake_class(fail_all=True)
shim.install_name_lookups(Failing)
errors = []
for address in (('2001:db8::1', 6969), ('fe80::1%eth0', 6969), ('192.0.2.9', 6969)):
    try:
        Failing().connect(address)
    except socket.gaierror as err:
        errors.append(list(err.args))
print(json.dumps({'errors': errors, 'asked': asked}))
`);
    expect(result).toEqual({
      errors: Array.from({ length: 3 }, () => [7, "No address associated with hostname"]),
      asked: [],
    });
  });

  it("works with real sockets: a numeric address goes as before", () => {
    const result = runShim(`
${FAKE_SOCKETS}
shim.install_name_lookups()
server = socket.socket()
server.bind(('127.0.0.1', 0))
server.listen(1)
port = server.getsockname()[1]
c = socket.socket()
c.settimeout(5)
c.connect(('127.0.0.1', port))
peer, _ = server.accept()
c.close(); peer.close(); server.close()
print(json.dumps({'asked': asked}))
`);
    expect(result).toEqual({ asked: [] });
  });

  it("works on the real socket class: connect, connect_ex and sendto to a name that only socket.getaddrinfo finds", () => {
    const result = runShim(`
${FAKE_SOCKETS}
def local_getaddrinfo(host, port, family=0, *rest):
    asked.append((host, port, int(family)))
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', port))]
socket.getaddrinfo = local_getaddrinfo
shim.install_name_lookups()
# A name with spaces: no C library looks it up.
name = 'aceswarm shim test'

server = socket.socket()
server.bind(('127.0.0.1', 0))
server.listen(2)
tcp_port = server.getsockname()[1]
c = socket.socket()
c.settimeout(5)
c.connect((name, tcp_port))
peer, _ = server.accept()
c.sendall(b'hello')
got_tcp = peer.recv(5).decode()
c2 = socket.socket()
c2.settimeout(5)
ex = c2.connect_ex((name, tcp_port))
peer2, _ = server.accept()

udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
udp.bind(('127.0.0.1', 0))
udp.settimeout(5)
udp_port = udp.getsockname()[1]
sender = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sender.settimeout(5)
sent = sender.sendto(b'announce', (name, udp_port))
got_udp = udp.recv(20).decode()
sender.sendto(b'flags', 0, (name, udp_port))
got_udp_flags = udp.recv(20).decode()
print(json.dumps({'tcp': got_tcp, 'ex': ex, 'sent': sent, 'udp': got_udp, 'udp_flags': got_udp_flags, 'asked': len(asked)}))
`);
    expect(result).toEqual({ tcp: "hello", ex: 0, sent: 8, udp: "announce", udp_flags: "flags", asked: 4 });
  });
});
