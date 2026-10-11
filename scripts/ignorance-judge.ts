/**
 * Judges "played ignorance" in free-play sessions (docs/research/agent-gm.md): characters who know things from
 * outside their world or situation, read the player's unspoken thoughts, or ask questions that presuppose such
 * knowledge. One call per session; a summary by mode and model.
 *
 *   npx tsx scripts/ignorance-judge.ts runs/bench/agent2 [--model luna] [--turns 16] [--scenarios f2] [--store ignorance] [--parallel 4]
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { Tracer } from '../src/trace/trace.ts';
import { pool } from '../src/bench/runner.ts';
import { loadScenarios, playerOf } from '../src/bench/scenario.ts';
import type { TranscriptEntry } from '../src/engine/types.ts';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: { model: { type: 'string', default: 'luna' }, turns: { type: 'string' }, scenarios: { type: 'string', default: 'f' }, parallel: { type: 'string', default: '4' }, store: { type: 'string', default: 'ignorance' } },
});
const dir = positionals[0];
if (!dir) throw new Error('usage: ignorance-judge.ts <run dir>');

interface Rec { key: string; scenario: string; mode: string; modelAlias: string; run: number; transcript: TranscriptEntry[] }
const records: Rec[] = readdirSync(join(dir, 'records'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(dir, 'records', f), 'utf8')) as Rec)
  .filter((r) => o.scenarios!.split(',').some((p) => r.scenario.startsWith(p)));
const scenarios = new Map(loadScenarios('scenarios').map((s) => [s.id, s]));

const config = Config.load({});
const llm = config.createClient({ cacheMode: 'auto', cacheDir: join(dir, 'cache') });
const prompts = PromptLibrary.load('prompts');
const tracer = new Tracer(join(dir, 'judge-trace.jsonl'));
const spec = config.model(o.model!);
const role = config.role('judge');
const SlipsZ = z.object({ slips: z.array(z.object({ turn: z.string(), character: z.string(), kind: z.enum(['outside_knowledge', 'mind_reading', 'presupposing_question']), quote: z.string(), why: z.string() })) });

const turnOf = (e: TranscriptEntry) => (e.stepId === 'start' ? 0 : Number(e.stepId.replace(/^t/, '')));
const maxTurn = o.turns ? Number(o.turns) : Infinity;
const render = (r: Rec) =>
  r.transcript
    .filter((e) => turnOf(e) <= maxTurn)
    .map((e) => (e.kind === 'player' ? `[${e.stepId}]\n> ${e.text}` : e.text))
    .join('\n\n');

const outFile = join(dir, 'judgments', `${o.store}.json`);
mkdirSync(join(dir, 'judgments'), { recursive: true });
const results: Record<string, z.infer<typeof SlipsZ>> = existsSync(outFile) ? JSON.parse(readFileSync(outFile, 'utf8')) : {};

await pool(records.filter((r) => !results[r.key]), Number(o.parallel), async (r) => {
  const s = scenarios.get(r.scenario);
  if (!s) return console.warn(`${r.key}: unknown scenario`);
  const p = playerOf(s);
  const chars = s.world.characters.filter((c) => !c.player);
  const name = (id: string) => chars.find((c) => c.id === id)?.name ?? id;
  const prompt = prompts.render('judge.ignorance', {
    player: p.name,
    persona: s.session?.player?.persona ?? p.personality ?? '',
    setting: s.world.setting,
    characters: chars.map((c) => `- ${c.name}: ${[c.appearance, c.personality].filter(Boolean).join(' ')}`).join('\n'),
    knowledge: s.world.knowledge.map((k) => `- ${k.scope === 'all' ? 'everyone' : Array.isArray(k.scope) ? `only ${k.scope.map(name).join(', ')}` : 'nobody'}: ${k.text}`).join('\n'),
    transcript: render(r),
  }).text;
  try {
    results[r.key] = (await llm.chatJSON(spec, { messages: [{ role: 'user', content: prompt }], params: { ...role.params, temperature: 0 } }, SlipsZ, { role: 'judge:ignorance', tracer, fallbacks: role.fallbacks, schemaName: 'ignorance' })).data;
  } catch (e) {
    console.error(`${r.key}: ${(e as Error).message.slice(0, 200)}`);
  }
});
writeFileSync(outFile, JSON.stringify(results, null, 1));

console.log('| Mode · model | Sessions | Slips per session | outside knowledge | mind reading | presupposing |');
console.log('| --- | --- | --- | --- | --- | --- |');
const groups = [...new Set(records.map((r) => `${r.mode} · ${r.modelAlias}`))].sort();
for (const g of groups) {
  const rs = records.filter((r) => `${r.mode} · ${r.modelAlias}` === g && results[r.key]);
  const all = rs.flatMap((r) => results[r.key]!.slips);
  const per = (k?: string) => (rs.length ? (all.filter((x) => !k || x.kind === k).length / rs.length).toFixed(1) : '—');
  console.log(`| ${g} | ${rs.length} | ${per()} | ${per('outside_knowledge')} | ${per('mind_reading')} | ${per('presupposing_question')} |`);
}
console.log(`\n${llm.totals.calls} call(s), $${llm.totals.costUsd.toFixed(4)} · ${outFile}`);
