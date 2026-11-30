#!/usr/bin/env python3
"""Shows one stream over a stretch of a capture: every engine side by side, then the logs.

Usage: incident.py <capture directory> <stream id> <HH:MM:SS> <HH:MM:SS> [step in seconds, default 5] [logs]

Times are UTC. One before the time of day the capture started is on the day after. Meant for
streams with engines of their own: a shared engine has no stream label, so its data is left out.
One row per step, one column per engine:
  role        PLAY <path>, hot/warm/star(ting) <path> for a standby
  data        kB that reached the transcoder, seconds of video in them (how far the video's time
              stamps moved; ~ when it spans several steps, after steps without data), frames,
              and ! for continuity errors
  engine      its own status (dl, prebuf), peers, download kB/s,
              lag = live edge - play position in seconds, age = our clock - live edge
"""
import collections
import datetime
import json
import sys

out, sid = sys.argv[1], sys.argv[2]
options = sys.argv[5:]
with_logs = "logs" in options
step = next((int(option) for option in options if option.isdigit()), 5)
began = datetime.datetime.fromisoformat(open(f"{out}/started").read().strip().replace("Z", "+00:00"))


def hms(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%H:%M:%S")


def epoch(clock):
    h, m, s = map(int, clock.split(":"))
    at = began.replace(hour=h, minute=m, second=s, microsecond=0)
    if at < began - datetime.timedelta(minutes=1):
        at += datetime.timedelta(days=1)
    return at.timestamp()


start, end = epoch(sys.argv[3]), epoch(sys.argv[4])

# Which engine had an address, and from when: an address goes to another engine, of any stream,
# once its engine is gone. Each block of ipmap.log is the whole list at one time.
owners = collections.defaultdict(list)
for line in open(f"{out}/ipmap.log"):
    fields = line.split()
    if len(fields) == 4:
        owners[fields[2]].append((int(fields[0]), fields[1].split("-")[-1] if fields[3] == sid else None))


def engine_at(ip, t):
    """The stream's engine that had the address at that time, or None."""
    history = owners.get(ip, ())
    earlier = [engine for since, engine in history if since <= t]
    # Before the first list that has the address, its first owner: the list is read every few seconds.
    return earlier[-1] if earlier else (history[0][1] if history else None)

roles = collections.defaultdict(dict)
state = {}
for line in open(f"{out}/streams.jsonl"):
    try:
        row = json.loads(line)
    except ValueError:
        continue  # the last line of a capture that still runs
    if not start - step <= row["t"] <= end:
        continue
    for s in row["s"]:
        if s["id"] != sid:
            continue
        k = int(row["t"] // step)
        state[k] = s["st"][:7]
        if s["eng"]:
            roles[k][s["eng"].split("-")[-1]] = "PLAY " + (s["path"] or "?")
        for path, standby_state, engine, why in s["sb"]:
            if engine:
                roles[k][engine.split("-")[-1]] = standby_state[:4] + " " + path
            elif why:
                roles[k]["_" + path] = f"no standby on {path}: {why}"

data = collections.defaultdict(lambda: collections.defaultdict(lambda: [0, None, 0, 0]))
for line in open(f"{out}/persec.txt"):
    f = line.split()
    if len(f) < 11 or not line.endswith("\n"):
        continue  # the last line of a capture that still runs
    t = int(f[0])
    # A few hundred bytes a second are the engine's stat answers, not video.
    if not start <= t <= end or int(f[3]) < 3000:
        continue
    engine = engine_at(f[1], t)
    if engine is None:
        continue
    cell = data[int(t // step)][engine]
    cell[0] += int(f[3])
    cell[2] += int(f[6])
    cell[3] += int(f[8]) + int(f[9])
    if f[4] != "-":
        cell[1] = float(f[4])

stats = collections.defaultdict(dict)
for line in open(f"{out}/stat.jsonl"):
    try:
        row = json.loads(line)
    except ValueError:
        continue
    if start <= row[0] <= end and engine_at(row[1], row[0]) is not None:
        stats[int(row[0] // step)][engine_at(row[1], row[0])] = row

engines = sorted({e for k in data for e in data[k]} | {e for k in stats for e in stats[k]}, key=int)
previous = {}
for k in range(int(start // step), int(end // step) + 1):
    line = f"{hms(k * step)} {state.get(k, ''):7}"
    for engine in engines:
        cell = data[k].get(engine)
        stat = stats[k].get(engine)
        text = f"{roles.get(k, {}).get(engine, '')[:20]:20}"
        if cell:
            moved = cell[1] - previous[engine][0] if cell[1] is not None and engine in previous else None
            spans = moved is not None and previous[engine][1] != k - 1
            if cell[1] is not None:
                previous[engine] = (cell[1], k)
            text += f" {cell[0] // 1000:5}k {('%+6.1f' % moved) if moved is not None else '     ?'}{'~' if spans else 's'} {cell[2]:4}f{'!' if cell[3] else ' '}"
        else:
            text += " " * 22
        if stat:
            lag = int(stat[9]) - int(stat[8]) if stat[8] and stat[9] else "?"
            age = int(stat[0] - int(stat[9])) if stat[9] else "?"
            text += f" {str(stat[2])[:6]:6} p{stat[3] if stat[3] is not None else '?':<3}{stat[4] if stat[4] is not None else '?':>5} lag{lag:>4} age{age:>4}"
        else:
            text += " " * 32
        line += f" | {engine} {text}"
    notes = [v for key, v in roles.get(k, {}).items() if key.startswith("_")]
    print(line + ("  " + "; ".join(notes) if notes else ""))

if with_logs:
    keep = ("reason", "action", "from", "to", "path", "engine", "detail", "kind", "unfit", "error", "failures", "generation", "mode", "code")
    for name in ("controller.log", "transcoder.log"):
        for line in open(f"{out}/{name}"):
            if sid not in line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            t = datetime.datetime.fromisoformat(row["time"].replace("Z", "+00:00")).timestamp()
            if start <= t <= end:
                extra = {key: value for key, value in row.items() if key in keep}
                print(f"  {row['time'][11:19]} {name[:5]} {row['msg'][:90]} {json.dumps(extra)[:260]}")
