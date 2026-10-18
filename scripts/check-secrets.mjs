#!/usr/bin/env node
/**
 * Secret scanner (Stage 0, NFR-7). Scans staged files (pre-commit) or given paths for known secret shapes.
 *   node scripts/check-secrets.mjs            # staged files
 *   node scripts/check-secrets.mjs <files...> # explicit files
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const PATTERNS = [
  ['OpenAI-style key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['Anthropic key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['BlockRun API key', /brk_live_[A-Za-z0-9_-]{8,}/],
  ['GitHub token', /gh[pousr]_[A-Za-z0-9]{30,}/],
  ['GitHub fine-grained token', /github_pat_[A-Za-z0-9_]{30,}/],
  ['Google API key', /AIza[0-9A-Za-z_-]{30,}/],
  ['Private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['Token in git URL', /https:\/\/[^\s:@/]+:[^\s@/]{12,}@github\.com/],
  ['OpenRouter key', /sk-or-v1-[A-Za-z0-9]{20,}/],
];

const files = process.argv.length > 2
  ? process.argv.slice(2)
  : execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACM', '-z'], { encoding: 'utf8', maxBuffer: 1 << 30 }).split('\0').filter(Boolean);

let found = 0;
for (const f of files) {
  if (!existsSync(f) || statSync(f).isDirectory() || statSync(f).size > 5_000_000) continue;
  if (/\.(png|jpe?g|webp|gif|charx|risum|zip|bin)$/i.test(f)) continue;
  // Recorded model answers are gzipped JSON: scan their text too.
  const text = f.endsWith('.gz') ? gunzipSync(readFileSync(f)).toString('utf8') : readFileSync(f, 'utf8');
  text.split('\n').forEach((line, i) => {
    for (const [name, re] of PATTERNS) {
      if (re.test(line)) {
        found++;
        console.error(`✖ ${f}:${i + 1}: possible ${name}`);
      }
    }
  });
}
if (found) {
  console.error(`\n${found} possible secret(s) found. Move them to .env (gitignored) or mask them.`);
  process.exit(1);
}
