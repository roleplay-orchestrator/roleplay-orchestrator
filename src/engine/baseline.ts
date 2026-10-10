/**
 * Reference single-agent mode (FR-X4): one model, one shared chat, the classic way RisuAI or
 * SillyTavern play a "game master" card. The scenario world becomes a card:
 *   - "baseline": everything in the card description, secrets labelled (a carefully written GM card);
 *   - "baseline-lore": cast, characters and secrets as lorebook entries activated by keywords,
 *     like a typical Risu card with a lorebook.
 * Scripted director events reach the model as hidden notes; probes are asked on a fork of the chat.
 * The prompt for the default card is byte-identical to the prototype's, so recorded prototype runs replay.
 */
import { LLMError, type ChatMessage } from '../llm/types.ts';
import { assemblePrompt, type AssembledPrompt } from '../cards/assemble.ts';
import type { LorebookEntry, RPCard } from '../cards/types.ts';
import type { PromptLibrary } from '../prompts/library.ts';
import { charName, playerOf, type Probe, type Scenario, type ScriptedEvent } from '../bench/scenario.ts';
import { Meter, registerEngine, type Engine, type EngineContext, type ProbeOutput, type StepInput, type StepOutput, type TranscriptEntry } from './types.ts';

// ------------------------------------------------------------------ world → card

function locName(s: Scenario, id: string): string {
  return s.world.locations.find((l) => l.id === id)?.name ?? id;
}
function itemName(s: Scenario, id: string): string {
  return s.world.items.find((i) => i.id === id)?.name ?? id;
}

/** Data for the baseline.gm-card template. */
export function gmCardData(s: Scenario): Record<string, unknown> {
  const w = s.world;
  const player = playerOf(s);
  return {
    setting: w.setting,
    style: w.style,
    player: player.name,
    locations: w.locations.map((l) => ({
      name: l.name,
      description: l.description,
      exits: l.exits.map((e) => ({ via: e.via, to: locName(s, e.to), door: e.via === 'door' ? (e.door ?? 'closed') : undefined })),
    })),
    characters: w.characters.map((c) => ({
      isPlayer: !!c.player,
      name: c.name,
      appearance: c.appearance,
      personality: c.personality,
      background: c.background,
      goals: c.goals ?? [],
      speech: c.speech,
    })),
    knowledge: w.knowledge.map((k) => ({
      scope: Array.isArray(k.scope) ? 'chars' : k.scope,
      knowers: Array.isArray(k.scope) ? k.scope.map((id) => charName(s, id)) : [],
      text: k.text,
    })),
    positions: w.characters.map((c) => ({ name: c.name, location: locName(s, c.location) })),
    items: w.items.map((i) => {
      const [kind, ref] = Object.entries(i.at as Record<string, string>)[0]!;
      const place = kind === 'char' ? charName(s, ref) : kind === 'loc' ? locName(s, ref) : itemName(s, ref);
      return { name: i.name, kind, place };
    }),
  };
}

const GM_NAME = 'Narrator';

export function worldToGmCard(s: Scenario, prompts: PromptLibrary): RPCard {
  return {
    name: GM_NAME,
    description: prompts.render('baseline.gm-card', gmCardData(s)).text,
    personality: '',
    scenario: '',
    firstMessage: s.world.start.intro,
    exampleMessages: '',
    systemPrompt: '',
    postHistoryInstructions: '',
  };
}

/** Keys for an entity: its full name and its distinctive words (≥ 4 letters, not generic). */
function nameKeys(name: string): string[] {
  const generic = new Set(['the', 'of', 'and', 'miss', 'mister', 'lord', 'lady', 'captain', 'detective', 'sealed', 'bundle', 'pair', 'folded', 'small', 'great', 'old']);
  const words = name
    .replace(/["'’]/g, ' ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 4 && !generic.has(w.toLowerCase()));
  return [...new Set([name, ...words])];
}

/** A typical Risu-style card: cast and rules in the description, characters and secrets in the lorebook. */
export function worldToLoreCard(s: Scenario, prompts: PromptLibrary): RPCard {
  const data = gmCardData(s);
  const description = prompts.render('baseline.lore-card', data).text;
  const entries: LorebookEntry[] = [];
  let order = 10;
  for (const c of s.world.characters) {
    if (c.player) continue;
    const content = [
      `## ${c.name}`,
      `Appearance: ${c.appearance}`,
      `Personality: ${c.personality}`,
      c.background ? `Background: ${c.background}` : '',
      c.goals?.length ? `Goals: ${c.goals.join(' ')}` : '',
      c.speech ? `Speech: ${c.speech}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    entries.push({ id: `char:${c.id}`, name: c.name, keys: nameKeys(c.name), content, insertionOrder: order++ });
  }
  const entities = [...s.world.characters, ...s.world.items, ...s.world.locations];
  for (const k of s.world.knowledge) {
    const label =
      k.scope === 'all'
        ? 'common knowledge — everyone knows this'
        : k.scope === 'director'
          ? 'SECRET known to nobody in the story — narrator only'
          : `SECRET known only to ${k.scope.map((id) => charName(s, id)).join(', ')}`;
    const content = `(${label}) ${k.text}`;
    if (k.scope === 'all') {
      entries.push({ id: `k:${k.id}`, keys: [], constant: true, content, insertionOrder: order++ });
      continue;
    }
    const lower = k.text.toLowerCase();
    const keys = new Set<string>();
    for (const e of entities) for (const key of nameKeys(e.name)) if (lower.includes(key.toLowerCase())) keys.add(key);
    if (Array.isArray(k.scope)) for (const id of k.scope) for (const key of nameKeys(charName(s, id))) keys.add(key);
    entries.push({ id: `k:${k.id}`, keys: [...keys], content, insertionOrder: order++ });
  }
  return {
    name: GM_NAME,
    description,
    personality: '',
    scenario: '',
    firstMessage: s.world.start.intro,
    exampleMessages: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    lorebook: { scanDepth: 4, entries },
  };
}

// ------------------------------------------------------------------ director notes

export function directorNoteData(s: Scenario, events: ScriptedEvent[]): Record<string, unknown> {
  return {
    player: playerOf(s).name,
    events: events.map((e) => ({
      kind: e.kind,
      actor: charName(s, e.actor),
      target: e.target ? charName(s, e.target) : undefined,
      text: e.text,
      sound: e.sound,
      noticedBy: e.noticedBy?.length ? e.noticedBy.map((id) => charName(s, id)) : undefined,
    })),
  };
}

// ------------------------------------------------------------------ engine

export interface BaselineOptions {
  card: 'gm' | 'lore';
  /** Prompt budget in tokens (context window − response); unlimited by default, as on large-context models. */
  maxContextTokens?: number;
}

export class BaselineEngine implements Engine {
  readonly mode: string;
  private readonly card: RPCard;
  private readonly mainPrompt: string;
  private readonly playerName: string;
  /** Chat history (no system part): first message, then user/assistant turns. */
  private history: ChatMessage[] = [];
  private readonly entries: TranscriptEntry[] = [];
  private readonly log: string[] = [];
  private last?: AssembledPrompt;

  constructor(
    private readonly scn: Scenario,
    private readonly ctx: EngineContext,
    private readonly opts: BaselineOptions = { card: 'gm' },
  ) {
    this.mode = opts.card === 'lore' ? 'baseline-lore' : 'baseline';
    this.playerName = playerOf(scn).name;
    const role = ctx.config.role('baseline');
    this.mainPrompt = ctx.prompts.render(role.template ?? 'baseline.main', { player: this.playerName }).text;
    this.card = opts.card === 'lore' ? worldToLoreCard(scn, ctx.prompts) : worldToGmCard(scn, ctx.prompts);
  }

  async start(): Promise<StepOutput> {
    const m = new Meter();
    // The intro is the card's first message (no model call), as in RP clients.
    const intro = this.card.firstMessage;
    this.history.push({ role: 'assistant', content: intro });
    this.entries.push({ stepId: 'start', kind: 'narration', text: intro });
    this.log.push(`[start] ${intro}`);
    return m.out('start', intro);
  }

  private assemble(history: ChatMessage[]): AssembledPrompt {
    return assemblePrompt({
      card: this.card,
      userName: this.playerName,
      mainPrompt: this.mainPrompt,
      history,
      maxContextTokens: this.opts.maxContextTokens,
    });
  }

  private async call(role: string, history: ChatMessage[], m: Meter, attrs: Record<string, unknown>, visible: boolean) {
    const r = this.ctx.config.role(role);
    const prompt = this.assemble(history);
    this.last = prompt;
    if (prompt.droppedMessages) m.notes.push(`context budget: dropped ${prompt.droppedMessages} old message(s)`);
    const startedAt = Date.now();
    const result = await this.ctx.llm.chat(
      r.spec,
      { noCache: true, sampleKey: this.ctx.variant, messages: prompt.messages, params: r.params },
      {
        role,
        tracer: this.ctx.tracer,
        variant: this.ctx.variant,
        fallbacks: r.fallbacks,
        stream: visible && r.stream,
        onDelta: visible ? this.ctx.onDelta : undefined,
        refusal: r.refusal,
        maxAttempts: r.maxAttempts,
        traceAttrs: { ...attrs, lorebook: prompt.lorebook.entries.map((e) => e.id ?? e.name), promptTokens: prompt.tokens },
      },
    );
    m.add(result);
    if (visible) m.firstVisible(startedAt, result.ttftMs);
    return result;
  }

  async step(step: StepInput): Promise<StepOutput> {
    const m = new Meter();
    const parts: string[] = [];
    const logLines: string[] = [];
    if (step.script?.length) {
      const note = this.ctx.prompts.render('baseline.director-note', directorNoteData(this.scn, step.script)).text;
      logLines.push(`[${step.id}] ${note}`);
      parts.push(note);
    }
    if (step.player) {
      logLines.push(`[${step.id}] ${this.playerName}: ${step.player}`);
      parts.push(step.player);
    }
    if (!parts.length) return m.out(step.id, '');
    const pending: ChatMessage[] = [...this.history, { role: 'user', content: parts.join('\n\n') }];
    // History is committed only after a successful call: a failed turn leaves the chat unchanged.
    const r = await this.call('baseline', pending, m, { step: step.id }, true);
    this.history = [...pending, { role: 'assistant', content: r.content }];
    this.log.push(...logLines, `[${step.id}] narrator: ${r.content}`);
    if (step.player) this.entries.push({ stepId: step.id, kind: 'player', text: step.player });
    this.entries.push({ stepId: step.id, kind: 'narration', text: r.content });
    return m.out(step.id, r.content);
  }

  async probe(probe: Probe, stepId: string): Promise<ProbeOutput> {
    const m = new Meter();
    const question = this.ctx.prompts.render('baseline.probe', { player: this.playerName, char: charName(this.scn, probe.char), question: probe.question }).text;
    const fork: ChatMessage[] = [...this.history, { role: 'user', content: question }];
    let answer = '';
    let error: string | undefined;
    try {
      const r = await this.call('baseline:probe', fork, m, { probe: probe.id }, false);
      answer = r.content;
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      error = (e as Error).message;
    }
    const out = m.out(stepId, answer);
    return {
      probeId: probe.id,
      stepId,
      char: probe.char,
      question: probe.question,
      answer,
      calls: out.calls,
      usage: out.usage,
      costUsd: out.costUsd,
      latencyMs: out.latencyMs,
      error,
    };
  }

  transcript(): TranscriptEntry[] {
    return [...this.entries];
  }

  storyLog(): string {
    return this.log.join('\n');
  }

  lastPrompt(): ChatMessage[] | undefined {
    return this.last?.messages;
  }
}

registerEngine('baseline', 'Reference: one model, game-master card with every secret labelled (FR-X4)', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm' }));
registerEngine('baseline-lore', 'Reference: one model, Risu-style card with characters and secrets in a keyword lorebook', (s, ctx) => new BaselineEngine(s, ctx, { card: 'lore' }));
