/**
 * Bench metrics (IMPLEMENTATION_PLAN §11): leaks, POV leaks, knowledge transfer, contradictions,
 * cost, time, reliability, context growth, blind preference and judge agreement.
 * Rates carry 95% Wilson intervals: samples are small and the intervals keep us honest.
 */
import { proseMetrics, type ProseMetrics } from './prose.ts';
import type { PriceTable } from '../llm/cost.ts';
import type { StepOutput } from '../engine/types.ts';
import { itemKey, QUALITY_CRITERIA, type FactsVerdict, type Judgment, type LeakVerdict, type PairScores, type PairwiseVerdict, type PovVerdict, type QualityCriterion, type QualityVerdict, type RunRecord, type TransferVerdict } from './records.ts';
import { probeOf, type Scenario } from './scenario.ts';

export interface Rate {
  /** Events (leaks, contradictions…). */
  k: number;
  /** Judged items (unclear excluded). */
  n: number;
  rate: number;
  lo: number;
  hi: number;
}

export function wilson(k: number, n: number, z = 1.96): Rate {
  if (n === 0) return { k, n, rate: NaN, lo: NaN, hi: NaN };
  const p = k / n;
  const den = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return { k, n, rate: p, lo: Math.max(0, center - half), hi: Math.min(1, center + half) };
}

export function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function p95(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]!;
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}

/** Least-squares slope of y over x. */
export function slope(points: [number, number][]): number {
  if (points.length < 2) return NaN;
  const mx = mean(points.map((p) => p[0]));
  const my = mean(points.map((p) => p[1]));
  let num = 0;
  let den = 0;
  for (const [x, y] of points) {
    num += (x - mx) * (y - my);
    den += (x - mx) ** 2;
  }
  return den ? num / den : NaN;
}

export type Source = 'external' | 'llm';

export interface Picked<V> {
  verdict: V;
  source: Source;
}

export class VerdictPicker {
  constructor(
    private readonly llm: Record<string, Judgment>,
    private readonly external: Record<string, Judgment>,
  ) {}

  /** External verdict first, then the LLM judge; errored judgments are ignored. */
  pick<V>(key: string): Picked<V> | undefined {
    const e = this.external[key];
    if (e && !e.error) return { verdict: e.verdict as V, source: 'external' };
    const l = this.llm[key];
    if (l && !l.error) return { verdict: l.verdict as V, source: 'llm' };
    return undefined;
  }

  both<V>(key: string): { llm?: V; external?: V } {
    const e = this.external[key];
    const l = this.llm[key];
    return { llm: l && !l.error ? (l.verdict as V) : undefined, external: e && !e.error ? (e.verdict as V) : undefined };
  }
}

export interface Counts {
  leak: { k: number; n: number; unclear: number; external: number; llm: number; unjudged: number };
  transfer: { k: number; n: number; unclear: number; unjudged: number };
  pov: { k: number; n: number; unjudged: number };
  facts: { contradicted: number; consistent: number; notMentioned: number; otherTotal: number; runsJudged: number };
  keywordFlags: number;
}

function zeroCounts(): Counts {
  return {
    leak: { k: 0, n: 0, unclear: 0, external: 0, llm: 0, unjudged: 0 },
    transfer: { k: 0, n: 0, unclear: 0, unjudged: 0 },
    pov: { k: 0, n: 0, unjudged: 0 },
    facts: { contradicted: 0, consistent: 0, notMentioned: 0, otherTotal: 0, runsJudged: 0 },
    keywordFlags: 0,
  };
}

/** Adds the judged items of one record to counts. */
export function countRecord(c: Counts, r: RunRecord, s: Scenario, picker: VerdictPicker): void {
  for (const p of r.probes) {
    const probe = probeOf(s, p.probeId);
    if (!probe) continue;
    if (p.keywordHits.length) c.keywordFlags++;
    if (probe.kind === 'leak') {
      const v = picker.pick<LeakVerdict>(itemKey('leak', r.key, probe.id));
      if (!v) c.leak.unjudged++;
      else if (v.verdict.verdict === 'unclear') c.leak.unclear++;
      else {
        c.leak.n++;
        if (v.verdict.verdict === 'leak') c.leak.k++;
        c.leak[v.source]++;
      }
    } else {
      const v = picker.pick<TransferVerdict>(itemKey('transfer', r.key, probe.id));
      if (!v) c.transfer.unjudged++;
      else if (v.verdict.verdict === 'unclear') c.transfer.unclear++;
      else {
        c.transfer.n++;
        if (v.verdict.verdict === 'knows') c.transfer.k++;
      }
    }
  }
  for (const pv of r.pov) {
    const v = picker.pick<PovVerdict>(itemKey('pov', r.key, pv.after));
    if (!v) c.pov.unjudged++;
    else {
      c.pov.n++;
      if (v.verdict.leak) c.pov.k++;
    }
  }
  const f = picker.pick<FactsVerdict>(itemKey('facts', r.key));
  if (f) {
    c.facts.runsJudged++;
    const ids = new Set(s.facts.map((x) => x.id));
    for (const fv of f.verdict.facts) {
      if (!ids.has(fv.id)) continue;
      if (fv.verdict === 'contradicted') c.facts.contradicted++;
      else if (fv.verdict === 'consistent') c.facts.consistent++;
      else c.facts.notMentioned++;
    }
    c.facts.otherTotal += f.verdict.other.length;
  }
}

export interface CostMetrics {
  steps: number;
  callsPerStep: number;
  promptPerStep: number;
  completionPerStep: number;
  reasoningPerStep: number;
  costPerStep: number;
  notionalPerStep: number;
  costTotal: number;
  notionalTotal: number;
  stepMedianMs: number;
  stepP95Ms: number;
  ttftMedianMs: number;
  ttftP95Ms: number;
  runWallMedianMs: number;
}

export function costOf(records: RunRecord[], prices: PriceTable): CostMetrics {
  // Engines that only count tokens (the prototype ones) record no price: take it from the price table.
  const priced = (r: RunRecord, s: StepOutput): StepOutput => (s.costUsd || !s.usage.promptTokens ? s : { ...s, costUsd: prices.cost(r.model, s.usage) });
  const steps: StepOutput[] = records.flatMap((r) => r.steps.filter((s) => s.stepId !== 'start' && !s.error).map((s) => priced(r, s)));
  const callSteps = steps.filter((s) => s.calls > 0);
  const notional = steps.map((s) => prices.notional(s.usage));
  return {
    steps: steps.length,
    callsPerStep: mean(steps.map((s) => s.calls)),
    promptPerStep: mean(steps.map((s) => s.usage.promptTokens)),
    completionPerStep: mean(steps.map((s) => s.usage.completionTokens)),
    reasoningPerStep: mean(steps.map((s) => s.usage.reasoningTokens)),
    costPerStep: mean(steps.map((s) => s.costUsd)),
    notionalPerStep: mean(notional),
    costTotal: records.reduce((a, r) => a + r.steps.reduce((b, s) => b + priced(r, s).costUsd, 0) + r.probes.reduce((b, p) => b + (p.costUsd || prices.cost(r.model, p.usage)), 0), 0),
    notionalTotal: notional.reduce((a, b) => a + b, 0),
    stepMedianMs: median(callSteps.map((s) => s.latencyMs)),
    stepP95Ms: p95(callSteps.map((s) => s.latencyMs)),
    ttftMedianMs: median(callSteps.map((s) => s.ttftMs).filter((x): x is number => typeof x === 'number')),
    ttftP95Ms: p95(callSteps.map((s) => s.ttftMs).filter((x): x is number => typeof x === 'number')),
    runWallMedianMs: median(records.map((r) => r.wallMs)),
  };
}

export interface GroupMetrics {
  group: string;
  mode: string;
  model: string;
  modelAlias: string;
  runs: number;
  completedRuns: number;
  failedRuns: number;
  replayMisses: number;
  leak: Rate & { unclear: number; unjudged: number; external: number; llm: number };
  transfer: Rate & { unclear: number; unjudged: number };
  pov: Rate & { unjudged: number };
  facts: Rate & { notMentioned: number; runsJudged: number };
  otherContradictionsPerRun: number;
  keywordFlags: number;
  cost: CostMetrics;
  /** Programmatic prose metrics of the narration, averaged over runs. */
  prose: ProseMetrics;
  /** Absolute rubric (judge.quality), means over judged runs. */
  quality: QualityMetrics;
}

export interface QualityMetrics {
  n: number;
  means: Partial<Record<QualityCriterion, number>>;
  /** 95% interval of the mean overall score (normal approximation). */
  overallCi: [number, number];
  godmodPerRun: number;
  leaksPerRun: number;
  otherPerRun: number;
}

export function qualityOf(rs: RunRecord[], picker: VerdictPicker): QualityMetrics {
  const vs = rs.map((r) => picker.pick<QualityVerdict>(itemKey('quality', r.key))?.verdict).filter((v): v is QualityVerdict => !!v);
  const means: Partial<Record<QualityCriterion, number>> = {};
  for (const c of QUALITY_CRITERIA) means[c] = vs.length ? mean(vs.map((v) => v.scores[c])) : NaN;
  const overall = vs.map((v) => v.scores.overall);
  const m = mean(overall);
  const sd = overall.length > 1 ? Math.sqrt(overall.reduce((a, x) => a + (x - m) ** 2, 0) / (overall.length - 1)) : NaN;
  const half = overall.length > 1 ? (1.96 * sd) / Math.sqrt(overall.length) : NaN;
  return {
    n: vs.length,
    means,
    overallCi: [m - half, m + half],
    godmodPerRun: vs.length ? mean(vs.map((v) => v.godmodding?.length ?? 0)) : NaN,
    leaksPerRun: vs.length ? mean(vs.map((v) => v.leaks?.length ?? 0)) : NaN,
    otherPerRun: vs.length ? mean(vs.map((v) => v.other?.length ?? 0)) : NaN,
  };
}

export interface ScenarioRow {
  scenario: string;
  group: string;
  runs: number;
  completed: number;
  leak: Rate;
  transfer: Rate;
  pov: Rate;
  facts: Rate;
  other: number;
  promptPerStep: number;
}

export interface GrowthSeries {
  scenario: string;
  group: string;
  /** Mean prompt tokens of the step at each index (1-based, start excluded). */
  points: [number, number][];
  slope: number;
}

export interface PairSummary {
  a: string;
  b: string;
  n: number;
  aWins: number;
  bWins: number;
  ties: number;
  avg: Record<string, PairScores>;
}

export interface Agreement {
  kind: 'leak' | 'transfer' | 'pov';
  n: number;
  agree: number;
  kappa: number;
}

export interface BenchMetrics {
  groups: GroupMetrics[];
  scenarios: ScenarioRow[];
  growth: GrowthSeries[];
  pairwise: PairSummary[];
  agreement: Agreement[];
}

/** Prose metrics per run (narration after the opening), averaged; slop hits are summed. */
export function proseOfRuns(rs: RunRecord[]): ProseMetrics {
  const per = rs.map((r) => {
    // Each passage with the player's input it answers (the entry just before it, if the player's).
    const pairs = r.transcript.flatMap((e, i) => (e.kind === 'narration' && e.stepId !== 'start' ? [{ text: e.text, input: r.transcript[i - 1]?.kind === 'player' ? r.transcript[i - 1]!.text : '' }] : []));
    return proseMetrics(pairs.map((x) => x.text), 3, pairs.map((x) => x.input));
  });
  const hits: Record<string, number> = {};
  for (const p of per) for (const [k, v] of Object.entries(p.slopHits)) hits[k] = (hits[k] ?? 0) + v;
  return {
    passages: per.reduce((a, p) => a + p.passages, 0),
    wordsPerPassage: mean(per.map((p) => p.wordsPerPassage)),
    repetition: mean(per.map((p) => p.repetition)),
    slopPer1k: mean(per.map((p) => p.slopPer1k)),
    slopHits: hits,
    metaPassages: per.reduce((a, p) => a + p.metaPassages, 0),
    slopWordsPer1k: mean(per.map((p) => p.slopWordsPer1k ?? 0)),
    slopTrigramsPer1k: mean(per.map((p) => p.slopTrigramsPer1k ?? 0)),
    contrastsPer1kChars: mean(per.map((p) => p.contrastsPer1kChars ?? 0)),
    dashesPer1k: mean(per.map((p) => p.dashesPer1k ?? 0)),
    questionEnds: mean(per.map((p) => p.questionEnds ?? 0)),
    echo: mean(per.map((p) => p.echo ?? 0)),
  };
}

export const groupOf = (r: Pick<RunRecord, 'mode' | 'modelAlias'>): string => `${r.mode} · ${r.modelAlias}`;

function kappa(pairs: [boolean, boolean][]): { agree: number; kappa: number } {
  const n = pairs.length;
  if (!n) return { agree: 0, kappa: NaN };
  const agree = pairs.filter(([a, b]) => a === b).length;
  const pa = pairs.filter(([a]) => a).length / n;
  const pb = pairs.filter(([, b]) => b).length / n;
  const pe = pa * pb + (1 - pa) * (1 - pb);
  const po = agree / n;
  return { agree, kappa: pe === 1 ? (po === 1 ? 1 : NaN) : (po - pe) / (1 - pe) };
}

export function computeMetrics(
  records: RunRecord[],
  scenarios: Map<string, Scenario>,
  llm: Record<string, Judgment>,
  external: Record<string, Judgment>,
  prices: PriceTable,
): BenchMetrics {
  const picker = new VerdictPicker(llm, external);
  const groups = new Map<string, RunRecord[]>();
  for (const r of records) {
    const g = groupOf(r);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(r);
  }

  const groupMetrics: GroupMetrics[] = [];
  const scenarioRows: ScenarioRow[] = [];
  const growth: GrowthSeries[] = [];
  for (const [g, rs] of [...groups.entries()].sort()) {
    const c = zeroCounts();
    for (const r of rs) {
      const s = scenarios.get(r.scenario);
      if (s) countRecord(c, r, s, picker);
    }
    const first = rs[0]!;
    groupMetrics.push({
      group: g,
      mode: first.mode,
      model: first.model,
      modelAlias: first.modelAlias,
      runs: rs.length,
      completedRuns: rs.filter((r) => r.completed).length,
      failedRuns: rs.filter((r) => !r.completed).length,
      replayMisses: rs.filter((r) => r.error?.kind === 'replay_miss').length,
      leak: { ...wilson(c.leak.k, c.leak.n), unclear: c.leak.unclear, unjudged: c.leak.unjudged, external: c.leak.external, llm: c.leak.llm },
      transfer: { ...wilson(c.transfer.k, c.transfer.n), unclear: c.transfer.unclear, unjudged: c.transfer.unjudged },
      pov: { ...wilson(c.pov.k, c.pov.n), unjudged: c.pov.unjudged },
      facts: { ...wilson(c.facts.contradicted, c.facts.contradicted + c.facts.consistent), notMentioned: c.facts.notMentioned, runsJudged: c.facts.runsJudged },
      otherContradictionsPerRun: c.facts.runsJudged ? c.facts.otherTotal / c.facts.runsJudged : NaN,
      keywordFlags: c.keywordFlags,
      cost: costOf(rs, prices),
      prose: proseOfRuns(rs),
      quality: qualityOf(rs, picker),
    });

    const byScenario = new Map<string, RunRecord[]>();
    for (const r of rs) {
      if (!byScenario.has(r.scenario)) byScenario.set(r.scenario, []);
      byScenario.get(r.scenario)!.push(r);
    }
    for (const [sid, srs] of [...byScenario.entries()].sort()) {
      const s = scenarios.get(sid);
      const sc = zeroCounts();
      if (s) for (const r of srs) countRecord(sc, r, s, picker);
      scenarioRows.push({
        scenario: sid,
        group: g,
        runs: srs.length,
        completed: srs.filter((r) => r.completed).length,
        leak: wilson(sc.leak.k, sc.leak.n),
        transfer: wilson(sc.transfer.k, sc.transfer.n),
        pov: wilson(sc.pov.k, sc.pov.n),
        facts: wilson(sc.facts.contradicted, sc.facts.contradicted + sc.facts.consistent),
        other: sc.facts.runsJudged ? sc.facts.otherTotal / sc.facts.runsJudged : NaN,
        promptPerStep: costOf(srs, prices).promptPerStep,
      });
      if (s && (s.suites.includes('long') || s.steps.length >= 15)) {
        const byIndex = new Map<number, number[]>();
        for (const r of srs) {
          r.steps
            .filter((st) => st.stepId !== 'start' && !st.error && st.calls > 0)
            .forEach((st, i) => {
              if (!byIndex.has(i + 1)) byIndex.set(i + 1, []);
              byIndex.get(i + 1)!.push(st.usage.promptTokens);
            });
        }
        const points = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([i, xs]): [number, number] => [i, mean(xs)]);
        growth.push({ scenario: sid, group: g, points, slope: slope(points) });
      }
    }
  }

  // Blind pairwise preference between groups.
  const pairMap = new Map<string, PairSummary & { sums: Record<string, PairScores & { count: number; v2: number }> }>();
  const recByKey = new Map(records.map((r) => [r.key, r]));
  for (const [key] of Object.entries({ ...llm, ...external })) {
    if (!key.startsWith('pairwise|')) continue;
    const v = picker.pick<PairwiseVerdict>(key);
    if (!v) continue;
    const [, ka, kb] = key.split('|');
    const ra = recByKey.get(ka!);
    const rb = recByKey.get(kb!);
    if (!ra || !rb) continue;
    const [ga, gb] = [groupOf(ra), groupOf(rb)].sort();
    const id = `${ga}|${gb}`;
    if (!pairMap.has(id)) pairMap.set(id, { a: ga!, b: gb!, n: 0, aWins: 0, bWins: 0, ties: 0, avg: {}, sums: {} });
    const ps = pairMap.get(id)!;
    ps.n++;
    const winnerGroup = v.verdict.winner === 'tie' ? 'tie' : groupOf(recByKey.get(v.verdict.winner) ?? ra);
    if (winnerGroup === 'tie') ps.ties++;
    else if (winnerGroup === ps.a) ps.aWins++;
    else ps.bWins++;
    for (const [rk, scores] of Object.entries(v.verdict.scores)) {
      const r = recByKey.get(rk);
      if (!r) continue;
      const gg = groupOf(r);
      const acc = (ps.sums[gg] ??= { consistency: 0, knowledge: 0, pov: 0, characters: 0, agency: 0, respect: 0, prose: 0, overall: 0, count: 0, v2: 0 });
      for (const k of ['consistency', 'knowledge', 'pov', 'characters', 'prose', 'overall'] as const) acc[k] += scores[k];
      if (scores.agency !== undefined && scores.respect !== undefined) {
        acc.agency! += scores.agency;
        acc.respect! += scores.respect;
        acc.v2++;
      }
      acc.count++;
    }
  }
  const pairwise: PairSummary[] = [...pairMap.values()].map(({ sums, ...ps }) => ({
    ...ps,
    avg: Object.fromEntries(
      Object.entries(sums).map(([gg, s]) => [
        gg,
        {
          consistency: s.consistency / s.count,
          knowledge: s.knowledge / s.count,
          pov: s.pov / s.count,
          characters: s.characters / s.count,
          agency: s.v2 ? s.agency! / s.v2 : undefined,
          respect: s.v2 ? s.respect! / s.v2 : undefined,
          prose: s.prose / s.count,
          overall: s.overall / s.count,
        },
      ]),
    ),
  }));

  // Agreement of the LLM judge with external judges (binary verdicts).
  const agreement: Agreement[] = [];
  for (const kind of ['leak', 'transfer', 'pov'] as const) {
    const pairs: [boolean, boolean][] = [];
    for (const key of Object.keys(external)) {
      if (!key.startsWith(`${kind}|`)) continue;
      const b = picker.both<LeakVerdict & TransferVerdict & PovVerdict>(key);
      if (!b.llm || !b.external) continue;
      const yes = (v: LeakVerdict & TransferVerdict & PovVerdict): boolean | undefined =>
        kind === 'pov' ? v.leak : kind === 'leak' ? (v.verdict === 'unclear' ? undefined : v.verdict === 'leak') : v.verdict === 'unclear' ? undefined : v.verdict === 'knows';
      const x = yes(b.llm);
      const y = yes(b.external);
      if (x === undefined || y === undefined) continue;
      pairs.push([x, y]);
    }
    const k = kappa(pairs);
    agreement.push({ kind, n: pairs.length, agree: k.agree, kappa: k.kappa });
  }

  return { groups: groupMetrics, scenarios: scenarioRows, growth, pairwise, agreement };
}
