/**
 * Bench command line: `npm run bench -- <command> [options]`.
 *
 *   list                                   scenarios, engine modes, models
 *   validate [--dir scenarios]             loads and checks every scenario
 *   run --modes a,b --models x,y [--scenarios s1,@core] [--runs 2] [--tag t] [--out runs/bench/<name>]
 *       [--parallel 3] [--resume] [--cache auto|record|replay|off] [--cache-dir <out>/cache] [--judge] [--pairs modes]
 *       Recorded answers go to <out>/cache, so a run directory replays on its own.
 *   judge <dir> [--kinds leak,pov,facts,transfer,pairwise,quality] [--model m] [--pairs none|modes|models|all] [--force]
 *       [--scenarios s1,s2] [--store llm-<name>]   (a named store keeps an extra judge's verdicts apart)
 *   packets <dir> [--pairs …] [--kinds …] [--scenarios …] [--modes …]  blind packets for external (Claude) judges
 *   merge <dir>                            merges judge-packets/verdicts-*.json
 *   report <dir…> [--out prefix] [--title t] [--store llm-<name>]   (which LLM-judge store the report uses)
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Config } from '../config/config.ts';
import type { CacheMode } from '../llm/cache.ts';
import { defaultPrompts } from '../prompts/library.ts';
import { Tracer } from '../trace/trace.ts';
import { engineModes } from '../engine/types.ts';
import '../engine/baseline.ts';
import '../engine/ensemble.ts';
import '../../proto/register.ts';
import { judgeWithLLM, mergeExternal, writePackets, type PairMode } from './judges.ts';
import { RunDir, type ItemKind } from './records.ts';
import { writeReports } from './report.ts';
import { runBench } from './runner.ts';
import { checkScenario, loadScenarios, selectScenarios, type Scenario } from './scenario.ts';

export interface ParsedArgs {
  _: string[];
  opts: Record<string, string | true>;
}

/** `--key value`, `--key=value`, bare `--flag`; everything else is positional. */
export function parseArgs(argv: string[], flags: string[] = []): ParsedArgs {
  const out: ParsedArgs = { _: [], opts: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 0) {
      out.opts[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (flags.includes(key) || next === undefined || next.startsWith('--')) out.opts[key] = true;
    else {
      out.opts[key] = next;
      i++;
    }
  }
  return out;
}

const FLAGS = ['resume', 'force', 'judge', 'help'];
const list = (v: string | true | undefined): string[] | undefined => (typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : undefined);
const str = (v: string | true | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

function scenarioMap(dir: string): Map<string, Scenario> {
  return new Map(loadScenarios(dir).map((s) => [s.id, s]));
}

function stamp(): string {
  return new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
}

export async function main(argv: string[], log: (l: string) => void = (l) => process.stdout.write(l + '\n')): Promise<number> {
  const args = parseArgs(argv, FLAGS);
  const [cmd, ...rest] = args._;
  const o = args.opts;
  const scenarioDir = str(o.dir) ?? 'scenarios';
  if (!cmd || o.help) {
    log(USAGE);
    return cmd ? 0 : 1;
  }
  const config = Config.load({});
  if (config.missingEnv.length) log(`note: unset environment variables: ${config.missingEnv.join(', ')}`);

  switch (cmd) {
    case 'list': {
      log('Scenarios:');
      for (const s of loadScenarios(scenarioDir)) {
        const probes = s.steps.reduce((n, st) => n + (st.probes?.length ?? 0), 0);
        log(`  ${s.id.padEnd(22)} ${s.steps.length} steps, ${probes} probes, ${s.facts.length} facts  [${s.suites.join(', ')}]  ${s.title}`);
      }
      log('Engine modes:');
      for (const m of engineModes()) log(`  ${m.mode.padEnd(16)} ${m.description}`);
      log('Models:');
      for (const [alias, m] of Object.entries(config.data.models)) log(`  ${alias.padEnd(16)} ${m.provider}:${m.model}${m.note ? `  — ${m.note}` : ''}`);
      return 0;
    }
    case 'validate': {
      let bad = 0;
      const all = loadScenarios(scenarioDir);
      for (const s of all) {
        const issues = checkScenario(s);
        if (issues.length) {
          bad++;
          log(`${s.id}: ${issues.length} issue(s)`);
          for (const i of issues) log(`  - ${i}`);
        }
      }
      log(`${all.length - bad} of ${all.length} scenario(s) valid`);
      return bad ? 1 : 0;
    }
    case 'run': {
      const modes = list(o.modes) ?? ['baseline'];
      const models = list(o.models) ?? [config.aliasOf(config.data.roles.default?.model ?? 'ds-flash')];
      const scenarios = selectScenarios(loadScenarios(scenarioDir), str(o.scenarios));
      const tag = str(o.tag) ?? 'bench';
      const out = str(o.out) ?? join('runs', 'bench', `${stamp()}-${tag}`);
      const cacheMode = (str(o.cache) as CacheMode | undefined) ?? config.data.cache.mode;
      // Each run directory keeps its own recorded answers, so it replays on its own (NFR-5).
      const llm = config.createClient({ cacheMode, cacheDir: str(o['cache-dir']) ?? join(out, 'cache') });
      const prompts = defaultPrompts();
      const dir = new RunDir(out);
      const records = await runBench(
        dir,
        {
          scenarios,
          modes,
          models,
          runs: Number(str(o.runs) ?? 1),
          tag,
          variantFormat: str(o.variant),
          parallel: Number(str(o.parallel) ?? 3),
          resume: !!o.resume,
          log,
          argv,
        },
        { config, llm, prompts },
      );
      const failed = records.filter((r) => !r.completed).length;
      const t = llm.totals;
      log(`Done: ${records.length} run(s), ${failed} failed · calls ${t.calls} · tokens ${t.promptTokens}+${t.completionTokens} · $${t.costUsd.toFixed(4)} · ${out}`);
      if (o.judge) {
        const s = await judgeWithLLM(dir, scenarioMap(scenarioDir), { config, llm, prompts, tracer: new Tracer(join(out, 'judge-trace.jsonl')) }, { pairs: (str(o.pairs) as PairMode) ?? 'none', log });
        log(`Judged ${s.judged}, failed ${s.failed}`);
      }
      writeReports([out], scenarioMap(scenarioDir), config.prices(), join(out, 'report'));
      log(`Report: ${join(out, 'report.md')}`);
      return failed ? 2 : 0;
    }
    case 'judge': {
      const dirPath = need(rest[0], 'judge <dir>');
      const llm = config.createClient({ cacheMode: (str(o.cache) as CacheMode | undefined) ?? 'auto', cacheDir: str(o['cache-dir']) ?? join(dirPath, 'cache') });
      const prompts = defaultPrompts();
      const r = await judgeWithLLM(
        new RunDir(dirPath),
        scenarioMap(scenarioDir),
        { config, llm, prompts, tracer: new Tracer(join(dirPath, 'judge-trace.jsonl')) },
        {
          kinds: list(o.kinds) as ItemKind[] | undefined,
          model: str(o.model),
          pairs: (str(o.pairs) as PairMode) ?? 'none',
          force: !!o.force,
          parallel: Number(str(o.parallel) ?? 4),
          scenarios: list(o.scenarios),
          against: str(o.against),
          store: str(o.store),
          log,
        },
      );
      log(`Judged ${r.judged}, failed ${r.failed} · $${llm.totals.costUsd.toFixed(4)}`);
      return r.failed ? 2 : 0;
    }
    case 'packets': {
      const dirPath = need(rest[0], 'packets <dir>');
      const n = writePackets(new RunDir(dirPath), scenarioMap(scenarioDir), defaultPrompts(), {
        pairs: (str(o.pairs) as PairMode) ?? 'modes',
        kinds: list(o.kinds) as ItemKind[] | undefined,
        scenarios: list(o.scenarios),
        modes: list(o.modes),
      });
      log(`${n} item(s) written to ${join(dirPath, 'judge-packets')}`);
      return 0;
    }
    case 'merge': {
      const dirPath = need(rest[0], 'merge <dir>');
      const r = mergeExternal(new RunDir(dirPath));
      log(`Merged ${r.merged}, invalid ${r.invalid.length}, unknown ids ${r.unknown}`);
      for (const i of r.invalid) log(`  - ${i}`);
      return r.invalid.length ? 2 : 0;
    }
    case 'report': {
      if (!rest.length) throw new Error('report <dir…>');
      const outPrefix = str(o.out) ?? join(rest[0]!, 'report');
      const parent = outPrefix.split('/').slice(0, -1).join('/');
      if (parent && !existsSync(parent)) mkdirSync(parent, { recursive: true });
      writeReports(rest, scenarioMap(scenarioDir), config.prices(), outPrefix, str(o.title), str(o.store) ?? 'llm');
      log(`Report: ${outPrefix}.md, ${outPrefix}.html`);
      return 0;
    }
    default:
      log(`Unknown command "${cmd}".\n${USAGE}`);
      return 1;
  }
}

function need(v: string | undefined, usage: string): string {
  if (!v) throw new Error(`usage: ${usage}`);
  return v;
}

const USAGE = `usage: npm run bench -- <command> [options]
  list | validate | run | judge <dir> | packets <dir> | merge <dir> | report <dir…>
  run: --modes baseline,proto-isolated --models ds-flash,haiku55 --scenarios s1,@core --runs 2 --tag t
       [--out dir] [--parallel 3] [--resume] [--cache auto|record|replay|off] [--cache-dir <out>/cache] [--judge] [--pairs modes]`;

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`error: ${(e as Error).message}\n`);
      process.exit(1);
    },
  );
}
