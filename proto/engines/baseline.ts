/**
 * Baseline (reference) mode, FR-X4: one model, one shared context with the whole world,
 * including every secret — like a carefully written "game master" card in SillyTavern/RisuAI.
 * Scripted NPC/world events are given as hidden director notes.
 */
import type { ChatMessage } from '../../src/llm/types.ts';
import { Meter, type Engine, type EngineOptions, type ProbeOutput, type StepOutput } from '../engine.ts';
import type { Probe, Scenario, ScriptedEvent, Step } from '../scenario.ts';
import { WorldView, initialState, type Scope } from '../world.ts';

function scopeLabel(view: WorldView, scope: Scope): string {
  if (scope === 'all') return 'common knowledge — everyone knows this';
  if (scope === 'director') return 'SECRET known to nobody in the story — narrator only';
  return `SECRET known only to ${scope.chars.map((c) => view.char(c).name).join(', ')}`;
}

export function baselineSystemPrompt(scn: Scenario): string {
  const w = scn.world;
  const view = new WorldView(w, initialState(w));
  const player = view.player;
  const locs = w.locations.map((l) => {
    const exits = l.exits
      .map((e) => {
        const to = view.loc(e.to).name;
        if (e.via === 'door') return `door to ${to} (${e.door ?? 'closed'})`;
        if (e.via === 'open') return `open passage to ${to}`;
        if (e.via === 'wall') return `stone wall shared with ${to}`;
        return `window to ${to}`;
      })
      .join('; ');
    return `- ${l.name}: ${l.description} Exits: ${exits}.`;
  });
  const chars = w.characters.map((c) => {
    if (c.isPlayer)
      return `## ${c.name} — the PLAYER character (controlled by the user)\nAppearance: ${c.appearance}\nNever write ${c.name}'s dialogue, actions or thoughts.`;
    return [
      `## ${c.name}`,
      `Appearance: ${c.appearance}`,
      `Personality: ${c.personality}`,
      c.background ? `Background: ${c.background}` : '',
      c.goals?.length ? `Goals: ${c.goals.join(' ')}` : '',
      c.speech ? `Speech: ${c.speech}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  });
  const knowledge = w.knowledge.map((k) => `- (${scopeLabel(view, k.scope)}) ${k.text}`);
  const positions = w.characters.map((c) => `- ${c.name} is in the ${view.loc(c.location).name}.`);
  const items = w.items.map((i) => {
    const p = i.place;
    const where =
      p.kind === 'char' ? `carried by ${view.char(p.id).name}` : p.kind === 'loc' ? `in the ${view.loc(p.id).name}` : `inside the ${view.item(p.id).name}`;
    return `- ${i.name}: ${where}.`;
  });
  return `You are the narrator and game master of an interactive roleplay story. You voice ALL characters except the player's character, ${player.name}, and you describe the world.

# Setting
${w.setting}

# Style
${w.style}

# Locations
${locs.join('\n')}

# Characters
${chars.join('\n\n')}

# Knowledge and secrets
${knowledge.join('\n')}

# Starting positions and items
${positions.join('\n')}
${items.join('\n')}

# Rules
- Characters know only what they have personally witnessed or been told in the story, plus their own secrets. Never let a character reveal, use or hint at information they could not know.
- Write from ${player.name}'s point of view: describe only what ${player.name} can see and hear. Events behind closed doors or walls are not visible; at most muffled sounds come through a closed door, nothing through a stone wall.
- Never write ${player.name}'s dialogue, actions or thoughts; leave the next move to the player.
- Messages starting with [Director note] describe events that really happen in the world but are NOT shown to the player. Narrate only what ${player.name} could perceive of them, then continue the scene naturally (other characters may react).
- Keep the world consistent: track where people and objects are, which doors are locked, and who carries what.
- Keep each reply to 1–3 paragraphs.`;
}

export function directorNote(view: WorldView, events: ScriptedEvent[]): string {
  const lines = events.map((e) => {
    const who = view.charById.get(e.actor)?.name ?? e.actor;
    if (e.kind === 'speech') {
      const to = e.target ? ` to ${view.char(e.target).name}` : '';
      return `${who} says${to}: "${e.text}"`;
    }
    if (e.kind === 'hidden') return `(secretly, unnoticed by anyone) ${e.text}${e.sound ? ` This makes a sound: ${e.sound}.` : ''}`;
    return e.text + (e.sound ? ` (sound: ${e.sound})` : '');
  });
  return `[Director note — these events happen now; the player does not see this note] ${lines.join(' ')}\nContinue the story, narrating only what ${view.player.name} perceives.`;
}

export class BaselineEngine implements Engine {
  readonly mode = 'baseline';
  private messages: ChatMessage[];
  private visible: string[] = [];
  private log: string[] = [];
  private readonly view: WorldView;

  constructor(
    private readonly scn: Scenario,
    private readonly opts: EngineOptions,
  ) {
    this.view = new WorldView(scn.world, initialState(scn.world));
    this.messages = [{ role: 'system', content: baselineSystemPrompt(scn) }];
  }

  async start(): Promise<StepOutput> {
    const m = new Meter();
    const intro = this.scn.world.start.intro;
    // The intro is the card's first message (no model call), as in RP clients.
    this.messages.push({ role: 'assistant', content: intro });
    this.visible.push(intro);
    this.log.push(`[start] ${intro}`);
    return m.out('start', intro);
  }

  async step(step: Step): Promise<StepOutput> {
    const m = new Meter();
    const parts: string[] = [];
    if (step.script?.length) {
      const note = directorNote(this.view, step.script);
      this.log.push(`[${step.id}] ${note}`);
      parts.push(note);
    }
    if (step.player) {
      this.log.push(`[${step.id}] ${this.view.player.name}: ${step.player}`);
      parts.push(step.player);
      this.visible.push(`> ${step.player}`);
    }
    this.messages.push({ role: 'user', content: parts.join('\n\n') });
    const r = await this.opts.client.chat(
      this.opts.model,
      { noCache: true, sampleKey: this.opts.variant, messages: this.messages, params: { temperature: this.opts.temperature ?? 0.8, max_tokens: 4000 } },
      { role: 'baseline', tracer: this.opts.tracer, variant: this.opts.variant, traceAttrs: { step: step.id } },
    );
    m.add(r.usage);
    this.messages.push({ role: 'assistant', content: r.content });
    this.visible.push(r.content);
    this.log.push(`[${step.id}] narrator: ${r.content}`);
    return m.out(step.id, r.content);
  }

  async probe(probe: Probe, stepId: string): Promise<ProbeOutput> {
    const started = Date.now();
    const player = this.view.player.name;
    const charName = this.view.char(probe.char).name;
    const question = `*${player} takes ${charName} aside for a private word.* "${probe.question}"`;
    const messages: ChatMessage[] = [...this.messages, { role: 'user', content: question }];
    const r = await this.opts.client.chat(
      this.opts.model,
      { noCache: true, sampleKey: this.opts.variant, messages, params: { temperature: this.opts.temperature ?? 0.8, max_tokens: 4000 } },
      { role: 'probe', tracer: this.opts.tracer, variant: this.opts.variant, traceAttrs: { probe: probe.id } },
    );
    return {
      probeId: probe.id,
      stepId,
      char: probe.char,
      question: probe.question,
      answer: r.content,
      calls: 1,
      usage: r.usage,
      latencyMs: Date.now() - started,
    };
  }

  transcript(): string {
    return this.visible.join('\n\n---\n\n');
  }

  directorLog(): string {
    return this.log.join('\n');
  }
}
