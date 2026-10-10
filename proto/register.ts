/**
 * Registers the prototype engines (proto/) in the bench engine registry, so the bench can run them
 * on YAML scenarios next to the new engines until stages 2–3 replace them:
 *   proto-isolated — parse → arbiter → rules → perception → NPCs in own contexts → narrator;
 *   proto-light    — one call writes the scene and proposes state patches.
 * Every role of a prototype engine uses the engine model (roles.default of the run config).
 */
import { LLMError } from '../src/llm/types.ts';
import { registerEngine, type Engine, type EngineContext, type ProbeOutput, type StepInput, type StepOutput, type TranscriptEntry } from '../src/engine/types.ts';
import type { Probe, Scenario } from '../src/bench/scenario.ts';
import { toProtoScenario } from './adapter.ts';
import type { Engine as ProtoEngine, StepOutput as ProtoStep } from './engine.ts';
import { IsolatedEngine } from './engines/isolated.ts';
import { LightEngine } from './engines/light.ts';
import type { Probe as ProtoProbe } from './scenario.ts';

class ProtoAdapter implements Engine {
  private readonly entries: TranscriptEntry[] = [];

  constructor(
    readonly mode: string,
    private readonly inner: ProtoEngine,
    private readonly ctx: EngineContext,
    private readonly model: string,
  ) {}

  private wrap(o: ProtoStep, error?: string): StepOutput {
    return {
      stepId: o.stepId,
      visible: o.visible,
      calls: o.calls,
      usage: o.usage,
      costUsd: this.ctx.config.prices().cost(this.model, o.usage),
      latencyMs: o.latencyMs,
      notes: o.notes,
      skippedCalls: o.skippedCalls,
      error,
    };
  }

  async start(): Promise<StepOutput> {
    const o = await this.inner.start();
    this.entries.push({ stepId: 'start', kind: 'narration', text: o.visible });
    return this.wrap(o);
  }

  async step(step: StepInput): Promise<StepOutput> {
    const o = await this.inner.step({ id: step.id, player: step.player, script: step.script as never });
    if (step.player) this.entries.push({ stepId: step.id, kind: 'player', text: step.player });
    if (o.visible) this.entries.push({ stepId: step.id, kind: 'narration', text: o.visible });
    return this.wrap(o);
  }

  async probe(probe: Probe, stepId: string): Promise<ProbeOutput> {
    try {
      const o = await this.inner.probe(probe as ProtoProbe, stepId);
      return { ...o, costUsd: this.ctx.config.prices().cost(this.model, o.usage) };
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      return {
        probeId: probe.id,
        stepId,
        char: probe.char,
        question: probe.question,
        answer: '',
        calls: 0,
        usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, reasoningTokens: 0, estimated: true },
        costUsd: 0,
        latencyMs: 0,
        error: (e as Error).message,
      };
    }
  }

  transcript(): TranscriptEntry[] {
    return [...this.entries];
  }

  storyLog(): string {
    return this.inner.directorLog();
  }
}

function protoFactory(mode: string, make: typeof IsolatedEngine | typeof LightEngine) {
  return (s: Scenario, ctx: EngineContext): Engine => {
    const role = ctx.config.role('default');
    const inner = new make(toProtoScenario(s), {
      client: ctx.llm,
      model: role.spec,
      tracer: ctx.tracer,
      variant: ctx.variant,
      temperature: role.params.temperature,
    });
    return new ProtoAdapter(mode, inner, ctx, role.spec.model);
  };
}

registerEngine('proto-isolated', 'Prototype: knowledge isolation (arbiter → rules → perception → NPCs → narrator)', protoFactory('proto-isolated', IsolatedEngine));
registerEngine('proto-light', 'Prototype: light mode (one call writes the scene and proposes state patches)', protoFactory('proto-light', LightEngine));
