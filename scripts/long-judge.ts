/**
 * Judges long-game memory variants that branch from one shared history (docs/research/long-game.md):
 * - continuity: the contradictions of each continuation with the shared history;
 * - pairs: each variant's continuation against the base (full history), blind, in both orders
 *   (a winner counts only if both orders agree; otherwise it is a tie).
 * The shared history opens every prompt, so the provider caches it across the calls of one base.
 *
 *   npx tsx scripts/long-judge.ts runs/bench/long1 [--model luna] [--base baseline-plan] [--from 33] [--parallel 4]
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { Tracer } from '../src/trace/trace.ts';
import { pool } from '../src/bench/runner.ts';
import { renderTranscript, type TranscriptEntry } from '../src/engine/types.ts';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: { model: { type: 'string', default: 'luna' }, base: { type: 'string', default: 'baseline-plan' }, from: { type: 'string', default: '33' }, parallel: { type: 'string', default: '4' } },
});
const dir = positionals[0];
if (!dir) throw new Error('usage: long-judge.ts <run dir>');
const from = Number(o.from);

interface Rec { key: string; scenario: string; mode: string; modelAlias: string; run: number; transcript: TranscriptEntry[] }
const records: Rec[] = readdirSync(join(dir, 'records'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(dir, 'records', f), 'utf8')) as Rec);

const turnOf = (e: TranscriptEntry) => (e.stepId === 'start' ? 0 : Number(e.stepId.replace(/^t/, '')));
const historyOf = (r: Rec) => r.transcript.filter((e) => turnOf(e) < from);
const continuationOf = (r: Rec) => {
  const out: string[] = [];
  for (const e of r.transcript.filter((x) => turnOf(x) >= from)) out.push(e.kind === 'player' ? `[${e.stepId}]\n> ${e.text}` : e.text);
  return out.join('\n\n---\n\n');
};

const config = Config.load({});
const llm = config.createClient({ cacheMode: 'auto', cacheDir: join(dir, 'cache') });
const prompts = PromptLibrary.load('prompts');
const tracer = new Tracer(join(dir, 'judge-trace.jsonl'));
const spec = config.model(o.model!);
const role = config.role('judge');

const Score = z.object({ memory: z.number(), consistency: z.number(), characters: z.number(), agency: z.number(), prose: z.number(), overall: z.number() });
const PairZ = z.object({ winner: z.enum(['A', 'B', 'tie']), scores: z.object({ A: Score, B: Score }), reason: z.string() });
const ContZ = z.object({ contradictions: z.array(z.object({ turn: z.string(), quote: z.string(), conflicts_with: z.string(), severity: z.enum(['minor', 'major']) })) });

const ask = async <T>(prompt: string, schema: z.ZodType<T>, name: string): Promise<T> =>
  (await llm.chatJSON(spec, { messages: [{ role: 'user', content: prompt }], params: { ...role.params, temperature: 0 } }, schema, { role: `judge:${name}`, tracer, fallbacks: role.fallbacks, schemaName: name })).data;

const player = 'Nao';
const groups = new Map<string, Rec[]>();
for (const r of records) {
  const g = `${r.scenario}|${r.modelAlias}|${r.run}`;
  groups.set(g, [...(groups.get(g) ?? []), r]);
}

type Job = { kind: 'continuity'; rec: Rec; history: string } | { kind: 'pair'; base: Rec; variant: Rec; history: string };
const jobs: Job[] = [];
for (const [g, rs] of groups) {
  const base = rs.find((r) => r.mode === o.base);
  if (!base) {
    console.warn(`no ${o.base} record in ${g}`);
    continue;
  }
  const history = renderTranscript(historyOf(base));
  for (const r of rs) {
    if (renderTranscript(historyOf(r)) !== history) console.warn(`${r.key}: history before t${from} differs from the base (not a branch of it)`);
    jobs.push({ kind: 'continuity', rec: r, history });
    if (r !== base) jobs.push({ kind: 'pair', base, variant: r, history });
  }
}

const outFile = join(dir, 'judgments', 'long-judge.json');
mkdirSync(join(dir, 'judgments'), { recursive: true });
const results: Record<string, unknown> = existsSync(outFile) ? JSON.parse(readFileSync(outFile, 'utf8')) : {};

await pool(jobs, Number(o.parallel), async (j) => {
  try {
    if (j.kind === 'continuity') {
      const prompt = prompts.render('judge.continuity', { player, history: j.history, continuation: continuationOf(j.rec) }).text;
      results[`continuity|${j.rec.key}`] = await ask(prompt, ContZ, 'continuity');
    } else {
      const [a, b] = [continuationOf(j.base), continuationOf(j.variant)];
      const fwd = await ask(prompts.render('judge.continuation', { player, history: j.history, A: a, B: b }).text, PairZ, 'continuation');
      const rev = await ask(prompts.render('judge.continuation', { player, history: j.history, A: b, B: a }).text, PairZ, 'continuation');
      // In fwd the base is A; in rev the base is B.
      const w1 = fwd.winner === 'tie' ? 'tie' : fwd.winner === 'A' ? 'base' : 'variant';
      const w2 = rev.winner === 'tie' ? 'tie' : rev.winner === 'B' ? 'base' : 'variant';
      results[`pair|${j.variant.key}`] = { base: j.base.key, variant: j.variant.key, winner: w1 === w2 ? w1 : 'tie', orders: [w1, w2], base_scores: [fwd.scores.A, rev.scores.B], variant_scores: [fwd.scores.B, rev.scores.A], reasons: [fwd.reason, rev.reason] };
    }
  } catch (e) {
    console.error(`${j.kind} ${j.kind === 'continuity' ? j.rec.key : j.variant.key}: ${(e as Error).message.slice(0, 200)}`);
  }
});
writeFileSync(outFile, JSON.stringify(results, null, 1));

// Summary by mode.
const modes = [...new Set(records.map((r) => r.mode))].sort();
const mean = (xs: number[]) => (xs.length ? (xs.reduce((s, x) => s + x, 0) / xs.length).toFixed(2) : '—');
console.log('| Mode | Continuations | Contradictions per continuation (major) | vs base: wins / losses / ties | memory | consistency | overall (variant vs base) |');
console.log('| --- | --- | --- | --- | --- | --- | --- |');
for (const m of modes) {
  const rs = records.filter((r) => r.mode === m);
  const cont = rs.map((r) => results[`continuity|${r.key}`] as z.infer<typeof ContZ> | undefined).filter(Boolean) as z.infer<typeof ContZ>[];
  const all = cont.map((c) => c.contradictions.length);
  const major = cont.map((c) => c.contradictions.filter((x) => x.severity === 'major').length);
  const pairs = rs.map((r) => results[`pair|${r.key}`] as { winner: string; base_scores: z.infer<typeof Score>[]; variant_scores: z.infer<typeof Score>[] } | undefined).filter(Boolean) as { winner: string; base_scores: z.infer<typeof Score>[]; variant_scores: z.infer<typeof Score>[] }[];
  const crit = (k: keyof z.infer<typeof Score>) =>
    pairs.length ? `${mean(pairs.flatMap((p) => p.variant_scores.map((s) => s[k])))} vs ${mean(pairs.flatMap((p) => p.base_scores.map((s) => s[k])))}` : '—';
  const w = (x: string) => pairs.filter((p) => p.winner === x).length;
  console.log(`| ${m} | ${rs.length} | ${mean(all)} (${mean(major)}) | ${pairs.length ? `${w('variant')} / ${w('base')} / ${w('tie')}` : '—'} | ${crit('memory')} | ${crit('consistency')} | ${crit('overall')} |`);
}
console.log(`\n${llm.totals.calls} call(s), $${llm.totals.costUsd.toFixed(4)} · ${outFile}`);
