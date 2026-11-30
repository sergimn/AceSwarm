#!/usr/bin/env python3
"""Follows the engines' HTTP answers to the transcoder in a pcap stream on standard input.

Usage: tcpdump -w - ... | analyse-live.py <output directory> <seconds>

It keeps numbers, and short excerpts of the video around what stands out (see dumps/ below). Per
engine connection it writes:
  persec.txt    one line per second with data, fields separated by spaces: epoch, engine address,
                port, bytes, last video time stamp, last audio time stamp, frames, key frames,
                continuity errors (video, audio), sync losses
  stat.jsonl    each answer of the engine's stat URL, which the transcoder polls every second:
                time, address, status, peers, speed down, speed up, downloaded, progress, and the
                live position (pos, last, live_first, live_last, first_ts, last_ts, buffer_pieces),
                is_live
  events.jsonl  what stands out: a change of the program tables (pmt), a jump of the video or audio
                time stamps (vjump, ajump), no data for 5 s or more (gap), continuity errors
                (cc_error), an answer that is not video (other_response, body, json), the start
                and end of a stream (video_response, video_end, close), an excerpt written (dump).
                About the capture itself: sync_loss (the stream's packets lost their rhythm),
                capture_gap (tcpdump missed data), midstream (a connection that was already open),
                chunk_desync (the HTTP chunks were misread), analyzer_error
  dumps/        excerpts of the transport stream, the video itself: up to 4 MB before and 4 MB
                after an event, at most 12 per stream and 150 in all for each run of this script
"""
import sys, struct, json, time, os, collections, re
OUT = sys.argv[1]; END = time.time() + float(sys.argv[2])
rd = sys.stdin.buffer
persec = open(OUT + '/persec.txt', 'a', buffering=1 << 16)
evf = open(OUT + '/events.jsonl', 'a', buffering=1)
statf = open(OUT + '/stat.jsonl', 'a', buffering=1 << 16)
ST = {0x1b: 'h264', 0x24: 'hevc', 0x0f: 'aac', 0x03: 'mp3', 0x04: 'mp3', 0x06: 'priv', 0x81: 'ac3', 0x02: 'mpeg2', 0x11: 'latm'}
CHUNK_LINE = re.compile(rb'\r\n([0-9a-f]{1,6})\r\n'); CHUNK_START = re.compile(rb'([0-9a-f]{1,6})\r\n')
ROLL = 4 << 20; DUMPS_PER_STREAM = 12; dumps_total = 0; dumps_by = collections.Counter(); ipmap = {}
def stream_of(ip):
    # Read again each time (only when an excerpt is about to be written): an address goes to
    # another engine once its engine is gone.
    try:
        ipmap.clear()
        for l in open(OUT + '/ipmap.txt'):
            a = l.split()
            if len(a) >= 3: ipmap[a[1]] = a[2]
    except OSError: pass
    return ipmap.get(ip, ip)
def ev(t, fl, kind, **kw):
    evf.write(json.dumps(dict(t=round(t, 2), ip=fl.ip, port=fl.port, ev=kind, **kw)) + '\n')
def ts33(b, o): return ((b[o] >> 1 & 7) << 30 | b[o+1] << 22 | (b[o+2] >> 1) << 15 | b[o+3] << 7 | b[o+4] >> 1) / 90000.0
class Flow:
    def __init__(s, ip, port):
        s.ip = ip; s.port = port; s.exp = None; s.state = 'head'; s.hb = bytearray(); s.left = 0; s.json = None
        s.tsbuf = bytearray(); s.synced = False; s.raw = False; s.media_bytes = 0
        s.tail = b''
        s.pmt_pid = -1; s.vpid = -1; s.apid = -1; s.layout = None; s.cc = {}
        s.vd = None; s.ap = None; s.last_t = None; s.gap = None
        s.sec = None; s.c = [0, 0, 0, 0, 0, 0]  # bytes, vframes, keys, ccv, cca, syncloss
        s.roll = collections.deque(); s.rollsz = 0; s.dump = None; s.dump_left = 0; s.last_cc_dump = 0
    def lost(s):
        # Data is missing. Video is found again at its next chunk line; anything else (the stat
        # answers of a connection that stays open) at its next answer.
        video = s.state in ('csize', 'cdata', 'ccrlf', 'rawts')
        s.hb = bytearray(); s.tsbuf = bytearray(); s.synced = False; s.tail = b''; s.vd = s.ap = None; s.gap = None
        s.state = 'rawts' if video else 'resync'; s.raw = video
    def flush(s):
        if s.sec is not None and s.c[0]:
            persec.write('%d %s %d %d %s %s %d %d %d %d %d\n' % (s.sec, s.ip, s.port, s.c[0], '%.2f' % s.vd if s.vd is not None else '-', '%.2f' % s.ap if s.ap is not None else '-', s.c[1], s.c[2], s.c[3], s.c[4], s.c[5]))
        s.c = [0, 0, 0, 0, 0, 0]
    def trigger(s, t, why):
        global dumps_total
        if s.dump or dumps_total >= 150: return
        st = stream_of(s.ip)
        if dumps_by[st] >= DUMPS_PER_STREAM: return
        dumps_by[st] += 1; dumps_total += 1
        fn = '%s/dumps/%s_%s_%s_%s.ts' % (OUT, time.strftime('%H%M%S', time.gmtime(t)), st, s.ip.split('.')[-1], why)
        s.dump = open(fn, 'wb'); pre = sum(len(x) for x in s.roll)
        for x in s.roll: s.dump.write(x)
        s.dump_left = ROLL; ev(t, s, 'dump', file=os.path.basename(fn), pre=pre)
    def data(s, t, b):
        # http state machine over a TCP payload
        if s.last_t is not None and t - s.last_t >= 5 and s.state in ('csize', 'cdata', 'ccrlf', 'rawts'):
            s.gap = (s.last_t, t - s.last_t, s.vd)
        s.last_t = t
        sec = int(t)
        if sec != s.sec: s.flush(); s.sec = sec
        s.c[0] += len(b)
        p = 0; n = len(b)
        while p < n:
            st = s.state
            if st == 'skip': return
            if st == 'resync':
                i = b.find(b'HTTP/1.', p)
                if i < 0: return
                s.state = 'head'; p = i; continue
            if st == 'rawts':
                # Joined in the middle of a chunked answer: its chunk lines sit inside the stream and
                # would break packets. One line found, the chunks are followed from there.
                # The engine sends a chunk's line in a packet of its own, after the last chunk's CRLF.
                m = CHUNK_START.match(b, p) if s.tail == b'\r\n' else None
                m = m or CHUNK_LINE.search(b, p)
                if m is None: s.tail = bytes(b[-2:]); s.media(t, b[p:]); return
                s.media(t, b[p:m.start()]); s.left = int(m.group(1), 16); p = m.end()
                s.state = 'cdata' if s.left else 'ctrail'; s.raw = False; s.synced = False; s.tsbuf = bytearray(); s.vd = s.ap = None
                continue
            if st == 'head':
                s.hb += b[p:]; p = n
                if len(s.hb) >= 5 and s.hb[:5] != b'HTTP/':
                    ev(t, s, 'midstream', first=bytes(s.hb[:24]).decode('latin1'))
                    s.state = 'rawts'; s.raw = True; rest = bytes(s.hb); s.hb = bytearray(); s.media(t, rest); return
                he = s.hb.find(b'\r\n\r\n')
                if he < 0:
                    if len(s.hb) > 8192: s.state = 'rawts'; s.raw = True
                    continue
                head = bytes(s.hb[:he]).decode('latin1'); rest = bytes(s.hb[he+4:]); s.hb = bytearray()
                lines = head.split('\r\n'); hd = {k.lower(): v for k, v in (l.split(': ', 1) for l in lines[1:] if ': ' in l)}
                s.status = lines[0]; ctype = hd.get('content-type', '')
                if 'chunked' in hd.get('transfer-encoding', ''):
                    s.state = 'csize'; s.reset_ts(); ev(t, s, 'video_response', status=lines[0], ctype=ctype)
                else:
                    s.left = int(hd.get('content-length', '0')); s.json = bytearray(); s.state = 'body'; s.isjson = 'json' in ctype
                    if not s.isjson or ' 200' not in lines[0]: ev(t, s, 'other_response', status=lines[0], ctype=ctype, len=s.left)
                    if 'content-length' not in hd: s.state = 'skip'   # its body runs to the end of the connection
                    elif s.left == 0: s.state = 'head'
                b = rest; p = 0; n = len(b); continue
            if st == 'body':
                k = min(s.left, n - p)
                if len(s.json) < 8192: s.json += b[p:p+k]
                p += k; s.left -= k
                if s.left == 0:
                    s.state = 'head'; s.body_done(t)
                continue
            if st == 'csize':
                e = b.find(b'\r\n', p)
                if e < 0: s.hb += b[p:]; p = n;
                else:
                    line = bytes(s.hb) + b[p:e]; s.hb = bytearray(); p = e + 2
                    try: s.left = int(line.split(b';')[0], 16)
                    except ValueError:
                        ev(t, s, 'chunk_desync', line=line[:20].decode('latin1')); s.state = 'rawts'; s.raw = True; s.synced = False; s.vd = s.ap = None; s.hb = bytearray(); continue
                    if s.left == 0: s.state = 'ctrail'; ev(t, s, 'video_end', media_bytes=s.media_bytes, vpts=s.vd)
                    else: s.state = 'cdata'
                if len(s.hb) > 64: s.state = 'rawts'; s.raw = True
                continue
            if st == 'cdata':
                k = min(s.left, n - p); s.media(t, b[p:p+k]); p += k; s.left -= k
                if s.left == 0: s.state = 'ccrlf'; s.left = 2
                continue
            if st == 'ccrlf':
                k = min(s.left, n - p); p += k; s.left -= k
                if s.left == 0: s.state = 'csize'
                continue
            if st == 'ctrail':
                k = min(2, n - p); p += k; s.state = 'head'; continue
    def body_done(s, t):
        if not s.isjson:
            ev(t, s, 'body', text=bytes(s.json[:200]).decode('latin1')); return
        try: r = json.loads(bytes(s.json))
        except ValueError: return
        r = r.get('response') if isinstance(r, dict) and 'response' in r else r
        if isinstance(r, dict) and ('status' in r or 'livepos' in r):
            lp = r.get('livepos') or {}
            statf.write(json.dumps([round(t, 1), s.ip, r.get('status'), r.get('peers'), r.get('speed_down'), r.get('speed_up'), r.get('downloaded'), r.get('progress'), lp.get('pos'), lp.get('last'), lp.get('live_first'), lp.get('live_last'), lp.get('first_ts'), lp.get('last_ts'), lp.get('buffer_pieces'), r.get('is_live')]) + '\n')
        elif isinstance(r, dict): ev(t, s, 'json', body=json.dumps(r)[:300])
        else: ev(t, s, 'json', body=bytes(s.json[:200]).decode('latin1'))
    def reset_ts(s):
        s.tsbuf = bytearray(); s.synced = False; s.cc = {}; s.media_bytes = 0; s.vd = None; s.ap = None; s.layout = None; s.pmt_pid = s.vpid = s.apid = -1; s.gap = None
        s.roll.clear(); s.rollsz = 0
    def media(s, t, b):
        s.media_bytes += len(b)
        s.roll.append(b); s.rollsz += len(b)
        while s.rollsz > ROLL and len(s.roll) > 1: s.rollsz -= len(s.roll.popleft())
        if s.dump:
            s.dump.write(b); s.dump_left -= len(b)
            if s.dump_left <= 0: s.dump.close(); s.dump = None
        buf = s.tsbuf; buf += b
        while True:
            if not s.synced:
                L = len(buf); p = buf.find(b'G')
                while p >= 0 and p + 376 < L and not (buf[p+188] == 0x47 and buf[p+376] == 0x47): p = buf.find(b'G', p + 1)
                if p < 0 or p + 376 >= L:
                    if L > 4096: del buf[:L - 600]
                    return
                del buf[:p]; s.synced = True; s.cc = {}
            n = len(buf) // 188
            if n == 0: return
            blk = bytes(buf[:n*188]); del buf[:n*188]
            sy = blk[::188]
            if sy.count(b'G') != n:
                bad = next(i for i, x in enumerate(sy) if x != 0x47)
                s.proc(t, blk[:bad*188], bad)
                s.c[5] += 1; s.synced = False
                if not s.raw: ev(t, s, 'sync_loss', vpts=s.vd)
                buf[:0] = blk[bad*188+1:]
                continue
            s.proc(t, blk, n)
    def proc(s, t, blk, n):
        s1 = blk[1::188]; s2 = blk[2::188]; s3 = blk[3::188]; vpid = s.vpid; apid = s.apid; pmt = s.pmt_pid; cc = s.cc; c = s.c
        for i in range(n):
            b1 = s1[i]; pid = ((b1 & 31) << 8) | s2[i]
            if pid == vpid or pid == apid:
                b3 = s3[i]
                if b3 & 16:
                    k = b3 & 15; e = cc.get(pid)
                    if e is not None and k != e and k != ((e - 1) & 15):
                        c[3 if pid == vpid else 4] += 1
                        if t - s.last_cc_dump > 60: s.last_cc_dump = t; ev(t, s, 'cc_error', pid=pid, vpts=s.vd); s.trigger(t, 'cc')
                    cc[pid] = (k + 1) & 15
                    if b1 & 64:
                        o = i * 188; pay = o + 4
                        if b3 & 32: pay += 1 + blk[o+4]
                        if pay + 19 <= o + 188 and blk[pay:pay+3] == b'\0\0\1':
                            fl = blk[pay+7]
                            if fl & 0x80:
                                x = ts33(blk, pay + 14) if fl & 0x40 else ts33(blk, pay + 9)
                                if pid == vpid:
                                    c[1] += 1
                                    d = blk[pay + 9 + blk[pay+8]: o + 188]; j = d.find(b'\0\0\1'); key = False
                                    while j >= 0 and j + 4 < len(d):
                                        h = d[j+3]
                                        if s.vtype == 'hevc':
                                            if 32 <= (h >> 1 & 63) <= 34 or 16 <= (h >> 1 & 63) <= 21: key = True; break
                                        elif (h & 31) in (5, 7): key = True; break
                                        j = d.find(b'\0\0\1', j + 3)
                                    c[2] += key
                                    if s.gap:
                                        g = s.gap; s.gap = None; ev(t, s, 'gap', start=round(g[0], 2), dur=round(g[1], 2), vpts_before=g[2], vpts_after=x)
                                        if g[1] >= 10: s.trigger(t, 'gap')
                                    if s.vd is not None:
                                        dd = x - s.vd
                                        if dd > 1.0 or dd < -0.5:
                                            ev(t, s, 'vjump', frm=s.vd, to=x, d=round(dd, 2))
                                            if abs(dd) >= 2: s.trigger(t, 'jump')
                                    s.vd = x
                                else:
                                    if s.ap is not None and (x - s.ap > 1.0 or x - s.ap < -0.5): ev(t, s, 'ajump', frm=s.ap, to=x, d=round(x - s.ap, 2))
                                    s.ap = x
            elif (pid == 0 or pid == pmt) and b1 & 64:
                o = i * 188; b3 = s3[i]; pay = o + 4
                if b3 & 32: pay += 1 + blk[o+4]
                if not b3 & 16 or pay + 1 >= o + 188: continue
                q = pay + 1 + blk[pay]
                if q + 12 > o + 188: continue
                sl = ((blk[q+1] & 15) << 8 | blk[q+2]); end = min(q + 3 + sl - 4, o + 188)
                if pid == 0 and blk[q] == 0:
                    j = q + 8
                    while j + 4 <= end:
                        if blk[j] << 8 | blk[j+1]: s.pmt_pid = pmt = (blk[j+2] & 31) << 8 | blk[j+3]; break
                        j += 4
                elif pid == pmt and blk[q] == 2:
                    j = q + 12 + ((blk[q+10] & 15) << 8 | blk[q+11]); es = []
                    while j + 5 <= end:
                        es.append('%d:%s' % ((blk[j+1] & 31) << 8 | blk[j+2], ST.get(blk[j], hex(blk[j])))); j += 5 + ((blk[j+3] & 15) << 8 | blk[j+4])
                    lay = ' '.join(es)
                    if lay != s.layout:
                        ev(t, s, 'pmt', old=s.layout, new=lay, vpts=s.vd)
                        if s.layout is not None: s.trigger(t, 'pmt')
                        s.layout = lay; v = [e for e in es if e.split(':')[1] in ('h264', 'hevc', 'mpeg2')]; a = [e for e in es if e.split(':')[1] in ('aac', 'mp3', 'ac3', 'latm')]
                        s.vpid = vpid = int(v[0].split(':')[0]) if v else -1; s.vtype = v[0].split(':')[1] if v else None
                        s.apid = apid = int(a[0].split(':')[0]) if a else -1
flows = {}
gh = rd.read(24)
if len(gh) < 24: sys.exit(0)
nano = struct.unpack('<I', gh[:4])[0] == 0xa1b23c4d
lastsec = 0; npk = 0
while True:
    h = rd.read(16)
    if len(h) < 16: break
    s_, us, cl, ol = struct.unpack('<IIII', h); d = rd.read(cl)
    t = s_ + us / (1e9 if nano else 1e6); npk += 1
    if s_ != lastsec:
        lastsec = s_
        for f in flows.values():
            if f.sec is not None and f.sec != s_: f.flush(); f.sec = s_
        if s_ % 5 == 0: persec.flush(); statf.flush()
        if time.time() > END: break
    if cl < 54 or d[12:14] != b'\x08\x00': continue
    ihl = (d[14] & 15) * 4; tot = (d[16] << 8) | d[17]; o = 14 + ihl
    sp = (d[o] << 8) | d[o+1]; dp = (d[o+2] << 8) | d[o+3]; seq = struct.unpack('>I', d[o+4:o+8])[0]; fl = d[o+13]; doff = (d[o+12] >> 4) * 4
    pl = d[o+doff:14+tot]
    ip = '%d.%d.%d.%d' % tuple(d[26:30]); key = (ip, dp)
    f = flows.get(key)
    if f is None and not pl and not fl & 2: continue
    if fl & 2 or f is None:
        f = flows[key] = Flow(ip, dp); f.exp = (seq + 1) & 0xffffffff if fl & 2 else seq
    if pl:
        diff = (seq - f.exp) & 0xffffffff
        begin = seq
        if diff:
            if diff > 0x80000000:
                over = (f.exp - seq) & 0xffffffff
                if over >= len(pl): pl = b''
                else: pl = pl[over:]; begin = f.exp
            else:
                ev(t, f, 'capture_gap', lost=diff); f.lost()
        if pl:
            f.exp = (begin + len(pl)) & 0xffffffff
            try: f.data(t, pl)
            except Exception as e:
                ev(t, f, 'analyzer_error', err=repr(e)[:200]); f.lost()
    if fl & 5:
        if f.media_bytes or f.state != 'head': ev(t, f, 'close', flags=fl, state=f.state, media_bytes=f.media_bytes, vpts=f.vd)
        f.flush()
        if f.dump: f.dump.close()
        flows.pop(key, None)
for f in flows.values(): f.flush()
persec.flush(); statf.flush()
