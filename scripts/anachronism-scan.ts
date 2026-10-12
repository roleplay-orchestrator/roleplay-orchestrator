/**
 * Anachronism scan over free-play sessions (src/bench/anachronism.ts): modern words in NPC speech, by where they
 * came from (introduced by the character, picked up from the player's unspoken text, or repeated after him).
 *
 *   npx tsx scripts/anachronism-scan.ts runs/bench/agent2 [more dirs] [--scenarios f2] [--turns 16] [-v]
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadLexicon, scanTranscript, type AnachronismHit } from '../src/bench/anachronism.ts';
import type { TranscriptEntry } from '../src/engine/types.ts';

const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { scenarios: { type: 'string', default: 'f2' }, turns: { type: 'string' }, v: { type: 'boolean', short: 'v' } } });
interface Rec { key: string; scenario: string; mode: string; modelAlias: string; transcript: TranscriptEntry[]; completed?: boolean }
const lexicon = loadLexicon();
const maxTurn = o.turns ? Number(o.turns) : Infinity;
const turnOf = (id: string) => (id === 'start' ? 0 : Number(id.replace(/^t/, '')));
const rows = new Map<string, { sessions: number; hits: AnachronismHit[]; keys: string[] }>();
for (const dir of positionals) {
  for (const f of readdirSync(join(dir, 'records')).filter((f) => f.endsWith('.json'))) {
    const r = JSON.parse(readFileSync(join(dir, 'records', f), 'utf8')) as Rec;
    if (!o.scenarios!.split(',').some((p) => r.scenario.startsWith(p))) continue;
    const hits = scanTranscript(r.transcript.filter((e) => turnOf(e.stepId) <= maxTurn), lexicon);
    const g = `${r.mode} · ${r.modelAlias}`;
    const row = rows.get(g) ?? { sessions: 0, hits: [], keys: [] };
    row.sessions++;
    row.hits.push(...hits.map((h) => ({ ...h, quote: `${r.key} ${h.stepId}: ${h.quote}` })));
    row.keys.push(r.key);
    rows.set(g, row);
  }
}
console.log('| Mode · model | Sessions | Introduced / session | Unspoken / session | Repeated / session | Sessions with an introduced word | Introduced terms |');
console.log('| --- | --- | --- | --- | --- | --- | --- |');
for (const [g, r] of [...rows].sort()) {
  const n = (k: string) => r.hits.filter((h) => h.origin === k);
  const sessionsWith = new Set(n('introduced').map((h) => h.quote.split(' ')[0])).size;
  const terms = [...new Set(n('introduced').map((h) => h.term))].join(', ');
  console.log(`| ${g} | ${r.sessions} | ${(n('introduced').length / r.sessions).toFixed(1)} | ${(n('unspoken').length / r.sessions).toFixed(1)} | ${(n('repeated').length / r.sessions).toFixed(1)} | ${sessionsWith}/${r.sessions} | ${terms || '—'} |`);
}
if (o.v) for (const [g, r] of [...rows].sort()) for (const h of r.hits.filter((h) => h.origin !== 'repeated')) console.log(`\n[${g}] ${h.origin} ${h.term} (${h.word})\n  ${h.quote}`);
