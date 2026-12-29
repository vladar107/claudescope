// Asks two routes over and over and reports how long each answer took.
import { get } from 'node:http';
const [port] = process.argv.slice(2);
const paths = { list: '/api/sessions?limit=50', system: '/api/system' };
const times = { list: [], system: [] };
let stop = false;
function ask(path) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    const req = get({ host: '127.0.0.1', port, path }, (res) => {
      res.resume();
      res.on('end', () => resolve(Number(process.hrtime.bigint() - start) / 1e6));
    });
    req.on('error', () => resolve(-1));
  });
}
async function loop(name) {
  while (!stop) {
    const ms = await ask(paths[name]);
    if (ms >= 0) times[name].push(ms);
    await new Promise((r) => setTimeout(r, 50));
  }
}
process.on('message', (m) => {
  if (m === 'reset') for (const k of Object.keys(times)) times[k] = [];
  if (m === 'stop') {
    stop = true;
    const out = {};
    for (const [name, xs] of Object.entries(times)) {
      const s = [...xs].sort((a, b) => a - b);
      const q = (p) => s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
      out[name] = { n: s.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s.at(-1) ?? 0 };
    }
    process.send(out, () => process.exit(0));
  }
});
loop('list');
loop('system');
