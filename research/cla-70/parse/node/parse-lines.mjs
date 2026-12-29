// parse-lines: parses every line of the given JSONL files with JSON.parse and prints the totals.
import { readFileSync } from 'node:fs';
let lines = 0, bytes = 0, failed = 0;
for (const path of process.argv.slice(2)) {
  const data = readFileSync(path);
  let start = 0;
  while (start < data.length) {
    let end = data.indexOf(0x0a, start);
    if (end === -1) end = data.length;
    if (end > start) {
      try { JSON.parse(data.toString('utf8', start, end)); } catch { failed += 1; }
      lines += 1;
      bytes += end - start;
    }
    start = end + 1;
  }
}
console.log(`lines ${lines} bytes ${bytes} failed ${failed}`);
