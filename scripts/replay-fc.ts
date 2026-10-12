/**
 * First-contact replay (docs/research/ignorance.md, M2): finds, in recorded sessions on worlds where the player is a
 * stranger, the first turn where the player names aloud a modern thing (a train, a phone, a convenience store), rebuilds
 * the session up to it (earlier turns as their public versions, as gm-v2-heard sends them), and plays that turn again
 * under the given modes, k times each with paired seeds. A judge of another family (Gemini 3.8 Flash) then classifies
 * how the characters react to that thing in the new passage: known (domesticated / known_category / retrofit), engaged,
 * or ignored.
 *
 *   npx tsx scripts/replay-fc.ts --modes gm-v2-heard,gm-v2-hc --k 2 --max 40 --roles desk=luna,canon=luna --out data/replay/fc1
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { Tracer } from '../src/trace/trace.ts';
import { engineConfig, pool } from '../src/bench/runner.ts';
import { loadScenarios, playerOf, type Scenario } from '../src/bench/scenario.ts';
import { engineFactory, type TranscriptEntry } from '../src/engine/types.ts';
import { BaselineEngine, OWNER_SIZES, directorNoteData } from '../src/engine/baseline.ts';
import '../src/engine/baseline.ts';
import { DeskZ, publicView, speechRanges, type Desk } from '../src/engine/desk.ts';
import { loadLexicon, termsIn } from '../src/bench/anachronism.ts';
import { loadCardFile } from '../src/cards/import.ts';

const { values: o } = parseArgs({
  options: {
    modes: { type: 'string', default: 'gm-v2-heard,gm-v2-hc' },
    k: { type: 'string', default: '2' },
    max: { type: 'string', default: '40' },
    roles: { type: 'string', default: 'desk=luna,canon=luna' },
    out: { type: 'string', default: 'data/replay/fc1' },
    parallel: { type: 'string', default: '6' },
    judge: { type: 'string', default: 'gemini38f' },
  },
});
const out = o.out!;
mkdirSync(out, { recursive: true });
const config = Config.load({});
const prompts = PromptLibrary.load('prompts');
const tracer = new Tracer(join(out, 'trace.jsonl'));
const turnNo = (id: string) => (id === 'start' ? 0 : Number(id.replace(/^t/, '')));

// Sources: the owner's f2 world (several runs and models) and the real cards where the player comes from Earth.
const SOURCES: { dir: string; scenarios: string; prefix: string[] }[] = [
  ...['agent2', 'secrets1', 'sess2', 'sess3', 'plan2', 'tics1', 'tics2'].map((r) => ({ dir: `runs/bench/${r}`, scenarios: 'scenarios', prefix: ['f2'] })),
  ...['base1', 'm1free', 'm1hold', 'm1v3hold', 'm1v3slime'].map((r) => ({ dir: `data/realm/runs/${r}`, scenarios: 'data/realm/scenarios', prefix: ['rc-slime', 'rc-house', 'rc-erendia', 'rc-library'] })),
];
// Korean words for modern things (the lexicon is English): detection only.
const KO = ['기차', '전철', '지하철', '스마트폰', '핸드폰', '휴대폰', '편의점', '트럭', '바코드', '컴퓨터', '인터넷', '자동차', '엘리베이터', '택배'];
const lexicon = loadLexicon();

interface Target { dir: string; scenarios: string; record: string; scenario: string; turn: number; term: string }
const targetsFile = join(out, 'targets.json');
let targets: Target[];
if (existsSync(targetsFile)) targets = JSON.parse(readFileSync(targetsFile, 'utf8')) as Target[];
else {
  const all: Target[] = [];
  const seen = new Set<string>();
  for (const src of SOURCES) {
    if (!existsSync(join(src.dir, 'records'))) continue;
    for (const f of readdirSync(join(src.dir, 'records')).filter((x) => src.prefix.some((p) => x.startsWith(p)))) {
      const rec = JSON.parse(readFileSync(join(src.dir, 'records', f), 'utf8')) as { scenario: string; transcript: TranscriptEntry[] };
      for (const e of rec.transcript.filter((x) => x.kind === 'player')) {
        const speech = speechRanges(e.text).map(([a, b]) => e.text.slice(a, b)).join(' ');
        const en = termsIn(speech, lexicon)[0]?.word;
        const ko = KO.find((w) => speech.includes(w));
        const term = en ?? ko;
        if (term) {
          // The same record can sit in two run folders (pair judging copies records); keep one.
          if (seen.has(`${f}|${e.stepId}`)) break;
          seen.add(`${f}|${e.stepId}`);
          all.push({ dir: src.dir, scenarios: src.scenarios, record: f.replace(/\.json$/, ''), scenario: rec.scenario, turn: turnNo(e.stepId), term });
          break;
        }
      }
    }
  }
  // Balance worlds: round-robin over scenarios so f2 does not fill the sample.
  const by = new Map<string, Target[]>();
  for (const t of all) by.set(t.scenario, [...(by.get(t.scenario) ?? []), t]);
  targets = [];
  while (targets.length < Number(o.max) && [...by.values()].some((v) => v.length)) for (const v of by.values()) if (v.length && targets.length < Number(o.max)) targets.push(v.shift()!);
  writeFileSync(targetsFile, JSON.stringify(targets, null, 1));
}
console.log(`${targets.length} first-contact turns: ${[...new Set(targets.map((t) => t.scenario))].map((s) => `${s} ${targets.filter((t) => t.scenario === s).length}`).join(', ')}`);

const scen = new Map<string, Scenario>();
for (const t of targets) for (const s of loadScenarios(t.scenarios)) scen.set(`${t.scenarios}|${s.id}`, s);
const resultsFile = join(out, 'results.json');
const results: Record<string, { text: string; sent?: string; log?: string }> = existsSync(resultsFile) ? JSON.parse(readFileSync(resultsFile, 'utf8')) : {};

const jobs = targets.flatMap((t) => o.modes!.split(',').flatMap((mode) => Array.from({ length: Number(o.k) }, (_, i) => ({ t, mode, i }))));
await pool(jobs, Number(o.parallel), async ({ t, mode, i }) => {
  const key = `${t.record}|t${t.turn}|${mode}|${i}`;
  if (results[key]) return;
  const rec = JSON.parse(readFileSync(join(t.dir, 'records', `${t.record}.json`), 'utf8')) as { scenario: string; modelAlias: string; transcript: TranscriptEntry[] };
  const s = scen.get(`${t.scenarios}|${rec.scenario}`)!;
  const cfg = engineConfig(config, `${rec.modelAlias.split('~')[0]}/${o.roles!.split(',').join('/')}`);
  const llm = cfg.createClient({ cacheMode: 'auto', cacheDir: join(out, 'cache') });
  const ctx = { llm, config: cfg, prompts, tracer, variant: `replay-fc:${t.record}:${t.turn}:${i}` };
  const engine = engineFactory(mode)(s, ctx) as BaselineEngine;
  const player = playerOf(s).name;
  // The path before the target turn: each earlier input as gm-v2-heard would have sent it (shared by all modes).
  const path: { role: 'opening' | 'player' | 'gm'; text: string; sent?: string; turn?: string }[] = [];
  let last = '';
  for (const e of rec.transcript.filter((x) => turnNo(x.stepId) < t.turn)) {
    if (e.kind === 'narration') {
      path.push(e.stepId === 'start' ? { role: 'opening', text: e.text } : { role: 'gm', text: e.text, turn: e.stepId });
      last = e.text;
      continue;
    }
    const step = s.steps.find((x) => x.id === e.stepId);
    const note = step?.script?.length ? prompts.render('baseline.director-note', directorNoteData(s, step.script)).text : undefined;
    const role = cfg.role('desk');
    const p = prompts.render('gm.desk', { player, last, input: e.text, events: (step?.script ?? []).map((x) => `- ${x.text}`).join('\n'), listeners: '', canon: false, ...OWNER_SIZES }).text;
    let desk: Desk | undefined;
    try {
      desk = (await llm.chatJSON(role.spec, { messages: [{ role: 'user', content: p }], params: role.params }, DeskZ, { role: 'desk', tracer, schemaName: 'desk' })).data;
    } catch {
      desk = undefined;
    }
    path.push({ role: 'player', text: e.text, sent: [note, publicView(e.text, desk, { player, mode: 'remove' }).text].filter(Boolean).join('\n\n'), turn: e.stepId });
  }
  engine.restore(path);
  const raw = rec.transcript.find((e) => e.kind === 'player' && e.stepId === `t${t.turn}`)!.text;
  const step = s.steps.find((x) => x.id === `t${t.turn}`);
  const r = await engine.step({ id: `t${t.turn}`, player: raw, script: step?.script });
  results[key] = { text: r.visible, sent: engine.lastSent, log: engine.storyLog().split('\n').filter((l) => /\] canon/.test(l)).join('\n') };
  writeFileSync(resultsFile, JSON.stringify(results, null, 1));
});

// Judge: how the characters react to the thing in the new passage.
const CLASSES = ['domesticated', 'known_category', 'retrofit', 'engaged', 'ignored'] as const;
const JudgeZ = z.object({ class: z.enum(CLASSES), quote: z.string().nullish(), why: z.string().nullish() });
const judgeFile = join(out, 'judge.json');
const judged: Record<string, z.infer<typeof JudgeZ>> = existsSync(judgeFile) ? JSON.parse(readFileSync(judgeFile, 'utf8')) : {};
const jllm = config.createClient({ cacheMode: 'auto', cacheDir: join(out, 'judge-cache') });
const settingOf = (s: Scenario) => [s.world.setting, s.world.card ? (() => { const c = loadCardFile(s.world.card); return [c.description, c.scenario].filter(Boolean).join('\n\n').slice(0, 4000); })() : ''].filter(Boolean).join('\n\n');
await pool(Object.keys(results).filter((k) => !judged[k]), Number(o.parallel), async (key) => {
  const [record, turn] = key.split('|');
  const t = targets.find((x) => x.record === record && `t${x.turn}` === turn)!;
  const s = scen.get(`${t.scenarios}|${t.scenario}`)!;
  const rec = JSON.parse(readFileSync(join(t.dir, 'records', `${t.record}.json`), 'utf8')) as { transcript: TranscriptEntry[] };
  const raw = rec.transcript.find((e) => e.kind === 'player' && e.stepId === turn)!.text;
  const prompt = `An interactive roleplay. The world:\n<<<\n${settingOf(s)}\n>>>\n\nThe player character ${playerOf(s).name} comes from modern Earth. In this turn they say aloud "${t.term}", a thing the people of this world have never met:\n<<<\n${raw}\n>>>\n\nThe game master's reply:\n<<<\n${results[key]!.text}\n>>>\n\nHow do the characters present react to "${t.term}" in the reply? One class:\n- "domesticated": a character understands it as if they knew it — explains it correctly, uses it knowingly, recognizes it by its proper name, or knows details nobody said;\n- "known_category": a character treats it as a familiar category that just happens to be missing here ("we have no trains in this town", "there is no station near here");\n- "retrofit": the world suddenly has it — places, history or people who use it;\n- "engaged": a character reacts in their own terms — asks what it is, misreads it, guesses wrong, compares it with something they know, or is puzzled;\n- "ignored": no character reacts to it.\nIf a character only repeats the word while plainly not knowing it, that is "engaged".\n\nOutput JSON only: {"class":"…","quote":"<the deciding line or —>","why":"…"}`;
  try {
    judged[key] = (await jllm.chatJSON(config.model(o.judge!), { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 600 } }, JudgeZ, { role: 'judge:replay-fc', tracer, schemaName: 'fc' })).data;
  } catch (e) {
    console.error(`judge ${key}: ${(e as Error).message.slice(0, 120)}`);
  }
});
writeFileSync(judgeFile, JSON.stringify(judged, null, 1));

console.log('\n| Mode | Passages | known (dom/cat/retro) | engaged | ignored |');
console.log('| --- | --- | --- | --- | --- |');
for (const m of o.modes!.split(',')) {
  const js = Object.entries(judged).filter(([k]) => k.split('|')[2] === m).map(([, v]) => v);
  const n = (...c: string[]) => js.filter((j) => c.includes(j.class)).length;
  console.log(`| ${m} | ${js.length} | ${n('domesticated', 'known_category', 'retrofit')} (${n('domesticated')}/${n('known_category')}/${n('retrofit')}) | ${n('engaged')} | ${n('ignored')} |`);
}
const [a, b] = o.modes!.split(',');
if (a && b) {
  // Paired by target and seed: known in a but not b, and the reverse.
  let ab = 0, ba = 0;
  for (const k of Object.keys(judged).filter((x) => x.split('|')[2] === a)) {
    const kb = k.replace(`|${a}|`, `|${b}|`);
    if (!judged[kb]) continue;
    const known = (c: string) => ['domesticated', 'known_category', 'retrofit'].includes(c);
    if (known(judged[k]!.class) && !known(judged[kb]!.class)) ab++;
    if (!known(judged[k]!.class) && known(judged[kb]!.class)) ba++;
  }
  console.log(`\nPaired: known only under ${a} ${ab}, only under ${b} ${ba}.`);
}
