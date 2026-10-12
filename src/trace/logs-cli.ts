/**
 * Reads a trace file and prints the readable log (docs/logging.md), optionally following it as it grows — the
 * usual way to watch a running game or server from a second terminal.
 *
 *   npm run logs -- [<trace.jsonl>] [--follow] [--show brief|debug|all|<categories>] [--last 20]
 *
 * Without a file it takes the most recently changed *trace.jsonl under data/logs and data/play.
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync, watchFile } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { PrettyLog, parseShow } from './pretty.ts';
import type { Span } from './trace.ts';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: { follow: { type: 'boolean', short: 'f', default: false }, show: { type: 'string' }, last: { type: 'string' }, 'no-color': { type: 'boolean', default: false } },
});

function newest(): string | undefined {
  const files: { f: string; t: number }[] = [];
  for (const dir of ['data/logs', 'data/play']) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) if (f.endsWith('trace.jsonl')) files.push({ f: join(dir, f), t: statSync(join(dir, f)).mtimeMs });
  }
  return files.sort((a, b) => b.t - a.t)[0]?.f;
}

const file = positionals[0] ?? newest();
if (!file || !existsSync(file)) {
  console.error('usage: npm run logs -- <trace.jsonl> [--follow] [--show brief|debug|all|<categories>] (no trace file found under data/logs or data/play)');
  process.exit(1);
}
const log = new PrettyLog((t) => process.stdout.write(t), { show: parseShow(o.show ?? process.env.RO_LOG_SHOW, 'brief'), color: !!process.stdout.isTTY && !o['no-color'] && !process.env.NO_COLOR });
console.log(`— ${file}${o.follow ? ' (following; Ctrl+C to stop)' : ''}`);

let offset = 0;
let rest = '';
function readMore(): Span[] {
  const size = statSync(file!).size;
  if (size < offset) offset = 0;
  if (size === offset) return [];
  const fd = openSync(file!, 'r');
  const buf = Buffer.alloc(size - offset);
  readSync(fd, buf, 0, buf.length, offset);
  closeSync(fd);
  offset = size;
  const text = rest + buf.toString('utf8');
  const lines = text.split('\n');
  rest = lines.pop() ?? '';
  const spans: Span[] = [];
  for (const l of lines) {
    try {
      spans.push(JSON.parse(l) as Span);
    } catch {
      // a line still being written
    }
  }
  return spans;
}

let first = readMore();
// --last N: only the last N turns of what is already there.
if (o.last) {
  const starts = first.map((s, i) => (s.kind === 'note' && s.name === 'turn' ? i : -1)).filter((i) => i >= 0);
  const from = starts.at(-Number(o.last));
  if (from !== undefined) first = first.slice(from);
}
for (const s of first) log.replay(s);
if (o.follow) watchFile(file, { interval: 400 }, () => readMore().forEach((s) => log.replay(s)));
