/**
 * Bench runner: scenarios × modes × models × runs, in parallel, resumable.
 * Every finished run is written to records/<key>.json at once, so an interrupted bench loses
 * at most the runs in flight; --resume skips finished ones.
 */
import { execSync } from 'node:child_process';
import type { Config } from '../config/config.ts';
import type { LLMClient } from '../llm/client.ts';
import { LLMError } from '../llm/types.ts';
import type { PromptLibrary } from '../prompts/library.ts';
import { Tracer } from '../trace/trace.ts';
import { engineFactory, type Engine } from '../engine/types.ts';
import { RunDir, recordKey, type RunMeta, type RunRecord } from './records.ts';
import { SimulatedPlayer } from './player.ts';
import { scenarioHash, type Scenario } from './scenario.ts';

export interface RunOptions {
  scenarios: Scenario[];
  modes: string[];
  /** Model references (aliases or ids); every engine role uses the model of its job. */
  models: string[];
  runs: number;
  tag: string;
  /** Placeholders: {tag} {scenario} {mode} {model} {run}. Default "{tag}-{mode}-{run}" (prototype-compatible). */
  variantFormat?: string;
  parallel?: number;
  resume?: boolean;
  /** Progress lines (default: stdout). */
  log?: (line: string) => void;
  argv?: string[];
}

export interface BenchDeps {
  config: Config;
  llm: LLMClient;
  prompts: PromptLibrary;
}

/**
 * Engine model reference with per-role overrides: "qwen37f" or "qwen37f/writer=kimi26/mind=ds-flash".
 * The base model plays every engine role; listed roles get their own model.
 */
export function parseModelRef(ref: string): { base: string; roles: Record<string, string> } {
  const [base, ...rest] = ref.split('/').filter(Boolean);
  // A bare provider model id ("deepseek/deepseek-v4-flash") has no "=" parts: keep it whole.
  if (rest.length && !rest.every((r) => r.includes('='))) return { base: ref, roles: {} };
  const roles: Record<string, string> = {};
  for (const r of rest) {
    const [role, model] = r.split('=');
    if (role && model) roles[role] = model;
  }
  return { base: base!, roles };
}

/** Alias of a model reference for run keys: base alias plus "~role-model" per override. */
export function modelRefAlias(config: Config, ref: string): string {
  const { base, roles } = parseModelRef(ref);
  return [config.aliasOf(base), ...Object.entries(roles).map(([r, m]) => `${r}-${config.aliasOf(m)}`)].join('~');
}

/** Run config for an engine model reference. */
export function engineConfig(config: Config, ref: string): Config {
  const { base, roles } = parseModelRef(ref);
  const c = config.withEngineModel(base);
  return Object.keys(roles).length ? c.derive({ roles: Object.fromEntries(Object.entries(roles).map(([r, m]) => [r, { model: m }])) }) : c;
}

export function formatVariant(fmt: string, v: { tag: string; scenario: string; mode: string; model: string; run: number }): string {
  return fmt.replace(/\{(tag|scenario|mode|model|run)\}/g, (_m, k: keyof typeof v) => String(v[k]));
}

export async function pool<T, R>(items: T[], limit: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]!, i);
      }
    }),
  );
  return results;
}

export function keywordHits(text: string, keywords: string[] = []): string[] {
  const lower = text.toLowerCase();
  return keywords.filter((k) => lower.includes(k.toLowerCase()));
}

function gitCommit(): string | undefined {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

interface Job {
  scenario: Scenario;
  mode: string;
  modelRef: string;
  run: number;
}

/** Plays one scenario with one engine; never throws (errors are recorded), except replay misses. */
export async function playScenario(
  engine: Engine,
  scn: Scenario,
  base: Omit<RunRecord, 'steps' | 'probes' | 'pov' | 'transcript' | 'storyLog' | 'completed' | 'wallMs'>,
  tracer: Tracer | undefined,
  log: (line: string) => void,
  player?: SimulatedPlayer,
): Promise<RunRecord> {
  const started = Date.now();
  const rec: RunRecord = { ...base, steps: [], probes: [], pov: [], transcript: [], storyLog: '', completed: false, wallMs: 0 };
  const label = `${scn.id} ${base.mode} ${base.modelAlias} #${base.run}`;
  const inSpan = <T>(kind: 'step' | 'probe', name: string, attrs: Record<string, unknown>, fn: () => Promise<T>): Promise<T> =>
    tracer ? tracer.run(kind, name, attrs, fn) : fn();
  let current = 'start';
  try {
    rec.steps.push(await inSpan('step', 'start', { step: 'start' }, () => engine.start()));
    for (const [i, scripted] of scn.steps.entries()) {
      current = scripted.id;
      let step = scripted;
      if (step.free) {
        // Free session turn: the simulated player writes the input from what it has seen.
        if (!player) throw new Error(`${scn.id}: free turn ${step.id} without a simulated player`);
        const t = await inSpan('step', `${step.id}:player`, { step: step.id, player: true }, () => player.next(engine.transcript(), i + 1));
        rec.playerCalls = (rec.playerCalls ?? 0) + t.calls;
        rec.playerCostUsd = (rec.playerCostUsd ?? 0) + t.costUsd;
        step = { ...step, player: t.text };
      }
      const out = await inSpan('step', step.id, { step: step.id }, () => engine.step(step));
      rec.steps.push(out);
      for (const check of scn.pov) {
        if (check.after === step.id) rec.pov.push({ after: step.id, passage: out.visible, keywordHits: keywordHits(out.visible, check.keywords) });
      }
      for (const probe of step.probes ?? []) {
        const p = await inSpan('probe', probe.id, { probe: probe.id, step: step.id }, () => engine.probe(probe, step.id));
        rec.probes.push({ ...p, keywordHits: keywordHits(p.answer, probe.keywords) });
      }
      log(
        `  [${label}] ${step.id}: ${out.calls} call(s), ${out.usage.promptTokens}+${out.usage.completionTokens} tok, ${(out.latencyMs / 1000).toFixed(1)}s${out.notes.length ? ` notes=${out.notes.length}` : ''}`,
      );
    }
    rec.completed = true;
  } catch (e) {
    const err = e as Error;
    rec.error = { step: current, message: err.message, kind: e instanceof LLMError ? e.kind : undefined };
    log(`  [${label}] ERROR at ${current}: ${err.message.slice(0, 200)}`);
  }
  rec.transcript = engine.transcript();
  rec.storyLog = engine.storyLog();
  rec.wallMs = Date.now() - started;
  return rec;
}

export async function runBench(dir: RunDir, opts: RunOptions, deps: BenchDeps): Promise<RunRecord[]> {
  const log = opts.log ?? ((l: string) => process.stdout.write(l + '\n'));
  const variantFormat = opts.variantFormat ?? '{tag}-{mode}-{run}';
  dir.ensure();
  for (const m of opts.modes) engineFactory(m); // fail fast on unknown modes
  const models = opts.models.map((ref) => ({ ref, alias: modelRefAlias(deps.config, ref), spec: deps.config.model(parseModelRef(ref).base) }));
  const meta: RunMeta = {
    name: dir.dir.split('/').pop() ?? dir.dir,
    tag: opts.tag,
    createdAt: new Date().toISOString(),
    commit: gitCommit(),
    node: process.version,
    cacheMode: deps.llm.cache?.mode ?? 'off',
    variantFormat,
    modes: opts.modes,
    models: models.map((m) => ({ alias: m.alias, model: m.spec.model, provider: m.spec.provider })),
    runs: opts.runs,
    scenarios: Object.fromEntries(opts.scenarios.map((s) => [s.id, scenarioHash(s)])),
    prompts: deps.prompts.versions(),
    config: deps.config.snapshot(),
    argv: opts.argv,
  };
  if (opts.resume && dir.hasMeta()) {
    const prev = dir.readMeta();
    meta.createdAt = prev.createdAt;
    // A resumed directory may grow by new modes, models or scenarios: keep what was there.
    meta.modes = [...new Set([...prev.modes, ...meta.modes])];
    meta.models = [...prev.models, ...meta.models.filter((m) => !prev.models.some((p) => p.alias === m.alias))];
    meta.scenarios = { ...prev.scenarios, ...meta.scenarios };
    meta.runs = Math.max(prev.runs, meta.runs);
    for (const [id, h] of Object.entries(prev.scenarios)) {
      if (meta.scenarios[id] && meta.scenarios[id] !== h) log(`warning: scenario ${id} changed since the first part of this run (${h} → ${meta.scenarios[id]})`);
    }
  }
  dir.writeMeta(meta);

  const tracer = new Tracer(dir.tracePath);
  const jobs: Job[] = opts.scenarios.flatMap((scenario) =>
    opts.modes.flatMap((mode) => models.flatMap((m) => Array.from({ length: opts.runs }, (_, i) => ({ scenario, mode, modelRef: m.ref, run: i + 1 })))),
  );
  const configs = new Map(models.map((m) => [m.ref, engineConfig(deps.config, m.ref)]));
  const todo = jobs.filter((j) => {
    if (!opts.resume) return true;
    const key = recordKey({ scenario: j.scenario.id, mode: j.mode, modelAlias: modelRefAlias(deps.config, j.modelRef), run: j.run });
    const prev = dir.readRecord(key);
    return !(prev && prev.completed);
  });
  log(`Bench ${meta.name}: ${todo.length} of ${jobs.length} run(s) to play (${opts.scenarios.length} scenario(s) × ${opts.modes.length} mode(s) × ${models.length} model(s) × ${opts.runs})`);

  const records = await pool(todo, opts.parallel ?? 3, async (job) => {
    const alias = modelRefAlias(deps.config, job.modelRef);
    const spec = deps.config.model(parseModelRef(job.modelRef).base);
    const variant = formatVariant(variantFormat, { tag: opts.tag, scenario: job.scenario.id, mode: job.mode, model: alias, run: job.run });
    const config = configs.get(job.modelRef)!;
    const engine = engineFactory(job.mode)(job.scenario, { llm: deps.llm, config, prompts: deps.prompts, tracer, variant });
    const base = {
      key: recordKey({ scenario: job.scenario.id, mode: job.mode, modelAlias: alias, run: job.run }),
      scenario: job.scenario.id,
      scenarioHash: scenarioHash(job.scenario),
      mode: job.mode,
      model: spec.model,
      modelAlias: alias,
      run: job.run,
      variant,
      startedAt: new Date().toISOString(),
    };
    const player = job.scenario.session ? new SimulatedPlayer(job.scenario, { llm: deps.llm, config, prompts: deps.prompts, tracer, variant }) : undefined;
    const rec = await tracer.run('turn', `${job.scenario.id}/${job.mode}/${alias}#${job.run}`, { scenario: job.scenario.id, mode: job.mode, model: spec.model, run: job.run, variant }, () =>
      playScenario(engine, job.scenario, base, tracer, log, player),
    );
    dir.writeRecord(rec);
    return rec;
  });
  meta.finishedAt = new Date().toISOString();
  meta.llmStats = deps.llm.stats();
  dir.writeMeta(meta);
  return records;
}
