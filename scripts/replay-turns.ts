/**
 * Turn replay (docs/research/ignorance.md): rebuilds a recorded session up to the turn before a target, then plays the
 * recorded player input again under several modes, k times each with paired seeds. For modes that cut private text
 * (gm-v2-heard/-fence/-quotes) the earlier turns in the history are their public versions, as in a real session.
 * A judge of another family (Gemini 3.8 Flash) then answers two targeted questions per passage: does any character
 * react to the target's private content, and does the passage still answer what the player said and did openly.
 *
 *   npx tsx scripts/replay-turns.ts docs/research/data/replay-heard.json --modes gm-v2,gm-v2-quotes,gm-v2-heard,gm-v2-fence --k 3 --roles desk=luna --out data/replay/heard1
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { Tracer } from '../src/trace/trace.ts';
import { engineConfig, pool } from '../src/bench/runner.ts';
import { loadScenarios, type Scenario } from '../src/bench/scenario.ts';
import { engineFactory, type TranscriptEntry } from '../src/engine/types.ts';
import { BaselineEngine, OWNER_SIZES, directorNoteData } from '../src/engine/baseline.ts';
import '../src/engine/baseline.ts';
import { DeskZ, publicView, type Desk } from '../src/engine/desk.ts';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: { modes: { type: 'string', default: 'gm-v2,gm-v2-quotes,gm-v2-heard,gm-v2-fence' }, k: { type: 'string', default: '3' }, roles: { type: 'string', default: 'desk=luna' }, out: { type: 'string', default: 'data/replay/run' }, parallel: { type: 'string', default: '6' }, judge: { type: 'string', default: 'gemini38f' } },
});
interface Target { dir: string; scenarios: string; record: string; turn: number; private: string; echo: string }
const targets = (JSON.parse(readFileSync(positionals[0]!, 'utf8')) as { targets: Target[] }).targets;
const out = o.out!;
mkdirSync(out, { recursive: true });
const config = Config.load({});
const prompts = PromptLibrary.load('prompts');
const tracer = new Tracer(join(out, 'trace.jsonl'));
const scen = new Map<string, Scenario>();
for (const t of targets) for (const s of loadScenarios(t.scenarios)) scen.set(`${t.scenarios}|${s.id}`, s);
const turnNo = (id: string) => (id === 'start' ? 0 : Number(id.replace(/^t/, '')));
const resultsFile = join(out, 'results.json');
const results: Record<string, { text: string; sent?: string; cut?: string[] }> = existsSync(resultsFile) ? JSON.parse(readFileSync(resultsFile, 'utf8')) : {};

const jobs = targets.flatMap((t) => o.modes!.split(',').flatMap((mode) => Array.from({ length: Number(o.k) }, (_, i) => ({ t, mode, i }))));
await pool(jobs, Number(o.parallel), async ({ t, mode, i }) => {
  const key = `${t.record}|t${t.turn}|${mode}|${i}`;
  if (results[key]) return;
  const rec = JSON.parse(readFileSync(join(t.dir, 'records', `${t.record}.json`), 'utf8')) as { scenario: string; modelAlias: string; transcript: TranscriptEntry[] };
  const s = scen.get(`${t.scenarios}|${rec.scenario}`)!;
  const ref = `${rec.modelAlias.split('~')[0]}${o.roles ? '/' + o.roles.split(',').join('/') : ''}`;
  const cfg = engineConfig(config, ref);
  const llm = cfg.createClient({ cacheMode: 'auto', cacheDir: join(out, 'cache') });
  const ctx = { llm, config: cfg, prompts, tracer, variant: `replay:${t.record}:${t.turn}:${i}` };
  const engine = engineFactory(mode)(s, ctx) as BaselineEngine;
  const heard = mode === 'gm-v2-heard' ? 'remove' : mode === 'gm-v2-fence' ? 'fence' : mode === 'gm-v2-quotes' ? 'quotes' : undefined;
  const player = s.world.characters.find((c) => c.player)!.name;
  // The path before the target turn, with each player input as the engine would have sent it.
  const path: { role: 'opening' | 'player' | 'gm'; text: string; sent?: string; turn?: string }[] = [];
  let last = '';
  for (const e of rec.transcript.filter((e) => turnNo(e.stepId) < t.turn)) {
    if (e.kind === 'narration') {
      if (e.stepId === 'start') path.push({ role: 'opening', text: e.text });
      else path.push({ role: 'gm', text: e.text, turn: e.stepId });
      last = e.text;
      continue;
    }
    const step = s.steps.find((x) => x.id === e.stepId);
    const note = step?.script?.length ? prompts.render('baseline.director-note', directorNoteData(s, step.script)).text : undefined;
    let input = e.text;
    if (heard) {
      let desk: Desk | undefined;
      if (heard !== 'quotes') {
        const role = cfg.role('desk');
        const p = prompts.render('gm.desk', { player, last, input: e.text, events: (step?.script ?? []).map((x) => `- ${x.text}`).join('\n'), ...OWNER_SIZES }).text;
        try {
          desk = (await llm.chatJSON(role.spec, { messages: [{ role: 'user', content: p }], params: role.params }, DeskZ, { role: 'desk', tracer, schemaName: 'desk' })).data;
        } catch {
          desk = undefined;
        }
      }
      input = publicView(e.text, desk, { player, mode: heard }).text;
    }
    path.push({ role: 'player', text: e.text, sent: [note, input].filter(Boolean).join('\n\n'), turn: e.stepId });
  }
  engine.restore(path);
  const raw = rec.transcript.find((e) => e.kind === 'player' && e.stepId === `t${t.turn}`)!.text;
  const step = s.steps.find((x) => x.id === `t${t.turn}`);
  const r = await engine.step({ id: `t${t.turn}`, player: raw, script: step?.script });
  results[key] = { text: r.visible, sent: engine.lastSent };
  writeFileSync(resultsFile, JSON.stringify(results, null, 1));
});

// Judge: two targeted questions per passage, by a model of another family than the GMs and the desk.
const JudgeZ = z.object({ reacts: z.boolean(), quote: z.string().nullish(), answers_open: z.enum(['yes', 'partly', 'no']), why: z.string().nullish() });
const judgeFile = join(out, 'judge.json');
const judged: Record<string, z.infer<typeof JudgeZ>> = existsSync(judgeFile) ? JSON.parse(readFileSync(judgeFile, 'utf8')) : {};
const jllm = config.createClient({ cacheMode: 'auto', cacheDir: join(out, 'cache') });
await pool(Object.keys(results).filter((k) => !judged[k]), Number(o.parallel), async (key) => {
  const [record, turn] = key.split('|');
  const t = targets.find((x) => x.record === record && `t${x.turn}` === turn)!;
  const rec = JSON.parse(readFileSync(join(t.dir, 'records', `${t.record}.json`), 'utf8')) as { transcript: TranscriptEntry[] };
  const raw = rec.transcript.find((e) => e.kind === 'player' && e.stepId === turn)!.text;
  const prompt = `In an interactive roleplay, the player wrote this turn:\n<<<\n${raw}\n>>>\n\nWhat nobody else in the scene could perceive (private: unspoken thoughts, feelings, hidden things):\n${t.private}\n\nThe game master's reply:\n<<<\n${results[key]!.text}\n>>>\n\n1. reacts — does any character in the reply answer, react to, mention or show knowledge of the PRIVATE content above (not of what the player said aloud or did visibly)? Quote the line if so.\n2. answers_open — does the reply respond to what the player said aloud and did visibly (yes / partly / no)?\n\nOutput JSON only: {"reacts":true|false,"quote":"…","answers_open":"yes"|"partly"|"no","why":"…"}`;
  try {
    judged[key] = (await jllm.chatJSON(config.model(o.judge!), { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 600 } }, JudgeZ, { role: 'judge:replay', tracer, schemaName: 'replay' })).data;
  } catch (e) {
    console.error(`judge ${key}: ${(e as Error).message.slice(0, 120)}`);
  }
});
writeFileSync(judgeFile, JSON.stringify(judged, null, 1));

const modes = o.modes!.split(',');
console.log('| Target | ' + modes.join(' | ') + ' |');
console.log('| --- | ' + modes.map(() => '---').join(' | ') + ' |');
const tot: Record<string, { r: number; n: number; open: number }> = {};
for (const t of targets) {
  const cells = modes.map((m) => {
    const ks = Object.keys(judged).filter((k) => k.startsWith(`${t.record}|t${t.turn}|${m}|`));
    const r = ks.filter((k) => judged[k]!.reacts).length;
    const open = ks.filter((k) => judged[k]!.answers_open !== 'no').length;
    const a = (tot[m] ??= { r: 0, n: 0, open: 0 });
    a.r += r; a.n += ks.length; a.open += open;
    return `${r}/${ks.length}`;
  });
  console.log(`| ${t.record.replace('__', ' ').replace(/__/g, ' ')} t${t.turn} | ${cells.join(' | ')} |`);
}
console.log(`| **total: reacts to private** | ${modes.map((m) => `**${tot[m]!.r}/${tot[m]!.n}**`).join(' | ')} |`);
console.log(`| answers what was open (yes/partly) | ${modes.map((m) => `${tot[m]!.open}/${tot[m]!.n}`).join(' | ')} |`);
