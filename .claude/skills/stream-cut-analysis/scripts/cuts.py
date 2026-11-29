#!/usr/bin/env python3
"""Lists every cut of every stream in a capture, and what first set each one off.

Usage: cuts.py <capture directory> [seconds without a new frame that count as a cut, default 6]

A cut is a stretch in which the controller saw no new frame for longer than the threshold, while
the stream was meant to play (not stopped, and not given up on with an error). Short
ones with no recovery action are usually the engine handing its data over in bursts (see SKILL.md).
"""
import collections
import datetime
import json
import sys

out = sys.argv[1]
threshold = float(sys.argv[2]) if len(sys.argv) > 2 else 6.0


def hms(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%H:%M:%S")


def epoch(iso):
    return datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() if iso else None


def category(reason):
    if "no new data from the broadcast" in reason:
        return "the broadcast sent nothing new"
    if "no data from the engine" in reason:
        return "the engine delivered nothing"
    if "no new video" in reason or "no video after" in reason:
        return "video stalled"
    if "serves the broadcast" in reason or "too far behind" in reason:
        return "the engine serves the broadcast too far behind"
    return "other: " + reason[:40]


per = collections.defaultdict(list)
first = last = None
rows = 0
for line in open(f"{out}/streams.jsonl"):
    try:
        row = json.loads(line)
    except ValueError:
        continue  # the last line of a capture that still runs
    first = first or row["t"]
    last = row["t"]
    for stream in row["s"]:
        per[stream["id"]].append((rows, row["t"], stream))
    rows += 1

actions = collections.defaultdict(list)
for line in open(f"{out}/controller.log"):
    try:
        row = json.loads(line)
    except ValueError:
        continue
    if row.get("msg") in ("recovering stream", "failing over to a standby") and row.get("stream"):
        actions[row["stream"]].append((epoch(row["time"]), row.get("reason", "")))

cuts = {}
totals = collections.Counter()
counts = collections.Counter()
for sid, samples in per.items():
    found = []
    cur = None
    states = collections.Counter()
    hot = collections.Counter()
    seen = None
    for row, t, s in samples:
        # Only enabled streams are recorded, so a stream missing from rows that were recorded was
        # disabled meanwhile. Rows missing altogether (the controller restarted, or did not answer)
        # are an outage of the record, not of the stream: a cut goes on through them.
        back = seen is not None and row - seen > 1
        seen = row
        if back and cur is not None:
            found.append(cur)
            cur = None
        frame = epoch(s["lf"])
        age = t - frame if frame else float("inf")
        states[s["st"]] += 1
        hot[sum(1 for b in s["sb"] if b[1] == "hot")] += 1
        if s["st"] in ("stopped", "error"):
            # Not trying to play: no cut. One that was open ends here.
            if cur is not None:
                found.append(cur)
                cur = None
        elif age > threshold:
            if cur is None:
                # Its last frame, unless that was before the capture or before it was disabled.
                cur = {"start": max(frame, first) if frame and age < 600 and not back else t, "states": [], "path": s["path"],
                       "hot": [b[0] for b in s["sb"] if b[1] == "hot"], "never": frame is None}
            cur["end"] = t
            cur["to"] = s["path"]
            if not cur["states"] or cur["states"][-1] != s["st"]:
                cur["states"].append(s["st"])
        elif cur is not None:
            cur["end"] = frame or t
            found.append(cur)
            cur = None
    if cur:
        found.append(cur)
    for cut in found:
        length = cut["end"] - cut["start"]
        reasons = [r for t, r in actions[sid] if cut["start"] - 30 <= t <= cut["end"] + 2]
        if reasons:
            cut["trigger"] = category(reasons[0])
        elif cut["never"]:
            cut["trigger"] = "had not played yet, no recovery action"
        elif length < 15:
            cut["trigger"] = "no recovery action (delivery in bursts, or too short)"
        else:
            cut["trigger"] = "no recovery action, while " + ">".join(cut["states"])
        totals[cut["trigger"]] += length
        counts[cut["trigger"]] += 1
    cuts[sid] = found
    total = sum(c["end"] - c["start"] for c in found)
    span = max(last - first, 1)
    print(f"\n== {sid}: {len(found)} cuts, {total:.0f} s ({100 * total / span:.1f} %), recoveries "
          f"{samples[0][2]['rec']} -> {samples[-1][2]['rec']}, states {dict(states)}, hot standbys {dict(hot)}")
    for cut in found:
        print(f"   {hms(cut['start'])} {cut['end'] - cut['start']:5.0f} s  {'>'.join(cut['states'])}  "
              f"{cut['path']} -> {cut['to']}  hot at start: {cut['hot']}  [{cut['trigger']}]")

print("\n== first trigger of each cut, all streams")
for trigger, seconds in totals.most_common():
    print(f"   {seconds:7.0f} s  {counts[trigger]:4} cuts  {trigger}")
