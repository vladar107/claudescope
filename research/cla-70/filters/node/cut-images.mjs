// cut-images: copies JSONL files to stdout and empties every long base64 "data" string.
// A value is cut when it follows `"data":"`, is at least 1000 bytes long and holds base64 characters only.
// CHECK=edges validates only the first and last 512 bytes plus "no space inside" (the in-server prototype).
import { createReadStream, writeSync } from 'node:fs';

const KEY = Buffer.from('"data":"');
const MIN_CUT = 1000;
const QUOTE = 0x22;
const NEWLINE = 0x0a;
const EDGES = process.env.CHECK === 'edges';
const TABLE = new Uint8Array(256);
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=') TABLE[c.charCodeAt(0)] = 1;

function allBase64(line, start, end) {
  if (EDGES) {
    for (let i = start; i < Math.min(end, start + 512); i++) if (!TABLE[line[i]]) return false;
    for (let i = Math.max(start, end - 512); i < end; i++) if (!TABLE[line[i]]) return false;
    const space = line.indexOf(0x20, start);
    return space === -1 || space >= end;
  }
  for (let i = start; i < end; i++) if (!TABLE[line[i]]) return false;
  return true;
}

const pending = [];
let pendingBytes = 0;
function write(buf) {
  pending.push(buf);
  pendingBytes += buf.length;
  if (pendingBytes >= 1 << 20) flush();
}
function flush() {
  if (pendingBytes === 0) return;
  const all = Buffer.concat(pending);
  for (let done = 0; done < all.length; ) done += writeSync(1, all, done);
  pending.length = 0;
  pendingBytes = 0;
}

function cut(line) {
  let from = 0;
  let at = line.indexOf(KEY);
  while (at !== -1) {
    const start = at + KEY.length;
    const end = line.indexOf(QUOTE, start);
    if (end === -1) break;
    if (end - start >= MIN_CUT && allBase64(line, start, end)) {
      write(line.subarray(from, start));
      from = end;
    }
    at = line.indexOf(KEY, end + 1);
  }
  write(line.subarray(from));
}

for (const path of process.argv.slice(2)) {
  let parts = [];
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
    let start = 0;
    for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
      parts.push(chunk.subarray(start, end + 1));
      cut(parts.length === 1 ? parts[0] : Buffer.concat(parts));
      parts = [];
      start = end + 1;
    }
    if (start < chunk.length) parts.push(Buffer.from(chunk.subarray(start)));
  }
  if (parts.length > 0) cut(Buffer.concat(parts));
}
flush();
