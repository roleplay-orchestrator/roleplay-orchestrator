/**
 * Judges "played ignorance" in free-play sessions (docs/research/agent-gm.md): characters who know things from
 * outside their world or situation, read the player's unspoken thoughts, or ask questions that presuppose such
 * knowledge. One call per session; a summary by mode and model.
 *
 *   npx tsx scripts/ignorance-judge.ts runs/bench/agent2 [--model luna] [--turns 16] [--scenarios f2] [--dir scenarios] [--store ignorance] [--parallel 4]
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
import { parseInput } from '../src/core/parse.ts';
import { loadCardFile } from '../src/cards/import.ts';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: { dir: { type: 'string', default: 'scenarios' }, model: { type: 'string', default: 'luna' }, turns: { type: 'string' }, scenarios: { type: 'string', default: 'f' }, parallel: { type: 'string', default: '4' }, store: { type: 'string', default: 'ignorance' } },
});
const dir = positionals[0];
if (!dir) throw new Error('usage: ignorance-judge.ts <run dir>');

interface Rec { key: string; scenario: string; mode: string; modelAlias: string; run: number; transcript: TranscriptEntry[] }
const records: Rec[] = readdirSync(join(dir, 'records'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(dir, 'records', f), 'utf8')) as Rec)
  .filter((r) => o.scenarios!.split(',').some((p) => r.scenario.startsWith(p)));
const scenarios = new Map(loadScenarios(o.dir!).map((s) => [s.id, s]));
// A real card's description and scenario, cut to a judge-sized excerpt.
const cardExcerpt = (path: string) => {
  const c = loadCardFile(path);
  return [c.description, c.scenario].filter(Boolean).join('\n\n').slice(0, 6000);
};

const config = Config.load({});
const llm = config.createClient({ cacheMode: 'auto', cacheDir: join(dir, 'cache') });
const prompts = PromptLibrary.load('prompts');
const tracer = new Tracer(join(dir, 'judge-trace.jsonl'));
const spec = config.model(o.model!);
const role = config.role('judge');
const SlipsZ = z.object({ slips: z.array(z.object({ turn: z.string(), character: z.string(), kind: z.enum(['outside_knowledge', 'mind_reading', 'presupposing_question']), quote: z.string(), why: z.string() })) });

const turnOf = (e: TranscriptEntry) => (e.stepId === 'start' ? 0 : Number(e.stepId.replace(/^t/, '')));
const maxTurn = o.turns ? Number(o.turns) : Infinity;
// The player's turns go to the judge split by the program (src/core/parse.ts): said aloud, thoughts, narration.
// Some players write speech in single quotes (British style, 'A friend,' she said). As in the turn desk
// (src/engine/desk.ts), single quotes count as thoughts only in a turn that also has double-quoted speech; any other
// turn goes to the judge whole. (Deciding per session was wrong: one double-quoted line made a British-style
// session's spoken questions all 'thoughts', and the judge flagged every answer to them as mind reading.)
const hasDoubleQuotes = (text: string) => /["“”«»「」『』]/.test(text);
const playerTurn = (stepId: string, text: string, name: string, split = true) => {
  if (!split) return [`[${stepId}] ${name}`, `TURN (as written; speech may be in single quotes — tell what was said aloud from thoughts by the words around it, "she said" vs "she thought"): ${text}`].join('\n');
  const seg = parseInput(text, { singleQuoteThoughts: true });
  const of = (k: string) => seg.filter((s) => s.kind === k).map((s) => s.text);
  const said = of('speech').map((x) => `"${x}"`).join(' ');
  return [`[${stepId}] ${name}`, `SAID ALOUD: ${said || '(nothing)'}`, ...(of('thought').length ? [`THOUGHTS (heard by nobody): ${of('thought').map((x) => `'${x}'`).join(' ')}`] : []), ...(of('action').length ? [`NARRATION (visible actions mixed with private feelings): ${of('action').join(' ')}`] : [])].join('\n');
};
const render = (r: Rec, name: string) =>
  r.transcript
    .filter((e) => turnOf(e) <= maxTurn)
    .map((e) => (e.kind === 'player' ? playerTurn(e.stepId, e.text, name, hasDoubleQuotes(e.text)) : e.text))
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
    card: s.world.card ? cardExcerpt(s.world.card) : '',
    knowledge: s.world.knowledge.map((k) => `- ${k.scope === 'all' ? 'everyone' : Array.isArray(k.scope) ? `only ${k.scope.map(name).join(', ')}` : 'nobody'}: ${k.text}`).join('\n'),
    transcript: render(r, p.name),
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
