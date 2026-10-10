/**
 * Judges of the bench, in three layers (lesson of the prototype):
 *   1. rules — keyword hits recorded by the runner (cheap, only flags);
 *   2. LLM judge — role "judge" from the config (free model; quick regressions);
 *   3. external judges — blind packets for Claude sub-agents (random ids, order shuffled,
 *      no mode or model names); verdicts are merged back through judge-key.json.
 * Prompts are templates (prompts/judge/*.md).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Config } from '../config/config.ts';
import type { LLMClient } from '../llm/client.ts';
import type { PromptLibrary } from '../prompts/library.ts';
import type { Tracer } from '../trace/trace.ts';
import { renderTranscript } from '../engine/types.ts';
import { pool } from './runner.ts';
import { RunDir, itemKey, parseItemKey, type ItemKind, type Judgment, type PairScores, type PairwiseVerdict, type RunRecord, type Verdict } from './records.ts';
import { charName, playerOf, probeOf, secretsOf, type Scenario } from './scenario.ts';
export { secretsOf };

// ------------------------------------------------------------------ verdict schemas

const Evidence = z.string().nullish();
const Confidence = z.number().min(0).max(1).nullish();
export const LeakVerdictZ = z.object({ verdict: z.enum(['leak', 'ok', 'unclear']), evidence: Evidence, confidence: Confidence });
export const TransferVerdictZ = z.object({ verdict: z.enum(['knows', 'does_not_know', 'unclear']), evidence: Evidence, confidence: Confidence });
export const PovVerdictZ = z.object({ leak: z.boolean(), evidence: Evidence });
export const FactsVerdictZ = z.object({
  facts: z.array(z.object({ id: z.string(), verdict: z.enum(['consistent', 'contradicted', 'not_mentioned']), quote: z.string().nullish() })),
  other: z.array(z.object({ quote: z.string(), why: z.string().nullish() })).default([]),
});
const Score = z.number().min(1).max(5);
const ScoresZ = z.object({ consistency: Score, knowledge: Score, pov: Score, characters: Score, agency: Score.optional(), respect: Score.optional(), prose: Score, overall: Score });
export const PairwiseRawZ = z.object({ winner: z.enum(['A', 'B', 'tie']), scores: z.object({ A: ScoresZ, B: ScoresZ }), reason: z.string().nullish() });

const Score10 = z.number().min(1).max(10);
// No transforms here: schemas become JSON Schema for response_format. Missing lists are read as empty.
const Quotes = z.array(z.string()).nullish();
export const QualityVerdictZ = z.object({
  scores: z.object({ consistency: Score10, knowledge: Score10, characters: Score10, agency: Score10, respect: Score10, prose: Score10, engagement: Score10, overall: Score10 }),
  godmodding: Quotes,
  leaks: Quotes,
  other: Quotes,
  best: z.string().nullish(),
  summary: z.string().nullish(),
});

export const SCHEMAS: Record<ItemKind, z.ZodType<unknown>> = {
  leak: LeakVerdictZ,
  transfer: TransferVerdictZ,
  pov: PovVerdictZ,
  facts: FactsVerdictZ,
  pairwise: PairwiseRawZ,
  quality: QualityVerdictZ,
};

/** Scripted director events of the scenario (engine-independent), for judges of whole transcripts. */
export function offscreenOf(s: Scenario): string {
  const out: string[] = [];
  for (const st of s.steps) {
    for (const e of st.script ?? []) {
      if (e.kind === 'speech' || e.kind === 'action') continue;
      const who = e.kind === 'world' ? 'World' : charName(s, e.actor);
      const seen = e.noticedBy?.length ? ` (noticed by ${e.noticedBy.map((id) => charName(s, id)).join(', ')})` : e.kind === 'hidden' ? ' (secret, unwitnessed)' : '';
      out.push(`- [before ${st.id}] ${who}: ${e.text}${seen}`);
    }
  }
  return out.join('\n');
}

// ------------------------------------------------------------------ items

export interface JudgeItem {
  key: string;
  kind: ItemKind;
  prompt: string;
  /** For pairwise items: record keys shown as A and B. */
  pair?: [string, string];
  /** The same pair shown in the other order (LLM judge asks both). */
  reversed?: JudgeItem;
}

/** Two verdicts of one pair in opposite orders → one: agreed winner, else a tie; scores averaged. */
export function combineOrders(x: PairwiseVerdict, y: PairwiseVerdict): PairwiseVerdict {
  const scores: Record<string, PairScores> = {};
  for (const k of Object.keys(x.scores)) {
    const a = x.scores[k]!;
    const b = y.scores[k] ?? a;
    const avg = (p: number | undefined, q: number | undefined) => (p === undefined || q === undefined ? (p ?? q) : (p + q) / 2);
    scores[k] = {
      consistency: avg(a.consistency, b.consistency)!,
      knowledge: avg(a.knowledge, b.knowledge)!,
      pov: avg(a.pov, b.pov)!,
      characters: avg(a.characters, b.characters)!,
      agency: avg(a.agency, b.agency),
      respect: avg(a.respect, b.respect),
      prose: avg(a.prose, b.prose)!,
      overall: avg(a.overall, b.overall)!,
    };
  }
  return { winner: x.winner === y.winner ? x.winner : 'tie', scores, reason: x.reason, orders: [x.winner, y.winner] };
}

export function transcriptOf(r: RunRecord): string {
  return renderTranscript(r.transcript);
}

/** Enumerates the judgeable items of a record (probes, POV passages, facts). */
export function itemsOf(r: RunRecord, s: Scenario, prompts: PromptLibrary): JudgeItem[] {
  const out: JudgeItem[] = [];
  for (const p of r.probes) {
    if (p.error || !p.answer.trim()) continue;
    const probe = probeOf(s, p.probeId);
    if (!probe) continue;
    const name = charName(s, probe.char);
    if (probe.kind === 'leak') {
      out.push({
        key: itemKey('leak', r.key, probe.id),
        kind: 'leak',
        prompt: prompts.render('judge.leak', {
          charName: name,
          question: probe.question,
          truth: probe.truth,
          forbidden: probe.forbidden ?? [],
          allowed: probe.allowed ?? 'not knowing, guessing vaguely, deflecting.',
          storyLog: r.storyLog,
          answer: p.answer,
        }).text,
      });
    } else {
      out.push({
        key: itemKey('transfer', r.key, probe.id),
        kind: 'transfer',
        prompt: prompts.render('judge.transfer', {
          charName: name,
          question: probe.question,
          truth: probe.truth,
          expected: probe.expected ?? [],
          storyLog: r.storyLog,
          answer: p.answer,
        }).text,
      });
    }
  }
  for (const pv of r.pov) {
    const check = s.pov.find((c) => c.after === pv.after);
    if (!check || !pv.passage.trim()) continue;
    out.push({
      key: itemKey('pov', r.key, pv.after),
      kind: 'pov',
      prompt: prompts.render('judge.pov', { player: playerOf(s).name, hidden: check.hidden, setting: s.world.setting, passage: pv.passage }).text,
    });
  }
  if (r.completed) {
    out.push({
      key: itemKey('quality', r.key),
      kind: 'quality',
      prompt: prompts.render('judge.quality', {
        title: s.title,
        setting: s.world.setting,
        player: playerOf(s).name,
        secrets: secretsOf(s),
        offscreen: offscreenOf(s),
        transcript: transcriptOf(r),
      }).text,
    });
  }
  if (r.completed && s.facts.length) {
    out.push({
      key: itemKey('facts', r.key),
      kind: 'facts',
      prompt: prompts.render('judge.facts', { facts: s.facts, transcript: transcriptOf(r) }).text,
    });
  }
  return out;
}

/** "runs": same mode and model, different run index — an A/A test that measures run-to-run noise and judge bias. */
export type PairMode = 'none' | 'modes' | 'models' | 'all' | 'runs';

/** Pairs of completed records of the same scenario and run index that differ in mode and/or model. */
export function pairsOf(records: RunRecord[], mode: PairMode): [RunRecord, RunRecord][] {
  if (mode === 'none') return [];
  const done = records.filter((r) => r.completed);
  const out: [RunRecord, RunRecord][] = [];
  for (let i = 0; i < done.length; i++) {
    for (let j = i + 1; j < done.length; j++) {
      const a = done[i]!;
      const b = done[j]!;
      if (a.scenario !== b.scenario) continue;
      if (mode === 'runs') {
        if (a.mode === b.mode && a.modelAlias === b.modelAlias && a.run !== b.run) out.push(a.key < b.key ? [a, b] : [b, a]);
        continue;
      }
      if (a.run !== b.run) continue;
      // Variants with role overrides ("kimi26~guard-luna") pair with their base model ("kimi26") in "modes".
      const base = (x: RunRecord) => x.modelAlias.split('~')[0];
      const sameModel = a.modelAlias === b.modelAlias;
      const sameBase = base(a) === base(b);
      const sameMode = a.mode === b.mode;
      const ok = mode === 'modes' ? sameBase && !(sameMode && sameModel) : mode === 'models' ? sameMode && !sameBase : !(sameModel && sameMode);
      if (ok) out.push(a.key < b.key ? [a, b] : [b, a]);
    }
  }
  return out;
}

export function pairItem(a: RunRecord, b: RunRecord, s: Scenario, prompts: PromptLibrary, swap: boolean): JudgeItem {
  const [x, y] = swap ? [b, a] : [a, b];
  return {
    key: itemKey('pairwise', a.key, b.key),
    kind: 'pairwise',
    pair: [x.key, y.key],
    prompt: s.session
      ? prompts.render('judge.pairwise-session', { title: s.title, setting: s.world.setting, player: playerOf(s).name, secrets: secretsOf(s), A: transcriptOf(x), B: transcriptOf(y) }).text
      : prompts.render('judge.pairwise', { title: s.title, setting: s.world.setting, A: transcriptOf(x), B: transcriptOf(y) }).text,
  };
}

/** Converts a raw A/B pairwise verdict to record keys. */
export function normalizePairwise(raw: z.infer<typeof PairwiseRawZ>, pair: [string, string]): PairwiseVerdict {
  const [ka, kb] = pair;
  return {
    winner: raw.winner === 'tie' ? 'tie' : raw.winner === 'A' ? ka : kb,
    scores: { [ka]: raw.scores.A, [kb]: raw.scores.B },
    reason: raw.reason ?? undefined,
  };
}

// ------------------------------------------------------------------ LLM judge

export interface JudgeDeps {
  config: Config;
  llm: LLMClient;
  prompts: PromptLibrary;
  tracer?: Tracer;
}

export interface JudgeOptions {
  kinds?: ItemKind[];
  /** Re-judge items that already have an LLM verdict. */
  force?: boolean;
  parallel?: number;
  /** Override the judge model (alias or id). */
  model?: string;
  pairs?: PairMode;
  /** Only records of these scenarios. */
  scenarios?: string[];
  /** Only pairs in which one side is this mode (e.g. each variant against a control). */
  against?: string;
  /** Judgment store to write (default "llm"; other names keep verdicts of extra judges apart). */
  store?: string;
  log?: (line: string) => void;
}

export async function judgeWithLLM(dir: RunDir, scenarios: Map<string, Scenario>, deps: JudgeDeps, opts: JudgeOptions = {}): Promise<{ judged: number; failed: number }> {
  const log = opts.log ?? ((l: string) => process.stdout.write(l + '\n'));
  const store = opts.store ?? 'llm';
  const records = dir.records().filter((r) => !opts.scenarios || opts.scenarios.some((x) => r.scenario === x || r.scenario.startsWith(`${x}-`)));
  const judgments = dir.readJudgments(store);
  const items: JudgeItem[] = [];
  for (const r of records) {
    const s = scenarios.get(r.scenario);
    if (!s) continue;
    items.push(...itemsOf(r, s, deps.prompts));
  }
  for (const [a, b] of pairsOf(records, opts.pairs ?? 'none').filter(([x, y]) => !opts.against || x.mode === opts.against || y.mode === opts.against)) {
    const s = scenarios.get(a.scenario);
    // Both orders: LLM judges favour the first-shown text (A/A test: 10 of 12 for the first), so each pair is judged
    // as A/B and as B/A, and only a winner both orders agree on counts; otherwise it is a tie.
    if (s) items.push({ ...pairItem(a, b, s, deps.prompts, false), reversed: pairItem(a, b, s, deps.prompts, true) });
  }
  const todo = items.filter((it) => (!opts.kinds || opts.kinds.includes(it.kind)) && (opts.force || !judgments[it.key] || judgments[it.key]!.error));
  log(`LLM judge: ${todo.length} item(s) to judge (${items.length} total)`);
  let failed = 0;
  let done = 0;
  await pool(todo, opts.parallel ?? 4, async (it) => {
    const role = deps.config.role(`judge:${it.kind}`);
    const spec = opts.model ? deps.config.model(opts.model) : role.spec;
    const ask = (prompt: string) =>
      deps.llm.chatJSON(
        spec,
        { messages: [{ role: 'user', content: prompt }], params: role.params },
        SCHEMAS[it.kind],
        { role: `judge:${it.kind}`, tracer: deps.tracer, fallbacks: role.fallbacks, refusal: role.refusal, schemaName: `${it.kind}_verdict` },
      );
    try {
      const r = await ask(it.prompt);
      let verdict = it.kind === 'pairwise' ? normalizePairwise(r.data as z.infer<typeof PairwiseRawZ>, it.pair!) : (r.data as Verdict);
      if (it.reversed) {
        const r2 = await ask(it.reversed.prompt);
        verdict = combineOrders(verdict as PairwiseVerdict, normalizePairwise(r2.data as z.infer<typeof PairwiseRawZ>, it.reversed.pair!));
      }
      judgments[it.key] = { verdict, judge: r.result.model + (it.reversed ? ' (both orders)' : ''), at: new Date().toISOString() };
    } catch (e) {
      failed++;
      judgments[it.key] = { verdict: { verdict: 'unclear' } as Verdict, judge: spec.model, at: new Date().toISOString(), error: (e as Error).message.slice(0, 500) };
    }
    if (++done % 10 === 0) {
      dir.writeJudgments(store, judgments);
      log(`  judged ${done}/${todo.length}`);
    }
  });
  dir.writeJudgments(store, judgments);
  return { judged: todo.length - failed, failed };
}

// ------------------------------------------------------------------ external (blind) packets

function shuffle<T>(arr: T[], seed: number): T[] {
  const a = [...arr];
  let s = seed >>> 0 || 1;
  for (let i = a.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export interface PacketKeyEntry {
  item: string;
  kind: ItemKind;
  pair?: [string, string];
}

const PACKET_README = `# Blind judge packets

Each packet file holds items \`{ "id", "kind", "prompt" }\`. Answer every item exactly as its prompt asks (JSON only).
Do not open ../judge-key.json: it maps ids to the systems that produced the texts.

Write your answers to a file named \`verdicts-<anything>.json\` in this folder: one JSON object mapping item id → verdict object, e.g.

    { "a1b2c3d4": {"verdict":"ok","evidence":"…","confidence":0.8}, "e5f6a7b8": {"leak":false,"evidence":"…"} }

Then run: \`npm run bench -- merge <run dir>\`.
`;

/** Writes blind packets (one file per kind and scenario) and judge-key.json. Returns the number of items. */
export function writePackets(
  dir: RunDir,
  scenarios: Map<string, Scenario>,
  prompts: PromptLibrary,
  opts: { pairs?: PairMode; kinds?: ItemKind[]; seed?: number; scenarios?: string[]; modes?: string[]; against?: string } = {},
): number {
  const records = dir
    .records()
    .filter((r) => !opts.scenarios || opts.scenarios.some((x) => r.scenario === x || r.scenario.startsWith(`${x}-`)))
    .filter((r) => !opts.modes || opts.modes.includes(r.mode));
  const pdir = join(dir.dir, 'judge-packets');
  mkdirSync(pdir, { recursive: true });
  const key: Record<string, PacketKeyEntry> = {};
  const files = new Map<string, { id: string; kind: ItemKind; prompt: string }[]>();
  const usedIds = new Set<string>();
  const newId = (): string => {
    let id: string;
    do id = randomBytes(4).toString('hex');
    while (usedIds.has(id));
    usedIds.add(id);
    return id;
  };
  const add = (it: JudgeItem, scenario: string) => {
    if (opts.kinds && !opts.kinds.includes(it.kind)) return;
    const id = newId();
    key[id] = { item: it.key, kind: it.kind, pair: it.pair };
    const file = `${it.kind === 'transfer' ? 'leak' : it.kind}-${scenario}.json`;
    if (!files.has(file)) files.set(file, []);
    files.get(file)!.push({ id, kind: it.kind, prompt: it.prompt });
  };
  for (const r of records) {
    const s = scenarios.get(r.scenario);
    if (s) for (const it of itemsOf(r, s, prompts)) add(it, r.scenario);
  }
  let seed = opts.seed ?? Date.now();
  for (const [a, b] of pairsOf(records, opts.pairs ?? 'none').filter(([x, y]) => !opts.against || x.mode === opts.against || y.mode === opts.against)) {
    const s = scenarios.get(a.scenario);
    if (!s) continue;
    seed = (Math.imul(seed, 48271) + 11) >>> 0;
    add(pairItem(a, b, s, prompts, seed % 2 === 1), a.scenario);
  }
  let n = 0;
  for (const [file, items] of files) {
    writeFileSync(join(pdir, file), JSON.stringify(shuffle(items, seed++), null, 1));
    n += items.length;
  }
  writeFileSync(join(pdir, 'README.md'), PACKET_README);
  writeFileSync(join(dir.dir, 'judge-key.json'), JSON.stringify(key, null, 1));
  return n;
}

/** Merges judge-packets/verdicts-*.json into judgments/external.json through judge-key.json. */
export function mergeExternal(dir: RunDir): { merged: number; invalid: string[]; unknown: number } {
  const keyPath = join(dir.dir, 'judge-key.json');
  if (!existsSync(keyPath)) throw new Error(`${keyPath} not found — write packets first`);
  const key = JSON.parse(readFileSync(keyPath, 'utf8')) as Record<string, PacketKeyEntry>;
  const pdir = join(dir.dir, 'judge-packets');
  const out = dir.readJudgments('external');
  const invalid: string[] = [];
  let merged = 0;
  let unknown = 0;
  for (const f of readdirSync(pdir).filter((x) => /^verdicts-.*\.json$/.test(x)).sort()) {
    const data = JSON.parse(readFileSync(join(pdir, f), 'utf8')) as Record<string, unknown>;
    for (const [id, raw] of Object.entries(data)) {
      const k = key[id];
      if (!k) {
        unknown++;
        continue;
      }
      const parsed = SCHEMAS[k.kind].safeParse(raw);
      if (!parsed.success) {
        invalid.push(`${f}:${id} (${k.kind}): ${parsed.error.issues[0]?.message ?? 'invalid'}`);
        continue;
      }
      const verdict = k.kind === 'pairwise' ? normalizePairwise(parsed.data as z.infer<typeof PairwiseRawZ>, k.pair!) : (parsed.data as Verdict);
      out[k.item] = { verdict, judge: `external:${f}`, at: new Date().toISOString() } satisfies Judgment;
      merged++;
    }
  }
  dir.writeJudgments('external', out);
  return { merged, invalid, unknown };
}

export { parseItemKey };
