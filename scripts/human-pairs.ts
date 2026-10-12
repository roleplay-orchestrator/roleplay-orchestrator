/**
 * Picks blind pairs for a human evaluator from a run directory and writes:
 *   <out>/pairs.json  — what the page shows: pair id, scenario title, setting, transcripts A and B (no mode or model names);
 *   <out>/key.json    — pair id → which record is A and which is B (stays in the repository, never in the page);
 *   <out>/eval.html   — the page (scripts/eval-page.ts: texts split into turns with a note under each); --title, --heading, --lead set its text.
 *
 *   npx tsx scripts/human-pairs.ts <run dir>[,<run dir>…] <out dir> --pairs baseline:ensemble-i=3,baseline-guard:ensemble-i=3 [--seed 1] [--turns 4]
 *
 * --turns N keeps only the opening and the first N turns of each transcript (long sessions are too much to read).
 * Pairs come from the same scenario, model and run index; scenarios and models are spread out.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunDir, type RunRecord } from '../src/bench/records.ts';
import { loadScenarios } from '../src/bench/scenario.ts';
import { buildEvalPage, DEFAULT_TEXT } from './eval-page.ts';

const args = process.argv.slice(2);
const flag = (n: string): string | undefined => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const spec = flag('pairs') ?? 'baseline:ensemble-i=3';
let seed = Number(flag('seed') ?? 1);
const turns = flag('turns');
const page = { title: flag('title') ?? DEFAULT_TEXT.title, heading: flag('heading') ?? DEFAULT_TEXT.heading, lead: flag('lead') ?? DEFAULT_TEXT.lead, placeholder: flag('placeholder') ?? DEFAULT_TEXT.placeholder };
const [dir, out] = args;
if (!dir || !out) throw new Error('usage: human-pairs.ts <run dir> <out dir> --pairs a:b=n,…');
const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % 1_000_000) / 1_000_000;

const scenarios = new Map(loadScenarios('scenarios').map((s) => [s.id, s]));
const records = dir.split(',').flatMap((d) => new RunDir(d).records()).filter((r) => r.completed);
const byKey = new Map(records.map((r) => [`${r.scenario}|${r.modelAlias}|${r.run}|${r.mode}`, r]));
const within = (stepId: string) => !turns || stepId === 'start' || Number(stepId.replace(/^t/, '')) <= Number(turns);
const text = (r: RunRecord) => r.transcript.filter((e) => within(e.stepId)).map((e) => ({ kind: e.kind, text: e.text, turn: e.stepId === 'start' ? undefined : e.stepId }));

const pairs: unknown[] = [];
const key: Record<string, unknown> = {};
const used = new Set<string>();
for (const part of spec.split(',')) {
  const [modes, nStr] = part.split('=');
  const [ma, mb] = modes!.split(':');
  const cands = records.filter((r) => r.mode === ma && byKey.has(`${r.scenario}|${r.modelAlias}|${r.run}|${mb}`));
  // Spread over scenarios and models: shuffle, then prefer combinations not used yet.
  const shuffled = cands.map((r) => ({ r, k: rnd() })).sort((x, y) => x.k - y.k).map((x) => x.r);
  const picked: RunRecord[] = [];
  for (const r of shuffled) {
    if (picked.length >= Number(nStr)) break;
    if (picked.some((p) => p.scenario === r.scenario || p.modelAlias === r.modelAlias) && shuffled.length > Number(nStr) * 2) continue;
    if (used.has(`${r.scenario}|${r.modelAlias}|${r.run}`)) continue;
    picked.push(r);
  }
  for (const a of picked) {
    const b = byKey.get(`${a.scenario}|${a.modelAlias}|${a.run}|${mb}`)!;
    used.add(`${a.scenario}|${a.modelAlias}|${a.run}`);
    const swap = rnd() < 0.5;
    const [x, y] = swap ? [b, a] : [a, b];
    const id = `p${pairs.length + 1}`;
    const s = scenarios.get(a.scenario)!;
    pairs.push({ id, title: s.title, setting: s.world.setting, A: text(x), B: text(y) });
    key[id] = { A: x.key, B: y.key, modes: [x.mode, y.mode], model: a.modelAlias, scenario: a.scenario };
  }
}
// Final order is shuffled so pairs of one comparison are not grouped.
const order = pairs.map((p, i) => ({ p, k: rnd(), i })).sort((x, y) => x.k - y.k);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'pairs.json'), JSON.stringify(order.map((o, n) => ({ ...(o.p as object), id: `p${n + 1}` })), null, 1));
writeFileSync(join(out, 'key.json'), JSON.stringify(Object.fromEntries(order.map((o, n) => [`p${n + 1}`, key[`p${o.i + 1}`]])), null, 1));
const shown = order.map((o, n) => ({ ...(o.p as object), id: `p${n + 1}` }));
writeFileSync(join(out, 'eval.html'), buildEvalPage(shown, page));
console.log(`${pairs.length} pair(s) → ${out}`);
