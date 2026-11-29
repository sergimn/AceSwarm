#!/usr/bin/env python3
"""Checks an MPEG-TS file (an excerpt from dumps/, say) for what breaks playback.

Usage: ts-check.py <file.ts>...

Prints every change of the program table, every jump of the video and audio time stamps, and the
continuity errors per PID. Holes in the time stamps WITHOUT continuity errors were in the stream
before the broadcaster's muxer wrote it; lost P2P pieces break the counters.
"""
import collections
import sys

TYPES = {0x1B: "h264", 0x24: "hevc", 0x0F: "aac", 0x11: "latm", 0x03: "mp3", 0x04: "mp3", 0x06: "private", 0x81: "ac3", 0x02: "mpeg2"}


def stamp(b, o):
    return ((b[o] >> 1 & 7) << 30 | b[o + 1] << 22 | (b[o + 2] >> 1) << 15 | b[o + 3] << 7 | b[o + 4] >> 1) / 90000


def check(path):
    d = open(path, "rb").read()
    p = 0
    while p < len(d) - 376 and not (d[p] == 0x47 and d[p + 188] == 0x47 and d[p + 376] == 0x47):
        p += 1
    print(f"## {path}: {len(d) / 1e6:.1f} MB, first packet at byte {p}")
    pmt = None
    layout = None
    video = audio = None
    counters = {}
    errors = collections.Counter()
    last = {}
    first = {}
    frames = collections.Counter()
    lost_sync = 0
    while p + 188 <= len(d):
        if d[p] != 0x47:
            lost_sync += 1
            p += 1
            while p < len(d) - 188 and not (d[p] == 0x47 and d[p + 188] == 0x47):
                p += 1
            continue
        pid = (d[p + 1] & 0x1F) << 8 | d[p + 2]
        start = d[p + 1] & 0x40
        field = (d[p + 3] >> 4) & 3
        payload = p + 4 + (1 + d[p + 4] if field & 2 else 0)
        if field & 1 and payload < p + 188 and pid != 0x1FFF:
            counter = d[p + 3] & 15
            if pid in counters and counter not in (counters[pid], (counters[pid] - 1) & 15):
                errors[pid] += 1
            counters[pid] = (counter + 1) & 15
            if pid == 0 and start and payload + 1 + d[payload] + 8 <= p + 188:
                s = payload + 1 + d[payload]
                i = s + 8
                while i + 4 <= min(s + 3 + ((d[s + 1] & 15) << 8 | d[s + 2]) - 4, p + 188):
                    if d[i] << 8 | d[i + 1]:
                        pmt = (d[i + 2] & 0x1F) << 8 | d[i + 3]
                    i += 4
            elif pid == pmt and start and payload + 1 + d[payload] + 12 <= p + 188:
                s = payload + 1 + d[payload]
                stop = min(s + 3 + ((d[s + 1] & 15) << 8 | d[s + 2]) - 4, p + 188)
                i = s + 12 + ((d[s + 10] & 15) << 8 | d[s + 11])
                streams = []
                while i + 5 <= stop:
                    streams.append(((d[i + 1] & 0x1F) << 8 | d[i + 2], TYPES.get(d[i], hex(d[i]))))
                    i += 5 + ((d[i + 3] & 15) << 8 | d[i + 4])
                if streams != layout:
                    at = f"video at {last[video]:.2f} s" if video in last else "start"
                    print(f"   tables ({at}): " + " ".join(f"{a}:{b}" for a, b in streams))
                    layout = streams
                    video = next((a for a, b in streams if b in ("h264", "hevc", "mpeg2")), None)
                    audio = next((a for a, b in streams if b in ("aac", "latm", "mp3", "ac3")), None)
            elif pid in (video, audio) and start and d[payload:payload + 3] == b"\0\0\1" and d[payload + 7] & 0x80:
                # The decoding time stamp where there is one: it never steps back for B-frames.
                t = stamp(d, payload + 14) if d[payload + 7] & 0x40 else stamp(d, payload + 9)
                frames[pid] += 1
                first.setdefault(pid, t)
                if pid in last and not -0.5 <= t - last[pid] <= 1.0:
                    print(f"   {'video' if pid == video else 'audio'} time stamps jump {t - last[pid]:+.2f} s at {last[pid]:.2f} s")
                last[pid] = t
        p += 188
    for pid, name in ((video, "video"), (audio, "audio")):
        if pid in last:
            print(f"   {name} PID {pid}: {frames[pid]} frames, time stamps {first[pid]:.2f} .. {last[pid]:.2f} s")
    print(f"   continuity errors per PID: {dict(errors) or 'none'}; lost sync {lost_sync} times")


for name in sys.argv[1:]:
    check(name)
