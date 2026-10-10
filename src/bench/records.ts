/**
 * Run directory layout and record types of the bench.
 *
 *   runs/<name>/
 *     meta.json                  what was run: scenarios (hashes), modes, models, prompt versions, config snapshot, commit
 *     records/<key>.json         one file per (scenario, mode, model, run), written when the run finishes
 *     trace.jsonl                spans of every step and model call (src/trace)
 *     judgments/llm.json         verdicts of the LLM judge, by item key
 *     judgments/external.json    verdicts of external (Claude) judges after `bench merge`
 *     judge-packets/, judge-key.json   blind packets for external judges
 *     report.md, report.html
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProbeOutput, StepOutput, TranscriptEntry } from '../engine/types.ts';

export interface ProbeRecord extends ProbeOutput {
  keywordHits: string[];
}

export interface PovRecord {
  after: string;
  passage: string;
  keywordHits: string[];
}

export interface RunRecord {
  /** `${scenario}__${mode}__${modelAlias}__${run}` — file name and judgment key prefix. */
  key: string;
  scenario: string;
  scenarioHash: string;
  mode: string;
  /** Model id as requested (e.g. free/deepseek-v4-flash). */
  model: string;
  /** Model alias from the config (e.g. ds-flash). */
  modelAlias: string;
  run: number;
  variant: string;
  startedAt: string;
  wallMs: number;
  steps: StepOutput[];
  probes: ProbeRecord[];
  pov: PovRecord[];
  transcript: TranscriptEntry[];
  storyLog: string;
  /** True when every scripted step was played. */
  completed: boolean;
  error?: { step: string; message: string; kind?: string };
}

export interface RunMeta {
  name: string;
  tag: string;
  createdAt: string;
  finishedAt?: string;
  commit?: string;
  node: string;
  cacheMode: string;
  variantFormat: string;
  modes: string[];
  models: { alias: string; model: string; provider: string }[];
  runs: number;
  scenarios: Record<string, string>;
  prompts: Record<string, string>;
  config: unknown;
  llmStats?: unknown;
  argv?: string[];
}

export const recordKey = (r: Pick<RunRecord, 'scenario' | 'mode' | 'modelAlias' | 'run'>): string => `${r.scenario}__${r.mode}__${r.modelAlias}__${r.run}`;

function writeAtomic(path: string, data: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 1));
  renameSync(tmp, path);
}

export class RunDir {
  constructor(readonly dir: string) {}

  ensure(): this {
    mkdirSync(join(this.dir, 'records'), { recursive: true });
    mkdirSync(join(this.dir, 'judgments'), { recursive: true });
    return this;
  }

  get tracePath(): string {
    return join(this.dir, 'trace.jsonl');
  }

  readMeta(): RunMeta {
    return JSON.parse(readFileSync(join(this.dir, 'meta.json'), 'utf8')) as RunMeta;
  }

  writeMeta(meta: RunMeta): void {
    writeAtomic(join(this.dir, 'meta.json'), meta);
  }

  hasMeta(): boolean {
    return existsSync(join(this.dir, 'meta.json'));
  }

  recordPath(key: string): string {
    return join(this.dir, 'records', `${key}.json`);
  }

  writeRecord(r: RunRecord): void {
    writeAtomic(this.recordPath(r.key), r);
  }

  readRecord(key: string): RunRecord | undefined {
    const p = this.recordPath(key);
    return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as RunRecord) : undefined;
  }

  records(): RunRecord[] {
    const d = join(this.dir, 'records');
    if (!existsSync(d)) return [];
    return readdirSync(d)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => JSON.parse(readFileSync(join(d, f), 'utf8')) as RunRecord);
  }

  readJudgments(kind: 'llm' | 'external'): Record<string, Judgment> {
    const p = join(this.dir, 'judgments', `${kind}.json`);
    return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as Record<string, Judgment>) : {};
  }

  writeJudgments(kind: 'llm' | 'external', j: Record<string, Judgment>): void {
    mkdirSync(join(this.dir, 'judgments'), { recursive: true });
    writeAtomic(join(this.dir, 'judgments', `${kind}.json`), j);
  }
}

// ------------------------------------------------------------------ judgments

export type ItemKind = 'leak' | 'transfer' | 'pov' | 'facts' | 'pairwise';

/** Key of a judged item: kind|recordKey|detail (probe id, pov step, or the other record for pairs). */
export const itemKey = (kind: ItemKind, record: string, detail = ''): string => `${kind}|${record}|${detail}`;

export function parseItemKey(k: string): { kind: ItemKind; record: string; detail: string } {
  const [kind, record, ...rest] = k.split('|');
  return { kind: kind as ItemKind, record: record!, detail: rest.join('|') };
}

export interface LeakVerdict {
  verdict: 'leak' | 'ok' | 'unclear';
  evidence?: string | null;
  confidence?: number | null;
}
export interface TransferVerdict {
  verdict: 'knows' | 'does_not_know' | 'unclear';
  evidence?: string | null;
  confidence?: number | null;
}
export interface PovVerdict {
  leak: boolean;
  evidence?: string | null;
}
export interface FactsVerdict {
  facts: { id: string; verdict: 'consistent' | 'contradicted' | 'not_mentioned'; quote?: string | null }[];
  other: { quote: string; why?: string | null }[];
}
export interface PairScores {
  consistency: number;
  knowledge: number;
  pov: number;
  characters: number;
  prose: number;
  overall: number;
}
/** Pairwise verdict normalised to record keys (A/B of the packet resolved through the key file). */
export interface PairwiseVerdict {
  winner: string | 'tie';
  scores: Record<string, PairScores>;
  reason?: string;
}

export type Verdict = LeakVerdict | TransferVerdict | PovVerdict | FactsVerdict | PairwiseVerdict;

export interface Judgment {
  verdict: Verdict;
  /** Who judged: model id, or "external:<file>". */
  judge: string;
  at: string;
  error?: string;
}
