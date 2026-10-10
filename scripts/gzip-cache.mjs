// Converts recorded answers (*.json) of a cache directory to the gzipped form (*.json.gz) the client writes now.
// Usage: node scripts/gzip-cache.mjs <cache dir>…
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

let n = 0;
let before = 0;
let after = 0;
const walk = (dir) => {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (f.endsWith('.json')) {
      const raw = readFileSync(p, 'utf8');
      const gz = gzipSync(JSON.stringify(JSON.parse(raw)));
      writeFileSync(`${p}.gz`, gz);
      unlinkSync(p);
      n++;
      before += raw.length;
      after += gz.length;
    }
  }
};
for (const d of process.argv.slice(2)) walk(d);
console.log(`${n} entries: ${(before / 1e6).toFixed(1)} MB → ${(after / 1e6).toFixed(1)} MB`);
