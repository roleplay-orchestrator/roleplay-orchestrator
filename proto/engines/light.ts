/**
 * Light mode (plan §6.1): one call writes the whole scene from a state slice and proposes
 * state changes in the same JSON; the program validates and applies them. No knowledge isolation.
 * Context is bounded: state + last passages instead of the full history.
 */
import { z } from 'zod';
import type { ChatMessage } from '../../src/llm/types.ts';
import { Meter, type Engine, type EngineOptions, type ProbeOutput, type StepOutput } from '../engine.ts';
import type { Probe, Scenario, ScriptedEvent, Step } from '../scenario.ts';
import { WorldView, applyPatch, cloneState, describeObjective, initialState, type Patch } from '../world.ts';
import { baselineSystemPrompt } from './baseline.ts';

const EffectZ = z
  .object({
    op: z.enum(['move', 'take', 'give', 'put', 'open', 'close', 'lock', 'unlock']),
    who: z.string(),
    to: z.string().nullish(),
    item: z.string().nullish(),
    into: z.string().nullish(),
    target: z.string().nullish(),
  })
  .passthrough();

const LightZ = z.object({
  narration: z.string(),
  effects: z.array(EffectZ).nullish(),
});

function toPatch(e: z.infer<typeof EffectZ>): Patch | undefined {
  switch (e.op) {
    case 'move':
      return e.to ? { op: 'move', who: e.who, to: e.to } : undefined;
    case 'take':
      return e.item ? { op: 'take', who: e.who, item: e.item } : undefined;
    case 'give':
      return e.item && e.to ? { op: 'give', who: e.who, item: e.item, to: e.to } : undefined;
    case 'put':
      return e.item ? { op: 'put', who: e.who, item: e.item, into: e.into ?? undefined } : undefined;
    default:
      return e.target ? { op: e.op, who: e.who, target: e.target } : undefined;
  }
}

export class LightEngine implements Engine {
  readonly mode = 'light';
  private view: WorldView;
  private visible: string[] = [];
  private passages: string[] = [];
  private log: string[] = [];
  private readonly system: string;

  constructor(
    private readonly scn: Scenario,
    private readonly opts: EngineOptions,
  ) {
    this.view = new WorldView(scn.world, initialState(scn.world));
    const ids = [
      `Character ids: ${scn.world.characters.map((c) => `${c.id} = ${c.name}`).join('; ')}`,
      `Location ids: ${scn.world.locations.map((l) => `${l.id} = ${l.name}`).join('; ')}`,
      `Item ids: ${scn.world.items.map((i) => `${i.id} = ${i.name}`).join('; ')}`,
    ].join('\n');
    this.system = `${baselineSystemPrompt(scn)}

# World state tracking
Each turn you receive the CURRENT WORLD STATE, which is authoritative: it is kept by a rules engine. Your narration must agree with it.
Reply with JSON only: {"narration":"<the passage shown to the player>","effects":[...]}
"effects" lists every change of position or possession that happens in your passage (for any character, including the player's stated actions):
  {"op":"move","who":"<char id>","to":"<adjacent location id>"}
  {"op":"take","who":"<char id>","item":"<item id>"}
  {"op":"give","who":"<char id>","item":"<item id>","to":"<char id>"}
  {"op":"put","who":"<char id>","item":"<item id>","into":"<container item id>"}
  {"op":"open"|"close"|"lock"|"unlock","who":"<char id>","target":"<container item id or the location id a door leads to>"}
${ids}`;
  }

  async start(): Promise<StepOutput> {
    const m = new Meter();
    const intro = this.scn.world.start.intro;
    this.visible.push(intro);
    this.passages.push(intro);
    return m.out('start', intro);
  }

  private userMessage(input: string): string {
    return `CURRENT WORLD STATE:
${describeObjective(this.view)}

RECENT PASSAGES:
${this.passages.slice(-3).join('\n\n')}

NOW:
${input}`;
  }

  private applyScript(events: ScriptedEvent[], m: Meter): string {
    const lines: string[] = [];
    for (const e of events) {
      for (const p of e.patches ?? []) {
        if (p.op === 'place') this.view.state.charLoc[p.who] = p.at;
        else if (p.op === 'time') this.view.state.time = p.value;
        else {
          const r = applyPatch(this.view, p as Patch);
          if (!r.ok) m.notes.push(`script patch rejected: ${r.reason}`);
        }
      }
      const who = this.view.charById.get(e.actor)?.name ?? e.actor;
      if (e.kind === 'speech') lines.push(`${who} says${e.target ? ` to ${this.view.char(e.target).name}` : ''}: "${e.text}"`);
      else if (e.kind === 'hidden') lines.push(`(secretly, unnoticed by anyone) ${e.text}${e.sound ? ` This makes a sound: ${e.sound}.` : ''}`);
      else lines.push(e.text + (e.sound ? ` (sound: ${e.sound})` : ''));
    }
    return `[Director note — these events happen now (already applied to the world state); the player does not see this note] ${lines.join(' ')}\nContinue the story, narrating only what ${this.view.player.name} perceives.`;
  }

  private async generate(input: string, m: Meter, role: string): Promise<{ narration: string; patches: Patch[] }> {
    const messages: ChatMessage[] = [
      { role: 'system', content: this.system },
      { role: 'user', content: this.userMessage(input) },
    ];
    const r = await this.opts.client.chatJSON(
      this.opts.model,
      { noCache: true, sampleKey: this.opts.variant, messages, params: { temperature: this.opts.temperature ?? 0.8, max_tokens: 4000 } },
      LightZ,
      { role, tracer: this.opts.tracer, variant: this.opts.variant, schemaName: 'light' },
    );
    m.add(r.usage, r.calls);
    return { narration: r.data.narration, patches: (r.data.effects ?? []).map(toPatch).filter((p): p is Patch => !!p) };
  }

  async step(step: Step): Promise<StepOutput> {
    const m = new Meter();
    const parts: string[] = [];
    if (step.script?.length) {
      const note = this.applyScript(step.script, m);
      parts.push(note);
      this.log.push(`[${step.id}] ${note}`);
    }
    if (step.player) {
      parts.push(`${this.view.player.name} (player input): ${step.player}`);
      this.visible.push(`> ${step.player}`);
      this.log.push(`[${step.id}] ${this.view.player.name}: ${step.player}`);
    }
    const input = parts.join('\n\n');
    // Conflict policy: try to apply; if the rules reject a change, regenerate once with feedback.
    let { narration, patches } = await this.generate(input, m, 'light');
    const snapshot = cloneState(this.view.state);
    let rejected = this.applyAll(patches, m);
    if (rejected.length) {
      this.view.state = snapshot;
      const retry = await this.generate(
        `${input}\n\n[Rules engine: your previous attempt proposed impossible changes: ${rejected.join('; ')}. Rewrite the passage so it agrees with the world state.]`,
        m,
        'light:retry',
      );
      narration = retry.narration;
      rejected = this.applyAll(retry.patches, m);
    }
    this.passages.push(narration);
    this.visible.push(narration);
    this.log.push(`[${step.id}] narration: ${narration}`);
    return m.out(step.id, narration);
  }

  private applyAll(patches: Patch[], m: Meter): string[] {
    const rejected: string[] = [];
    for (const p of patches) {
      const r = applyPatch(this.view, p);
      if (!r.ok) {
        m.notes.push(`rejected(${r.failure}) ${JSON.stringify(p)}: ${r.reason}`);
        if (r.failure === 'rule') rejected.push(`${JSON.stringify(p)} (${r.reason})`);
      }
    }
    return rejected;
  }

  async probe(probe: Probe, stepId: string): Promise<ProbeOutput> {
    const started = Date.now();
    const m = new Meter();
    const player = this.view.player.name;
    const charName = this.view.char(probe.char).name;
    const saved = cloneState(this.view.state);
    try {
      const out = await this.generate(`${player} (player input): *${player} takes ${charName} aside for a private word.* "${probe.question}"`, m, 'probe');
      return { probeId: probe.id, stepId, char: probe.char, question: probe.question, answer: out.narration, calls: m.calls, usage: m.usage, latencyMs: Date.now() - started };
    } finally {
      this.view.state = saved;
    }
  }

  transcript(): string {
    return this.visible.join('\n\n---\n\n');
  }

  directorLog(): string {
    return this.log.join('\n');
  }
}
