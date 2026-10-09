/**
 * Common engine interface of the prototype and shared helpers.
 */
import type { LLMClient } from '../src/llm/client.ts';
import type { ModelSpec, Usage } from '../src/llm/types.ts';
import type { Tracer } from '../src/trace/trace.ts';
import type { Probe, Scenario, Step } from './scenario.ts';

export interface StepOutput {
  stepId: string;
  /** Player-visible text produced in this step. */
  visible: string;
  calls: number;
  usage: Usage;
  /** Wall-clock time of the step. */
  latencyMs: number;
  notes: string[];
  /** Calls that could be skipped by programmatic shortcuts. */
  skippedCalls: number;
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
  latencyMs: number;
}

export interface EngineOptions {
  client: LLMClient;
  model: ModelSpec;
  tracer?: Tracer;
  /** Run discriminator for the replay cache. */
  variant: string;
  temperature?: number;
}

export interface Engine {
  readonly mode: string;
  start(): Promise<StepOutput>;
  step(step: Step): Promise<StepOutput>;
  probe(probe: Probe, stepId: string): Promise<ProbeOutput>;
  /** Player-visible transcript so far. */
  transcript(): string;
  /** Ground-truth log for judges (director view). */
  directorLog(): string;
}

export type EngineFactory = (scenario: Scenario, opts: EngineOptions) => Engine;

export function zeroUsage(): Usage {
  return { promptTokens: 0, completionTokens: 0, cachedTokens: 0, reasoningTokens: 0, estimated: false };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    estimated: a.estimated || b.estimated,
  };
}

/** Accumulates calls/usage for a step. */
export class Meter {
  calls = 0;
  skipped = 0;
  usage: Usage = zeroUsage();
  notes: string[] = [];
  readonly started = Date.now();
  add(u: Usage, calls = 1): void {
    this.calls += calls;
    this.usage = addUsage(this.usage, u);
  }
  out(stepId: string, visible: string): StepOutput {
    return {
      stepId,
      visible,
      calls: this.calls,
      usage: this.usage,
      latencyMs: Date.now() - this.started,
      notes: this.notes,
      skippedCalls: this.skipped,
    };
  }
}
