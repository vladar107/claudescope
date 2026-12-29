import sys, re, mmap, os, collections, json
pat = re.compile(rb'"([A-Za-z_0-9]+)":"([A-Za-z0-9+/=]{1000,})"')
tot = 0; b64 = collections.Counter(); cnt = collections.Counter(); lines = 0; big = 0; types = collections.Counter(); tur = 0
sizes = []
for path in sys.argv[1:]:
    size = os.path.getsize(path); tot += size
    with open(path, 'rb') as f:
        mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
        for m in pat.finditer(mm):
            k = m.group(1).decode(); b64[k] += len(m.group(2)); cnt[k] += 1
        pos = 0
        while True:
            nl = mm.find(b'\n', pos)
            end = nl if nl != -1 else len(mm)
            if end > pos:
                lines += 1; n = end - pos; sizes.append(n)
                if n > 1_000_000: big += 1
                i = mm.find(b'"toolUseResult":', pos, end)
                if i != -1: tur += end - i
            if nl == -1: break
            pos = nl + 1
        mm.close()
sizes.sort()
print('files', len(sys.argv)-1, 'bytes %.0f MB' % (tot/1e6), 'lines', lines, 'lines>1MB', big)
print('line size p50 %d p90 %d p99 %d max %d' % (sizes[len(sizes)//2], sizes[int(len(sizes)*.9)], sizes[int(len(sizes)*.99)], sizes[-1]))
print('bytes in lines >1MB: %.0f MB' % (sum(s for s in sizes if s > 1_000_000)/1e6))
print('bytes from "toolUseResult" key to end of line: %.0f MB (%.0f%%)' % (tur/1e6, 100*tur/tot))
for k, v in b64.most_common(8):
    print('long base64 under key %-14s %6d values %8.0f MB (%.0f%%)' % (k, cnt[k], v/1e6, 100*v/tot))
print('all long base64: %.0f MB (%.0f%%)' % (sum(b64.values())/1e6, 100*sum(b64.values())/tot))
