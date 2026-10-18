/**
 * Turn desk v3 against the recorded v2 (docs/research/ignorance.md, M1 v3): reruns the desk on the player turns of
 * recorded gm-v2-heard sessions (raw turn, the GM passage before it, the card's thought listeners), and sets the new
 * public version beside the one the GM actually read (from the run trace). Checks the errors a close reading
 * confirmed in v2 (missed private text, wrong cuts; --labels) and writes every turn where v2 and v3 differ for review.
 *
 *   npx tsx scripts/desk-compare.ts data/realm/runs/m1free data/realm/runs/m1hold --dir data/realm/scenarios --labels <audit.json> --out data/realm/desk3 [--prompts <dir>]
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { pool } from '../src/bench/runner.ts';
import { loadScenarios, playerOf } from '../src/bench/scenario.ts';
import { loadCardFile } from '../src/cards/import.ts';
import { DeskZ, ListenersZ, listenersCard, listenersText, publicView, type Desk } from '../src/engine/desk.ts';
import { OWNER_SIZES } from '../src/engine/baseline.ts';
import type { TranscriptEntry } from '../src/engine/types.ts';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: { prompts: { type: 'string', default: 'prompts' }, dir: { type: 'string', default: 'data/realm/scenarios' }, model: { type: 'string', default: 'luna' }, labels: { type: 'string' }, out: { type: 'string', default: 'data/realm/desk3' }, parallel: { type: 'string', default: '8' } },
});
mkdirSync(o.out!, { recursive: true });
const config = Config.load({});
const llm = config.createClient({ cacheMode: 'auto', cacheDir: join(o.out!, 'cache') });
// --prompts points at another prompt folder (e.g. the v2 desk) to measure how much a rerun alone changes.
const prompts = PromptLibrary.load(o.prompts!);
const role = config.role('desk');
const spec = config.model(o.model!);
const scenarios = new Map(loadScenarios(o.dir!).map((s) => [s.id, s]));

interface Rec { key: string; scenario: string; mode: string; modelAlias: string; transcript: TranscriptEntry[]; storyLog: string[] | string }
interface Turn { key: string; scenario: string; turn: string; player: string; raw: string; last: string; v2: string; v2cut: string[] }

// What the GM read in v2: the last user message of each step's GM call in the run trace, without the size hint.
function readV2(runDir: string): Map<string, string> {
  const spans = readFileSync(join(runDir, 'trace.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { id: string; parentId?: string; kind: string; name: string; attrs?: Record<string, unknown> });
  const byId = new Map(spans.map((s) => [s.id, s]));
  const sessionOf = (s: (typeof spans)[number]) => {
    let p = byId.get(s.parentId ?? '');
    let step: string | undefined;
    while (p) {
      if (p.kind === 'step' && !step) step = p.attrs?.step as string;
      if (p.kind === 'turn') return { session: p.name, step };
      p = byId.get(p.parentId ?? '');
    }
    return undefined;
  };
  const out = new Map<string, string>();
  for (const s of spans.filter((x) => x.kind === 'llm' && x.name === 'baseline')) {
    const at = sessionOf(s);
    if (!at?.step) continue;
    const k = `${at.session}|${at.step}`;
    if (out.has(k)) continue;
    const msgs = (s.attrs?.messages ?? []) as { role: string; content: string }[];
    const last = [...msgs].reverse().find((m) => m.role === 'user')?.content ?? '';
    out.set(k, last.replace(/\n*\[Length of this reply:[^\]]*\]\s*$/, '').trim());
  }
  return out;
}

const turns: Turn[] = [];
for (const runDir of positionals) {
  const v2 = readV2(runDir);
  for (const f of readdirSync(join(runDir, 'records')).filter((x) => x.startsWith('rc-') && x.includes('__gm-v2-heard__'))) {
    const r = JSON.parse(readFileSync(join(runDir, 'records', f), 'utf8')) as Rec;
    const s = scenarios.get(r.scenario)!;
    const log = (Array.isArray(r.storyLog) ? r.storyLog : String(r.storyLog).split('\n'));
    let last = '';
    for (const e of r.transcript) {
      if (e.kind !== 'player') {
        last = e.text;
        continue;
      }
      const session = `${r.scenario}/${r.mode}/${r.modelAlias}#1`;
      const cutLine = log.find((l) => l.startsWith(`[${e.stepId}] cut: `));
      turns.push({ key: r.key, scenario: r.scenario, turn: e.stepId, player: playerOf(s).name, raw: e.text, last, v2: v2.get(`${session}|${e.stepId}`) ?? '', v2cut: cutLine ? cutLine.slice(`[${e.stepId}] cut: `.length).split(' | ') : [] });
    }
  }
}

const store = join(o.out!, 'desk3.json');
const saved: { listeners: Record<string, string>; desk: Record<string, Desk | null> } = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : { listeners: {}, desk: {} };
for (const scn of [...new Set(turns.map((t) => t.scenario))]) {
  if (saved.listeners[scn] !== undefined) continue;
  const s = scenarios.get(scn)!;
  const prompt = prompts.render('gm.listeners', { player: playerOf(s).name, card: listenersCard(loadCardFile(s.world.card!), playerOf(s).name).slice(0, 12000) }).text;
  saved.listeners[scn] = listenersText((await llm.chatJSON(spec, { messages: [{ role: 'user', content: prompt }], params: role.params }, ListenersZ, { role: 'desk', schemaName: 'listeners' })).data);
}
await pool(turns.filter((t) => saved.desk[`${t.key}|${t.turn}`] === undefined), Number(o.parallel), async (t) => {
  const prompt = prompts.render('gm.desk', { player: t.player, last: t.last, input: t.raw, events: '', listeners: saved.listeners[t.scenario], ...OWNER_SIZES }).text;
  try {
    saved.desk[`${t.key}|${t.turn}`] = (await llm.chatJSON(spec, { messages: [{ role: 'user', content: prompt }], params: role.params }, DeskZ, { role: 'desk', schemaName: 'desk' })).data;
  } catch (e) {
    console.error(`${t.key} ${t.turn}: ${(e as Error).message.slice(0, 160)}`);
    saved.desk[`${t.key}|${t.turn}`] = null;
  }
});
writeFileSync(store, JSON.stringify(saved, null, 1));

const norm = (x: string) => x.toLowerCase().replace(/[“”"'‘’*_()\[\].,;:!?…—–-]/g, ' ').replace(/\s+/g, ' ').trim();
const v3 = new Map(turns.map((t) => [t, publicView(t.raw, saved.desk[`${t.key}|${t.turn}`] ?? undefined, { player: t.player, mode: 'remove' })]));

console.log('Listeners by card:');
for (const [k, v] of Object.entries(saved.listeners)) console.log(`- ${k}: ${v ? v.replace(/\n/g, ' ') : '(none)'}`);
const changed = turns.filter((t) => norm(t.v2) !== norm(v3.get(t)!.text));
const unmatched = [...v3.values()].reduce((n, v) => n + v.unmatched.length, 0);
const cutsV3 = [...v3.values()].reduce((n, v) => n + v.cut.length, 0);
console.log(`\nTurns: ${turns.length}; public version differs from v2 in ${changed.length}; v3 spans not found: ${unmatched}; cut pieces v2 ${turns.reduce((n, t) => n + t.v2cut.length, 0)}, v3 ${cutsV3}`);

// Errors the close reading confirmed in v2: is the missed private text gone in v3, is the wrongly cut text back?
if (o.labels) {
  const audit = JSON.parse(readFileSync(o.labels, 'utf8')) as { audit: { sessions: { card: string; model: string; missedPrivate: { turn: string; text: string }[]; wrongCuts: { turn: string; cut: string }[] }[] } }[];
  const quoteOf = (x: string) => x.replace(/^["“]/, '').split(/ \(|" \(|” \(| — |\s\/\s/)[0]!.replace(/["”]$/, '');
  const turnsOf = (card: string, model: string, turn: string) => {
    const ids = turn.match(/t\d+/g) ?? [];
    return turns.filter((t) => t.scenario === `rc-${card}` && t.key.includes(`__${model}~`) && ids.includes(t.turn));
  };
  let miss = 0, missFixed = 0, missUnknown = 0, wrong = 0, wrongFixed = 0, wrongUnknown = 0;
  const lines: string[] = [];
  for (const g of audit) for (const s of g.audit.sessions) {
    for (const m of s.missedPrivate) {
      const q = norm(quoteOf(m.text)).slice(0, 60);
      const ts = turnsOf(s.card, s.model, m.turn);
      if (!ts.length || !q || !ts.some((t) => norm(t.raw).includes(q))) { missUnknown++; continue; }
      miss++;
      const fixed = ts.filter((t) => norm(t.raw).includes(q)).every((t) => !norm(v3.get(t)!.text).includes(q));
      if (fixed) missFixed++;
      lines.push(`missed ${fixed ? 'FIXED' : 'still'} ${s.card}/${s.model} ${m.turn}: ${quoteOf(m.text).slice(0, 120)}`);
    }
    for (const w of s.wrongCuts) {
      const q = norm(quoteOf(w.cut)).slice(0, 60);
      const ts = turnsOf(s.card, s.model, w.turn);
      if (!ts.length || !q || !ts.some((t) => norm(t.raw).includes(q))) { wrongUnknown++; continue; }
      wrong++;
      const fixed = ts.filter((t) => norm(t.raw).includes(q)).every((t) => norm(v3.get(t)!.text).includes(q));
      if (fixed) wrongFixed++;
      lines.push(`wrong cut ${fixed ? 'FIXED' : 'still'} ${s.card}/${s.model} ${w.turn}: ${quoteOf(w.cut).slice(0, 120)}`);
    }
  }
  console.log(`\nConfirmed v2 errors: missed private ${missFixed}/${miss} fixed (${missUnknown} not checkable), wrong cuts ${wrongFixed}/${wrong} fixed (${wrongUnknown} not checkable)`);
  writeFileSync(join(o.out!, 'labels-check.txt'), lines.join('\n'));
}

// Every turn where v2 and v3 differ, for review.
const md = changed.map((t) => {
  const v = v3.get(t)!;
  return [`## ${t.key.replace('~desk-luna__1', '')} ${t.turn}`, '', '**Raw:**', '', t.raw, '', `**v2 cut:** ${t.v2cut.join(' | ') || '—'}`, '', `**v3 cut:** ${v.cut.join(' | ') || '—'}${v.unseen.length ? `\n\n**v3 unseen:** ${v.unseen.join(' | ')}` : ''}${v.unmatched.length ? `\n\n**v3 not found:** ${v.unmatched.join(' | ')}` : ''}`, '', '**v3 public:**', '', v.text, ''].join('\n');
});
writeFileSync(join(o.out!, 'diff.md'), md.join('\n'));
console.log(`\n${llm.totals.calls} call(s), $${llm.totals.costUsd.toFixed(4)} · ${o.out}`);
