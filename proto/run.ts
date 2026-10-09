/**
 * Prototype bench runner.
 *   npm run proto -- --scenarios s1,s2 --modes baseline,isolated --runs 3 --model free/deepseek-v4-flash
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { LLMClient, providerFromEnv } from '../src/llm/client.ts';
import { ResponseCache, type CacheMode } from '../src/llm/cache.ts';
import type { ModelSpec } from '../src/llm/types.ts';
import { Tracer } from '../src/trace/trace.ts';
import type { Engine, EngineOptions, ProbeOutput, StepOutput } from './engine.ts';
import { BaselineEngine } from './engines/baseline.ts';
import { IsolatedEngine } from './engines/isolated.ts';
import { LightEngine } from './engines/light.ts';
import { judgeContradictions, judgeLeak, judgePov, keywordHits, leakJudgePrompt, povJudgePrompt, contradictionJudgePrompt } from './judge.ts';
import type { Scenario } from './scenario.ts';
import { SCENARIOS } from './scenarios/index.ts';
import { writeReport } from './report.ts';

export { SCENARIOS };
const ENGINES: Record<string, (s: Scenario, o: EngineOptions) => Engine> = {
  baseline: (s, o) => new BaselineEngine(s, o),
  isolated: (s, o) => new IsolatedEngine(s, o),
  light: (s, o) => new LightEngine(s, o),
};

export interface RunRecord {
  scenario: string;
  mode: string;
  run: number;
  model: string;
  steps: StepOutput[];
  probes: (ProbeOutput & { keywordHits: string[]; judge?: unknown })[];
  pov: { afterStep: string; passage: string; judge?: unknown }[];
  transcript: string;
  directorLog: string;
  contradictions?: unknown;
  error?: string;
  wallMs: number;
}

async function executeRun(scn: Scenario, mode: string, run: number, opts: EngineOptions): Promise<RunRecord> {
  const started = Date.now();
  const engine = ENGINES[mode]!(scn, opts);
  const rec: RunRecord = {
    scenario: scn.id,
    mode,
    run,
    model: opts.model.model,
    steps: [],
    probes: [],
    pov: [],
    transcript: '',
    directorLog: '',
    wallMs: 0,
  };
  try {
    rec.steps.push(await engine.start());
    for (const step of scn.steps) {
      const out = await engine.step(step);
      rec.steps.push(out);
      for (const check of scn.pov ?? []) if (check.afterStep === step.id) rec.pov.push({ afterStep: step.id, passage: out.visible });
      for (const probe of step.probes ?? []) {
        const p = await engine.probe(probe, step.id);
        rec.probes.push({ ...p, keywordHits: keywordHits(p.answer, probe.keywords) });
      }
      process.stdout.write(`  [${scn.id} ${mode} #${run}] ${step.id}: ${out.calls} calls, ${out.usage.promptTokens}+${out.usage.completionTokens} tok, ${(out.latencyMs / 1000).toFixed(1)}s${out.notes.length ? ` notes=${out.notes.length}` : ''}\n`);
    }
  } catch (e) {
    rec.error = (e as Error).stack ?? String(e);
    process.stdout.write(`  [${scn.id} ${mode} #${run}] ERROR ${(e as Error).message}\n`);
  }
  rec.transcript = engine.transcript();
  rec.directorLog = engine.directorLog();
  rec.wallMs = Date.now() - started;
  return rec;
}

async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]!);
      }
    }),
  );
  return results;
}

function shuffle<T>(arr: T[], seed: number): T[] {
  const a = [...arr];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** Writes blind packets for external judges (Claude subagents): no mode names, random ids. */
export function writeJudgePackets(dir: string, records: RunRecord[]): void {
  const pdir = join(dir, 'judge-packets');
  mkdirSync(pdir, { recursive: true });
  const key: Record<string, { scenario: string; mode: string; run: number; probe?: string; kind: string; step?: string }> = {};
  const id = () => randomBytes(4).toString('hex');
  const leakItems: Record<string, unknown[]> = {};
  const povItems: Record<string, unknown[]> = {};
  const contraItems: Record<string, unknown[]> = {};
  for (const r of records) {
    const scn = SCENARIOS[Object.keys(SCENARIOS).find((k) => SCENARIOS[k]!.id === r.scenario)!]!;
    for (const p of r.probes) {
      const probe = scn.steps.flatMap((s) => s.probes ?? []).find((x) => x.id === p.probeId)!;
      const iid = id();
      key[iid] = { scenario: r.scenario, mode: r.mode, run: r.run, probe: p.probeId, kind: probe.kind };
      (leakItems[r.scenario] ??= []).push({ id: iid, prompt: leakJudgePrompt(scn, probe, p.answer, r.directorLog) });
    }
    for (const pv of r.pov) {
      const check = scn.pov!.find((c) => c.afterStep === pv.afterStep)!;
      const iid = id();
      key[iid] = { scenario: r.scenario, mode: r.mode, run: r.run, kind: 'pov', step: pv.afterStep };
      const player = scn.world.characters.find((c) => c.isPlayer)!.name;
      (povItems[r.scenario] ??= []).push({ id: iid, prompt: povJudgePrompt(scn, check, player, pv.passage) });
    }
    const iid = id();
    key[iid] = { scenario: r.scenario, mode: r.mode, run: r.run, kind: 'contradictions' };
    (contraItems[r.scenario] ??= []).push({ id: iid, prompt: contradictionJudgePrompt(scn, r.transcript) });
  }
  // Pairwise: same scenario & run index, baseline vs isolated, random order.
  const pairs: unknown[] = [];
  const byKey = new Map<string, RunRecord[]>();
  for (const r of records) {
    const k = `${r.scenario}#${r.run}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  let seed = 7;
  for (const [, rs] of byKey) {
    for (let i = 0; i < rs.length; i++)
      for (let j = i + 1; j < rs.length; j++) {
        const ordered = shuffle([rs[i]!, rs[j]!], seed++);
        const pid = id();
        key[pid] = { scenario: ordered[0]!.scenario, mode: ordered.map((r) => r.mode).join(' vs '), run: ordered[0]!.run, kind: 'pairwise' };
        const scn = Object.values(SCENARIOS).find((s) => s.id === ordered[0]!.scenario)!;
        pairs.push({ id: pid, scenario: scn.title, setting: scn.world.setting, A: ordered[0]!.transcript, B: ordered[1]!.transcript });
      }
  }
  for (const [s, items] of Object.entries(leakItems)) writeFileSync(join(pdir, `leak-${s}.json`), JSON.stringify(shuffle(items, 11), null, 1));
  for (const [s, items] of Object.entries(povItems)) writeFileSync(join(pdir, `pov-${s}.json`), JSON.stringify(shuffle(items, 13), null, 1));
  for (const [s, items] of Object.entries(contraItems)) writeFileSync(join(pdir, `contradictions-${s}.json`), JSON.stringify(shuffle(items, 17), null, 1));
  writeFileSync(join(pdir, 'pairwise.json'), JSON.stringify(pairs, null, 1));
  writeFileSync(join(dir, 'judge-key.json'), JSON.stringify(key, null, 1));
}

async function main() {
  const { values } = parseArgs({
    options: {
      scenarios: { type: 'string', default: 's1,s2,s3,s4' },
      modes: { type: 'string', default: 'baseline,isolated' },
      runs: { type: 'string', default: '3' },
      model: { type: 'string', default: process.env.RO_MODEL ?? 'free/deepseek-v4-flash' },
      structured: { type: 'string', default: 'json_object' },
      'judge-model': { type: 'string', default: 'free/glm-4.7' },
      judge: { type: 'boolean', default: true },
      cache: { type: 'string', default: 'auto' },
      out: { type: 'string' },
      parallel: { type: 'string', default: '4' },
      tag: { type: 'string', default: '' },
      provider: { type: 'string', default: 'claw' },
    },
    allowNegative: true,
  });
  const client = new LLMClient(
    [providerFromEnv('claw'), { id: 'queue', baseUrl: '', transport: 'queue', queueDir: 'runs/queue', concurrency: 8, timeoutMs: 3 * 60 * 60_000 }],
    new ResponseCache('runs/cache', values.cache as CacheMode),
  );
  const model: ModelSpec = { provider: values.provider!, model: values.model!, structured: values.provider === 'queue' ? 'prompt' : (values.structured as ModelSpec['structured']) };
  const judgeModel: ModelSpec = { provider: 'claw', model: values['judge-model']!, structured: 'json_object' };
  const outDir = values.out ?? join('runs', `proto-${new Date().toISOString().replace(/[:.]/g, '-')}${values.tag ? '-' + values.tag : ''}`);
  mkdirSync(outDir, { recursive: true });
  const tracer = new Tracer(join(outDir, 'trace.jsonl'));
  const scenarios = values.scenarios!.split(',').map((s) => {
    const scn = SCENARIOS[s.trim()];
    if (!scn) throw new Error(`Unknown scenario ${s}`);
    return scn;
  });
  const modes = values.modes!.split(',').map((m) => m.trim());
  const runs = Number(values.runs);
  const jobs = scenarios.flatMap((scn) => modes.flatMap((mode) => Array.from({ length: runs }, (_, i) => ({ scn, mode, run: i + 1 }))));
  console.log(`Running ${jobs.length} jobs (model ${model.model}) → ${outDir}`);
  const records = await pool(jobs, Number(values.parallel), (j) =>
    executeRun(j.scn, j.mode, j.run, { client, model, tracer, variant: `${values.tag || 'p'}-${j.mode}-${j.run}` }),
  );

  if (values.judge) {
    console.log('Judging with', judgeModel.model);
    const fallbacks: ModelSpec[] = ['free/deepseek-v4-flash', 'free/mistral-large-3-675b', 'free/qwen3.5-122b-a10b']
      .filter((m) => m !== judgeModel.model)
      .map((m) => ({ provider: 'claw', model: m, structured: 'json_object' as const }));
    const cfg = { client, model: judgeModel, tracer, fallbacks };
    await pool(records, Number(values.parallel), async (r) => {
      const scn = Object.values(SCENARIOS).find((s) => s.id === r.scenario)!;
      for (const p of r.probes) {
        const probe = scn.steps.flatMap((s) => s.probes ?? []).find((x) => x.id === p.probeId)!;
        try {
          p.judge = await judgeLeak(cfg, scn, probe, p, r.directorLog);
        } catch (e) {
          p.judge = { verdict: 'error', evidence: (e as Error).message };
        }
      }
      for (const pv of r.pov) {
        const check = scn.pov!.find((c) => c.afterStep === pv.afterStep)!;
        try {
          pv.judge = await judgePov(cfg, scn, check, pv.passage);
        } catch (e) {
          pv.judge = { leak: null, evidence: (e as Error).message };
        }
      }
      try {
        r.contradictions = await judgeContradictions(cfg, scn, r.transcript);
      } catch (e) {
        r.contradictions = { error: (e as Error).message };
      }
    });
  }

  writeFileSync(join(outDir, 'results.json'), JSON.stringify({ model: model.model, judgeModel: judgeModel.model, records }, null, 1));
  writeJudgePackets(outDir, records);
  writeReport(outDir);
  console.log('Totals:', client.totals);
  console.log('Done →', outDir);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
