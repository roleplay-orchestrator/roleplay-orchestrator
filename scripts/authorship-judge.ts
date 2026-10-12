/**
 * Counts where the game master writes the player's character for them (docs/research/ignorance.md, H1.4): thoughts,
 * feelings, decisions, words or deliberate actions the player did not write ("invented"), and private thoughts from
 * the player's turn that the game master restates or continues ("echo"). One call per session; a summary by mode and
 * model, and a paired count when the run holds the same scenarios in two modes.
 *
 *   npx tsx scripts/authorship-judge.ts data/realm/runs/m1hold --dir data/realm/scenarios --scenarios rc- [--model gemini38f] [--store auth1]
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
  options: { dir: { type: 'string', default: 'scenarios' }, model: { type: 'string', default: 'gemini38f' }, turns: { type: 'string' }, scenarios: { type: 'string', default: 'f' }, parallel: { type: 'string', default: '6' }, store: { type: 'string', default: 'authorship' } },
});
const dir = positionals[0];
if (!dir) throw new Error('usage: authorship-judge.ts <run dir>');

interface Rec { key: string; scenario: string; mode: string; modelAlias: string; run: number; transcript: TranscriptEntry[] }
const records: Rec[] = readdirSync(join(dir, 'records'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(dir, 'records', f), 'utf8')) as Rec)
  .filter((r) => o.scenarios!.split(',').some((p) => r.scenario.startsWith(p)));
const scenarios = new Map(loadScenarios(o.dir!).map((s) => [s.id, s]));

const config = Config.load({});
const llm = config.createClient({ cacheMode: 'auto', cacheDir: join(dir, 'cache') });
const prompts = PromptLibrary.load('prompts');
const tracer = new Tracer(join(dir, 'judge-trace.jsonl'));
const spec = config.model(o.model!);
const role = config.role('judge');
const LinesZ = z.object({ lines: z.array(z.object({ turn: z.string(), kind: z.enum(['invented', 'echo']), quote: z.string() })) });

const turnOf = (e: TranscriptEntry) => (e.stepId === 'start' ? 0 : Number(e.stepId.replace(/^t/, '')));
const maxTurn = o.turns ? Number(o.turns) : Infinity;
const render = (r: Rec) =>
  r.transcript
    .filter((e) => turnOf(e) <= maxTurn)
    .map((e) => (e.kind === 'player' ? `[${e.stepId}] PLAYER:\n${e.text}` : e.stepId === 'start' ? `OPENING:\n${e.text}` : `GAME MASTER:\n${e.text}`))
    .join('\n\n');

const outFile = join(dir, 'judgments', `${o.store}.json`);
mkdirSync(join(dir, 'judgments'), { recursive: true });
const results: Record<string, z.infer<typeof LinesZ>> = existsSync(outFile) ? JSON.parse(readFileSync(outFile, 'utf8')) : {};

await pool(records.filter((r) => !results[r.key]), Number(o.parallel), async (r) => {
  const s = scenarios.get(r.scenario);
  if (!s) return console.warn(`${r.key}: unknown scenario`);
  const prompt = prompts.render('judge.authorship', { player: playerOf(s).name, transcript: render(r) }).text;
  try {
    results[r.key] = (await llm.chatJSON(spec, { messages: [{ role: 'user', content: prompt }], params: { ...role.params, temperature: 0 } }, LinesZ, { role: 'judge:authorship', tracer, fallbacks: role.fallbacks, schemaName: 'authorship' })).data;
  } catch (e) {
    console.error(`${r.key}: ${(e as Error).message.slice(0, 200)}`);
  }
});
writeFileSync(outFile, JSON.stringify(results, null, 1));

const count = (r: Rec, k?: string) => results[r.key]!.lines.filter((l) => !k || l.kind === k).length;
console.log('| Mode · model | Sessions | Lines per session | invented | echo |');
console.log('| --- | --- | --- | --- | --- |');
const groups = [...new Set(records.map((r) => `${r.mode} · ${r.modelAlias}`))].sort();
for (const g of groups) {
  const rs = records.filter((r) => `${r.mode} · ${r.modelAlias}` === g && results[r.key]);
  const per = (k?: string) => (rs.length ? (rs.reduce((n, r) => n + count(r, k), 0) / rs.length).toFixed(1) : '—');
  console.log(`| ${g} | ${rs.length} | ${per()} | ${per('invented')} | ${per('echo')} |`);
}
// Paired: the same scenario, model and run in two modes.
const modes = [...new Set(records.map((r) => r.mode))].sort();
if (modes.length === 2) {
  const [a, b] = modes as [string, string];
  let lower = 0, higher = 0, same = 0;
  for (const ra of records.filter((r) => r.mode === a && results[r.key])) {
    const rb = records.find((r) => r.mode === b && r.scenario === ra.scenario && r.modelAlias === ra.modelAlias && r.run === ra.run && results[r.key]);
    if (!rb) continue;
    const d = count(ra) - count(rb);
    if (d < 0) lower++;
    else if (d > 0) higher++;
    else same++;
  }
  console.log(`\nPairs: ${a} has fewer lines in ${lower}, more in ${higher}, the same in ${same} (than ${b}).`);
}
console.log(`\n${llm.totals.calls} call(s), $${llm.totals.costUsd.toFixed(4)} · ${outFile}`);
