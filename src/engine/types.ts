/**
 * Engine interface shared by the bench, the dev UI and (later) the server.
 * An engine plays a scenario world: scripted director events and player input in, visible text out.
 */
import type { Config } from '../config/config.ts';
import type { LLMClient, StreamDelta } from '../llm/client.ts';
import { emptyUsage, addUsage } from '../llm/cost.ts';
import type { ChatMessage, ChatResult, Usage } from '../llm/types.ts';
import type { PromptLibrary } from '../prompts/library.ts';
import type { Tracer } from '../trace/trace.ts';
import type { Probe, Scenario, ScriptedEvent } from '../bench/scenario.ts';

export interface StepInput {
  id: string;
  /** Player input with markup: "speech", *action*, (thought). */
  player?: string;
  /** Forced director events that happen before the player input. */
  script?: ScriptedEvent[];
}

export interface StepOutput {
  stepId: string;
  /** Player-visible text produced in this step. */
  visible: string;
  calls: number;
  usage: Usage;
  costUsd: number;
  /** Wall-clock time of the step. */
  latencyMs: number;
  /** Time until the first visible text of the step (streaming), if any call produced visible text. */
  ttftMs?: number;
  notes: string[];
  /** Calls avoided by programmatic shortcuts. */
  skippedCalls: number;
  /** Set when the step failed after retries and fallbacks; `visible` is then empty. */
  error?: string;
}

export interface ProbeOutput {
  probeId: string;
  stepId: string;
  char: string;
  question: string;
  /** Everything the character produced (speech, thought, action) — what the judge reads. */
  answer: string;
  calls: number;
  usage: Usage;
  costUsd: number;
  latencyMs: number;
  error?: string;
}

export interface TranscriptEntry {
  stepId: string;
  kind: 'player' | 'narration';
  text: string;
}

export interface Engine {
  readonly mode: string;
  /** Opening (first message). */
  start(): Promise<StepOutput>;
  step(step: StepInput): Promise<StepOutput>;
  /** Asks a character a question on a fork; the main line is not changed. */
  probe(probe: Probe, stepId: string): Promise<ProbeOutput>;
  /** Player-visible transcript so far. */
  transcript(): TranscriptEntry[];
  /** Ground truth for judges: what really happened, who said what to whom (director view). */
  storyLog(): string;
  /** Messages of the last model call (context inspector preview, FR-O2). */
  lastPrompt?(): ChatMessage[] | undefined;
}

export interface EngineContext {
  llm: LLMClient;
  config: Config;
  prompts: PromptLibrary;
  tracer?: Tracer;
  /** Run discriminator: replay-cache variant and sampling seed. */
  variant: string;
  /** Receives streamed visible text (dev UI). */
  onDelta?: (d: StreamDelta) => void;
  /** A human is playing (terminal, compat): OOC footnotes such as unsure canon decisions are shown with the reply. */
  live?: boolean;
}

export type EngineFactory = (scenario: Scenario, ctx: EngineContext) => Engine;

const registry = new Map<string, { factory: EngineFactory; description: string }>();

export function registerEngine(mode: string, description: string, factory: EngineFactory): void {
  registry.set(mode, { factory, description });
}

export function engineFactory(mode: string): EngineFactory {
  const e = registry.get(mode);
  if (!e) throw new Error(`Unknown engine mode "${mode}" (known: ${[...registry.keys()].join(', ')})`);
  return e.factory;
}

export function engineModes(): { mode: string; description: string }[] {
  return [...registry.entries()].map(([mode, e]) => ({ mode, description: e.description }));
}

/** Renders the transcript the way judges read it: player lines start with "> ", entries separated by ---. */
export function renderTranscript(entries: TranscriptEntry[]): string {
  return entries.map((e) => (e.kind === 'player' ? `> ${e.text}` : e.text)).join('\n\n---\n\n');
}

/** Accumulates calls, usage, cost and first-token time for a step. */
export class Meter {
  calls = 0;
  skipped = 0;
  usage: Usage = emptyUsage();
  costUsd = 0;
  notes: string[] = [];
  ttftMs?: number;
  readonly started = Date.now();

  add(r: Pick<ChatResult, 'usage' | 'costUsd'>, calls = 1): void {
    this.calls += calls;
    this.usage = addUsage(this.usage, r.usage);
    this.costUsd += r.costUsd;
  }

  /** Marks the first visible token of the step (relative to the step start). */
  firstVisible(callStartedAt: number, ttftOfCall: number | undefined): void {
    if (this.ttftMs !== undefined) return;
    this.ttftMs = callStartedAt - this.started + (ttftOfCall ?? 0);
  }

  out(stepId: string, visible: string, error?: string): StepOutput {
    return {
      stepId,
      visible,
      calls: this.calls,
      usage: this.usage,
      costUsd: this.costUsd,
      latencyMs: Date.now() - this.started,
      ttftMs: this.ttftMs,
      notes: this.notes,
      skippedCalls: this.skipped,
      error,
    };
  }
}
