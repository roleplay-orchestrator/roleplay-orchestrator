/**
 * Reference single-agent mode (FR-X4): one model, one shared chat, the classic way RisuAI or
 * SillyTavern play a "game master" card. The scenario world becomes a card:
 *   - "baseline": everything in the card description, secrets labelled (a carefully written GM card);
 *   - "baseline-lore": cast, characters and secrets as lorebook entries activated by keywords,
 *     like a typical Risu card with a lorebook.
 * Scripted director events reach the model as hidden notes; probes are asked on a fork of the chat.
 * The prompt for the default card is byte-identical to the prototype's, so recorded prototype runs replay.
 */
import { z } from 'zod';
import { LLMError, type ChatMessage, type ChatResult, type ToolCall, type ToolDef } from '../llm/types.ts';
import { assemblePrompt, substituteMacros, type AssembledPrompt } from '../cards/assemble.ts';
import { loadCardFile } from '../cards/import.ts';
import type { LorebookEntry, RPCard } from '../cards/types.ts';
import type { PromptLibrary } from '../prompts/library.ts';
import { charName, playerOf, secretsOf, type Probe, type Scenario, type ScriptedEvent } from '../bench/scenario.ts';
import { StateScribe, type ScribeMode } from './scribe.ts';
import { countMessageTokens } from '../llm/cost.ts';
import { worldDefOf } from './world-def.ts';
import { recall } from './recall.ts';
import { DeskZ, ListenersZ, cardSetting, listenersCard, listenersText, overhearText, publicView, readListeners, type Desk } from './desk.ts';
import { CanonLedger, DecisionZ, canonFootnote, canonNote, parseOverrides, spokenWith, stripFootnote, type CanonRow, type Thing } from './canon.ts';
import { loadLexicon, quoted, termsIn, type Term } from '../bench/anachronism.ts';
import { Meter, registerEngine, renderTranscript, type Engine, type EngineContext, type ProbeOutput, type StepInput, type StepOutput, type TranscriptEntry } from './types.ts';

/** Separates a private <plan>…</plan> block (also an unclosed one at the start) from the passage. */
export function splitPlan(content: string): { text: string; plan?: string } {
  const strayTags = (t: string) => t.replace(/<\/?plan>/gi, '').trim();
  const m = /<plan>([\s\S]*?)(?:<\/plan>|$)/i.exec(content);
  if (m) return { text: strayTags(content.slice(0, m.index) + content.slice(m.index + m[0].length)), plan: m[1]!.trim() };
  // Kimi K2.6 sometimes opens the plan in its reasoning and closes it in the answer: what precedes a lone </plan> is plan.
  const close = /<\/plan>/i.exec(content);
  if (!close) return { text: content.trim() };
  const plan = content.slice(0, close.index).trim();
  return { text: strayTags(content.slice(close.index + close[0].length)), ...(plan ? { plan } : {}) };
}

/**
 * Endpoints that emulate tools in the prompt (e.g. claude-max-api-proxy: `<tool_call>{"name": …, "arguments": …}</tool_call>`)
 * pass the envelope through as text when the model closes it badly (a stray `</invoke>` or `</reasoning>` after the JSON).
 * Finds the first envelope whose JSON object is complete and turns it into a tool call; undefined when there is none.
 */
export function salvageToolCall(content: string | null | undefined, toolNames: string[]): ToolCall | undefined {
  if (!content) return undefined;
  const at = content.indexOf('<tool_call>');
  if (at < 0) return undefined;
  const start = content.indexOf('{', at);
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  for (let i = start; i < content.length; i++) {
    const c = content[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        const parsed = JSON.parse(content.slice(start, i + 1)) as { name?: unknown; arguments?: unknown };
        if (typeof parsed.name !== 'string' || !toolNames.includes(parsed.name)) return undefined;
        const args = typeof parsed.arguments === 'string' ? parsed.arguments : JSON.stringify(parsed.arguments ?? {});
        return { id: `salvaged_${Date.now().toString(36)}`, type: 'function', function: { name: parsed.name, arguments: args } };
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

const GuardZ = z.object({
  ok: z.boolean(),
  problems: z.array(z.object({ quote: z.string(), why: z.string() })).nullish(),
  fix: z.string().nullish(),
});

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
  /** Knowledge guard: a check after each passage; the GM rewrites once if a character used knowledge it lacks or a secret was shown. */
  guard?: boolean;
  /** Private plan before each reply (<plan>…</plan>, stripped from the visible text): main prompt baseline.main-plan. */
  plan?: boolean;
  /** Main prompt id instead of the default one (e.g. baseline.main-gm, the default GM of ADR-0009). */
  main?: string;
  /** baseline.main-gm: plan the open promises and appointments (default on). */
  promises?: boolean;
  /** baseline.main-gm: ask for a written plan (default) or only for silent consideration of the same points. */
  writePlan?: boolean;
  /** State scribe: the world state is kept from the GM's passages (by the rules or as a ledger); the GM sees it each turn. */
  state?: ScribeMode;
  /** What the GM is shown of that state: everything, or what the player perceives plus where the others are. */
  stateView?: 'objective' | 'perceived';
  /** Prompt budget in tokens (context window − response); unlimited by default, as on large-context models. */
  maxContextTokens?: number;
  /**
   * Long-game memory, active from turn `from` (earlier requests are byte-identical to the plain engine, so a
   * variant replays a recorded base session from the cache and branches there). The chat is split into an
   * older part and the most recent `window` tokens (the split moves in chunks).
   * No summary: the older part is dropped. 'dropped': it is dropped and a chronicler's running record of it
   * opens the chat. 'recap': the full chat stays and the record of the older part goes into the current request.
   * rolling: the chronicler folds the older part in chunks of about this many tokens, as a rolling summary does
   * (otherwise everything older than the window at the branch goes in one call).
   * recall: the GM may search the hidden older part verbatim with the recall tool (src/engine/recall.ts).
   */
  memory?: { from: number; window: number; summary?: 'dropped' | 'recap'; rolling?: number; recall?: boolean };
  /** Style fragments appended to the main prompt, in order (prompts/style/<id>.md: length, plain, avoid, examples). */
  style?: string[];
  /** Mode name, when the options do not spell it (style experiments). */
  name?: string;
  /**
   * Turn from which `main`/`style`/`promises` take effect; earlier turns use the plain plan prompt
   * (baseline.main-plan), byte-identical to baseline-plan, so the variant branches from a recorded session.
   */
  promptFrom?: number;
  /** Decide the reply size before each turn with a small call (role "sizer"); the word ranges are the owner's preference. */
  sizer?: { short: string; medium: string; long: string };
  /**
   * What the GM reads of the player's turns (docs/research/ignorance.md, M1): 'quotes' cuts single-quoted thoughts
   * next to double-quoted speech (program only); 'remove' also cuts what the turn desk labels private (one call that
   * also decides the size, role "desk"); 'fence' moves it into a block marked as perceived by nobody. The raw turn stays
   * in the transcript; the history holds the public version.
   */
  heard?: 'quotes' | 'remove' | 'fence';
  /**
   * First-contact canon (docs/research/ignorance.md, M2): things the player names aloud or shows that the people of the
   * story may not know are settled once by a separate call (role "canon") and kept for the branch; the GM gets a note
   * after the input while they are in play. The desk runs (with or without cutting). footnote: 'show' appends the
   * owner's OOC footnote for unsure decisions to the reply; 'log' only logs it (bench runs).
   */
  canon?: { footnote?: 'show' | 'log' };
  /**
   * Agent GM (docs/research/agent-gm.md): characters are separate people the GM may consult through tools
   * (ask_character: an isolated call with only the character's card, knowledge in scope and memories) and whose
   * memories it may set (note_memory); the GM keeps the final say on the text. maxRounds bounds tool rounds per turn;
   * force makes the first round a call to ask_character (the GM still picks whom to ask and what to tell them).
   */
  agent?: { maxRounds?: number; force?: boolean };
}

const AGENT_TOOLS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'ask_character',
      description: 'Ask a character how they respond right now, from their own point of view. They know only their own life, the knowledge they have and what you tell them they perceive.',
      parameters: {
        type: 'object',
        properties: {
          character: { type: 'string', description: 'The character id or name.' },
          situation: { type: 'string', description: 'What the character perceives right now: where they are, who is there, what they see and hear, what was just said to them aloud. Nothing they could not know.' },
        },
        required: ['character', 'situation'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'note_memory',
      description: 'Give a character a memory or a change of mind the story needs (something learned off-screen, a new view of someone).',
      parameters: {
        type: 'object',
        properties: { character: { type: 'string' }, memory: { type: 'string' } },
        required: ['character', 'memory'],
      },
    },
  },
];
const RECALL_TOOL: ToolDef = {
  type: 'function',
  function: {
    name: 'recall',
    description: 'Search the earlier part of the story, which is no longer shown in the chat. Returns the best-matching passages word for word, with their turn numbers.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Words to look for: names, objects, places, promises, dates, events.' } },
      required: ['query'],
    },
  },
};
const FORCE_ASK = { type: 'function', function: { name: 'ask_character' } };
const CharacterZ = z.object({ thought: z.string().nullish(), says: z.string().nullish(), does: z.string().nullish() });

/** Reply sizes the owner prefers (short reactions, ordinary turns, long descriptions). */
export const OWNER_SIZES = {
  short: 'two to four sentences, under 80 words: answer and stop',
  medium: 'about 150-200 words',
  long: 'up to 400 words, taking the room this moment needs',
};
const SizeZ = z.object({ size: z.enum(['short', 'medium', 'long']), why: z.string().nullish() });

/** The recent part may grow this far past the window (a share of it) before older messages are moved out: one chronicler call per chunk. */
const MEMORY_CHUNK = 0.4;

export class BaselineEngine implements Engine {
  readonly mode: string;
  private readonly card: RPCard;
  private readonly mainPrompt: string;
  /** Main prompt before `promptFrom` (see BaselineOptions.promptFrom). */
  private readonly mainPromptBefore?: string;
  private readonly playerName: string;
  /** Chat history (no system part): first message, then user/assistant turns. */
  private history: ChatMessage[] = [];
  private readonly entries: TranscriptEntry[] = [];
  private readonly log: string[] = [];
  private last?: AssembledPrompt;
  private scribe?: StateScribe;
  private turn = 0;
  /** Long-game memory: history index where the recent part starts, how far the record covers, and the record. */
  private recentFrom = 0;
  private recordedTo = 0;
  private record = '';
  private probeView?: { turn: number; view: Promise<{ history: ChatMessage[]; block?: string }> };
  /** Who perceives the player's thoughts, read once from the card for the turn desk (M1 v3). */
  private listeners?: Promise<{ desk: string; overheard: string }>;
  /** First-contact canon of this branch (M2): settled things and the player's own ((canon: …)) points. */
  private readonly canon = new CanonLedger();
  private readonly userCanon: string[] = [];
  private lexicon?: Term[];
  /** Agent GM: what each character remembers (their own briefings and answers, notes from the GM). */
  private readonly memories = new Map<string, string[]>();
  /** The plan and the user message of the last step (the session store keeps them). */
  lastPlan?: string;
  lastSent?: string;
  /** Canon settled on the last step (M2): new decisions and the player's ((canon: …)) points, kept by the session on the player's node. */
  lastCanon?: { rows: CanonRow[]; user: string[]; drop?: string[] };

  constructor(
    private readonly scn: Scenario,
    private readonly ctx: EngineContext,
    private readonly opts: BaselineOptions = { card: 'gm' },
  ) {
    this.mode = opts.name ?? (opts.card === 'lore' ? 'baseline-lore' : 'baseline') + (opts.plan ? '-plan' : '') + (opts.state === 'rules' ? '-state' : opts.state === 'ledger' ? (opts.stateView === 'perceived' ? '-scene' : '-ledger') : '') + (opts.memory ? (opts.memory.summary === 'dropped' ? '-sum' : opts.memory.summary === 'recap' ? '-recap' : '-win') : '') + (opts.guard ? '-guard' : '');
    if (opts.state) this.scribe = new StateScribe(scn, ctx, opts.state);
    this.playerName = playerOf(scn).name;
    const role = ctx.config.role('baseline');
    if (opts.promptFrom) this.mainPromptBefore = ctx.prompts.render('baseline.main-plan', { player: this.playerName }).text;
    this.mainPrompt = [
      ctx.prompts.render(opts.main ?? (opts.plan ? 'baseline.main-plan' : (role.template ?? 'baseline.main')), {
        player: this.playerName,
        promises: opts.promises !== false,
        sizes: (opts.style ?? []).includes('size'),
        writeplan: opts.writePlan !== false,
      }).text,
      ...(opts.style ?? []).map((id) => ctx.prompts.render(`style.${id}`, { player: this.playerName }).text),
      ...(opts.agent
        ? [ctx.prompts.render('agent.tools', { player: this.playerName, characters: scn.world.characters.filter((c) => !c.player).map((c) => `${c.name} (${c.id})`).join(', ') }).text]
        : []),
    ].join('\n\n');
    this.card = scn.world.card ? loadCardFile(scn.world.card) : opts.card === 'lore' ? worldToLoreCard(scn, ctx.prompts) : worldToGmCard(scn, ctx.prompts);
  }

  async start(): Promise<StepOutput> {
    const m = new Meter();
    // The intro is the card's first message (no model call), as in RP clients.
    const greetings = [this.card.firstMessage, ...(this.card.alternateGreetings ?? [])];
    const intro = substituteMacros(greetings[this.scn.world.greeting ?? 0] ?? this.card.firstMessage, { char: this.card.name, user: this.playerName });
    this.history.push({ role: 'assistant', content: intro });
    this.entries.push({ stepId: 'start', kind: 'narration', text: intro });
    this.log.push(`[start] ${intro}`);
    return m.out('start', intro);
  }

  private assemble(history: ChatMessage[]): AssembledPrompt {
    const before = this.mainPromptBefore !== undefined && this.turn < this.opts.promptFrom!;
    return assemblePrompt({
      card: this.card,
      userName: this.playerName,
      mainPrompt: before ? this.mainPromptBefore! : this.mainPrompt,
      history,
      maxContextTokens: this.opts.maxContextTokens,
    });
  }

  private async call(role: string, history: ChatMessage[], m: Meter, attrs: Record<string, unknown>, visible: boolean): Promise<ChatResult> {
    const tools = this.toolsNow();
    if (tools.length) return this.agentCall(role, history, m, attrs, visible, tools);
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
    const t0 = Date.now();
    this.note('turn', { turn: step.id, mode: this.mode, input: step.player ?? '' });
    if (step.script?.length) {
      const note = this.ctx.prompts.render('baseline.director-note', directorNoteData(this.scn, step.script)).text;
      logLines.push(`[${step.id}] ${note}`);
      parts.push(note);
    }
    let desk: Desk | undefined;
    let newCanon: CanonRow[] = [];
    let canonText = '';
    this.lastCanon = undefined;
    const userNow: string[] = [];
    const dropNow: string[] = [];
    if (step.player) {
      logLines.push(`[${step.id}] ${this.playerName}: ${step.player}`);
      let input = step.player;
      if (this.opts.canon) {
        const o = parseOverrides(input);
        input = o.text;
        for (const x of o.overrides) {
          this.userCanon.push(x);
          userNow.push(x);
          this.note('canon.player', { text: x });
          logLines.push(`[${step.id}] canon set by the player: ${x}`);
        }
        for (const d of o.drops) {
          this.canon.drop(d);
          dropNow.push(d);
          logLines.push(`[${step.id}] canon dropped by the player: ${d}`);
        }
      }
      if ((this.opts.heard && this.opts.heard !== 'quotes') || this.opts.canon) desk = await this.runDesk(step, input, m);
      let heardText = input;
      if (this.opts.heard) {
        const overheard = this.opts.heard !== 'quotes' ? (await (this.listeners ??= this.readListeners(m))).overheard : '';
        const view = publicView(input, desk, { player: this.playerName, mode: this.opts.heard, ...(overheard ? { overheard } : {}) });
        if (view.cut.length) logLines.push(`[${step.id}] cut: ${view.cut.join(' | ')}`);
        if (view.unmatched.length) logLines.push(`[${step.id}] desk spans not found: ${view.unmatched.join(' | ')}`);
        heardText = view.text;
        if (desk) this.note('desk', { size: desk.size, why: desk.why, spoke: desk.spoke, cut: view.cut, unseen: view.unseen, unmatched: view.unmatched, things: desk.things ?? [] });
      } else if (desk) this.note('desk', { size: desk.size, why: desk.why, spoke: desk.spoke, cut: [], things: desk.things ?? [] });
      parts.push(heardText || `[${this.playerName} says and does nothing this turn.]`);
      if (this.opts.canon) {
        newCanon = await this.settleCanon(desk, heardText, step.id, m, logLines);
        if (newCanon.length || userNow.length || dropNow.length) this.lastCanon = { rows: newCanon, user: userNow, ...(dropNow.length ? { drop: dropNow } : {}) };
        const last = [...this.entries].reverse().find((e) => e.kind === 'narration')?.text ?? '';
        const earlier = this.canon.inPlay([heardText, last]).filter((r) => !newCanon.includes(r));
        if (earlier.length) this.note('canon.known', { terms: earlier.map((r) => r.term) });
        canonText = [
          canonNote(this.canon.inPlay([heardText, last]), this.playerName),
          this.userCanon.length ? `[Settled by the player for this story — keep to it]\n${this.userCanon.map((x) => `- ${x}`).join('\n')}` : '',
        ]
          .filter(Boolean)
          .join('\n\n');
      }
    }
    if (!parts.length) return m.out(step.id, '');
    const turn = ++this.turn;
    const pending: ChatMessage[] = [...this.history, { role: 'user', content: parts.join('\n\n') }];
    // State and memory blocks go only into this call, not into the history (they would pile up every turn).
    const blocks: string[] = [];
    let seen = this.history;
    if (this.scribe) {
      await this.scribe.settle(m);
      if (step.script?.length) this.scribe.applyScripted(step.script);
      blocks.push(
        this.opts.stateView === 'perceived'
          ? `[Continuity notes, not for the reader — where things stand now]\n${this.scribe.summary('perceived')}`
          : `[World state now — authoritative for continuity; the player knows only what ${this.playerName} perceived]\n${this.scribe.summary()}`,
      );
    }
    // The size note goes after the player's input: the closer to the answer, the better it is followed.
    let sizeNote = '';
    if (this.opts.sizer) {
      const size = desk?.size ?? (await this.decideSize(step, m));
      logLines.push(`[${step.id}] size: ${size}`);
      if (!desk) this.note('size', { size });
      sizeNote = `[Length of this reply: ${size} — ${this.opts.sizer[size]}.]`;
    }
    if (this.opts.memory && turn >= this.opts.memory.from) {
      const v = await this.remembered(m, logLines, step.id);
      seen = v.history;
      if (v.block) blocks.push(v.block);
    }
    const request =
      blocks.length || sizeNote || canonText || seen !== this.history
        ? [...seen, { role: 'user' as const, content: [...blocks, parts.join('\n\n'), ...(canonText ? [canonText] : []), ...(sizeNote ? [sizeNote] : [])].join('\n\n') }]
        : pending;
    // History is committed only after a successful call: a failed turn leaves the chat unchanged.
    const r = await this.call('baseline', request, m, { step: step.id }, true);
    let content = r.content;
    this.lastSent = parts.join('\n\n');
    this.lastPlan = undefined;
    if (this.opts.plan) {
      const { text, plan } = splitPlan(content);
      if (plan) {
        logLines.push(`[${step.id}] GM plan: ${plan}`);
        this.note('plan', { text: plan });
      }
      this.lastPlan = plan;
      content = text;
    }
    if (this.opts.guard) {
      const visible = [...this.entries, ...(step.player ? [{ stepId: step.id, kind: 'player' as const, text: step.player }] : [])];
      content = await this.guarded(pending, content, visible, m, 'baseline', logLines, step.id);
    }
    // The owner's footnote for unsure canon decisions: shown to the player, never kept in the GM's history.
    const footnote = canonFootnote(newCanon);
    if (footnote) {
      logLines.push(`[${step.id}] canon footnote: ${footnote}`);
      if (this.opts.canon?.footnote === 'show' || this.ctx.live) this.note('canon.footnote', { text: footnote });
    }
    this.history = [...pending, { role: 'assistant', content }];
    if (footnote && (this.opts.canon?.footnote === 'show' || this.ctx.live)) content = `${content}\n\n${footnote}`;
    if (this.scribe) {
      for (const n of this.scribe.notes.splice(0)) logLines.push(`[${step.id}] scribe ${n}`);
      this.scribe.update(step.player ?? '', content);
    }
    this.log.push(...logLines, `[${step.id}] narrator: ${content}`);
    if (step.player) this.entries.push({ stepId: step.id, kind: 'player', text: step.player });
    this.entries.push({ stepId: step.id, kind: 'narration', text: content });
    const out = m.out(step.id, content);
    this.note('turn.end', { turn: step.id, calls: out.calls, promptTokens: out.usage.promptTokens, completionTokens: out.usage.completionTokens, costUsd: out.costUsd, latencyMs: Date.now() - t0 });
    return out;
  }

  /** A note for the live log and the trace (docs/logging.md): what this part of the turn decided. */
  private note(name: string, attrs: Record<string, unknown>): void {
    this.ctx.tracer?.note(name, attrs);
  }

  /** Guard pass: check the draft; on problems, one rewrite with the editor's note (the rewrite is not checked again). */
  /** Tools the GM has on this call: the agent's characters, and recall once part of a long chat is hidden. */
  private toolsNow(): ToolDef[] {
    const mem = this.opts.memory;
    return [...(this.opts.agent ? AGENT_TOOLS : []), ...(mem?.recall && this.turn >= mem.from && this.recentFrom > 0 ? [RECALL_TOOL] : [])];
  }

  /** Agent GM: the GM may call tools for a few rounds; the answer without tool calls is the passage. */
  private async agentCall(role: string, history: ChatMessage[], m: Meter, attrs: Record<string, unknown>, visible: boolean, tools: ToolDef[]): Promise<ChatResult> {
    const r = this.ctx.config.role(role);
    const prompt = this.assemble(history);
    this.last = prompt;
    let messages = prompt.messages;
    const rounds = this.opts.agent?.maxRounds ?? 3;
    const label = String(attrs.step ?? attrs.probe ?? '');
    for (let round = 0; ; round++) {
      const final = round >= rounds;
      let res = await this.ctx.llm.chat(
        r.spec,
        { noCache: true, sampleKey: this.ctx.variant, messages, params: { ...r.params, extra: { ...r.params.extra, tools, tool_choice: final ? 'none' : round === 0 && this.opts.agent?.force ? FORCE_ASK : 'auto' } } },
        { role, tracer: this.ctx.tracer, variant: this.ctx.variant, fallbacks: r.fallbacks, refusal: r.refusal, maxAttempts: r.maxAttempts, traceAttrs: { ...attrs, round } },
      );
      m.add(res);
      if (!res.toolCalls?.length) {
        const salvaged = salvageToolCall(res.content, tools.map((t) => t.function.name));
        if (salvaged) {
          this.log.push(`[${label}] tool call salvaged from text (malformed <tool_call> envelope)`);
          res = { ...res, content: '', toolCalls: [salvaged] };
        }
      }
      // Some OpenAI-compatible endpoints (e.g. a CLI-backed proxy that emulates tools in the prompt) ignore
      // tool_choice 'none': a last-round tool call would leave the passage empty. Ask once more with no tools offered.
      if (final && res.toolCalls?.length && !res.content?.trim()) {
        this.log.push(`[${label}] final round: tool_choice none ignored, asked again without tools`);
        res = await this.ctx.llm.chat(
          r.spec,
          { noCache: true, sampleKey: this.ctx.variant, messages, params: { ...r.params, extra: { ...r.params.extra } } },
          { role, tracer: this.ctx.tracer, variant: this.ctx.variant, fallbacks: r.fallbacks, refusal: r.refusal, maxAttempts: r.maxAttempts, traceAttrs: { ...attrs, round, retryNoTools: true } },
        );
        m.add(res);
      }
      if (!res.toolCalls?.length || final) {
        if (visible) this.ctx.onDelta?.({ content: res.content });
        return res;
      }
      messages = [...messages, { role: 'assistant', content: res.content ?? '', tool_calls: res.toolCalls }];
      for (const call of res.toolCalls) messages.push({ role: 'tool', tool_call_id: call.id, content: await this.runTool(call, m, label) });
    }
  }

  /** Runs one agent tool; the result goes back to the GM as text. */
  private async runTool(call: ToolCall, m: Meter, label: string): Promise<string> {
    let args: Record<string, string>;
    try {
      args = JSON.parse(call.function.arguments || '{}') as Record<string, string>;
    } catch {
      return JSON.stringify({ error: 'arguments are not JSON' });
    }
    if (call.function.name === 'recall') {
      const hits = recall(this.history.slice(0, this.recentFrom), args.query ?? '');
      this.log.push(`[${label}] recall "${args.query ?? ''}" → ${hits.map((h) => `t${h.turn}`).join(', ') || 'nothing'}`);
      return hits.length ? hits.map((h) => [`[turn ${h.turn}]`, ...(h.player ? [`${this.playerName}'s turn: ${h.player}`] : []), h.gm].join('\n')).join('\n\n') : 'Nothing found in the earlier story for these words.';
    }
    const npcs = this.scn.world.characters.filter((c) => !c.player);
    const ref = (args.character ?? '').trim().toLowerCase();
    const who = npcs.find((c) => c.id.toLowerCase() === ref || c.name.toLowerCase() === ref) ?? npcs.find((c) => c.name.toLowerCase().includes(ref) && ref.length > 2);
    if (!who) return JSON.stringify({ error: `unknown character "${args.character}"; known: ${npcs.map((c) => `${c.name} (${c.id})`).join(', ')}` });
    const mem = this.memories.get(who.id) ?? [];
    this.memories.set(who.id, mem);
    if (call.function.name === 'note_memory') {
      mem.push(`(${args.memory ?? ''})`);
      this.log.push(`[${label}] note_memory ${who.id}: ${args.memory ?? ''}`);
      return JSON.stringify({ ok: true });
    }
    if (call.function.name !== 'ask_character') return JSON.stringify({ error: `unknown tool ${call.function.name}` });
    const def = worldDefOf(this.scn);
    const knowledge = def.knowledge.filter((k) => k.scope === 'all' || (typeof k.scope === 'object' && k.scope.chars.includes(who.id))).map((k) => `- ${k.text}`);
    const card = [
      `Name: ${who.name}`,
      who.appearance ? `Looks: ${who.appearance}` : '',
      who.personality ? `Personality: ${who.personality}` : '',
      who.background ? `Background: ${who.background}` : '',
      who.goals?.length ? `Wants: ${who.goals.join('; ')}` : '',
      who.speech ? `How you speak: ${who.speech}` : '',
    ].filter(Boolean).join('\n');
    const prompt = this.ctx.prompts.render('agent.character', {
      name: who.name,
      setting: this.scn.world.setting,
      card,
      knowledge: knowledge.join('\n') || '(nothing special)',
      memories: mem.slice(-20).join('\n') || '(nothing yet: the story is just beginning for you)',
      situation: args.situation ?? '',
    }).text;
    const role = this.ctx.config.role('character');
    try {
      const out = await this.ctx.llm.chatJSON(role.spec, { sampleKey: this.ctx.variant, messages: [{ role: 'user', content: prompt }], params: role.params }, CharacterZ, {
        role: 'character',
        tracer: this.ctx.tracer,
        variant: this.ctx.variant,
        fallbacks: role.fallbacks,
        schemaName: 'character',
        traceAttrs: { character: who.id },
      });
      m.add({ usage: out.usage, costUsd: out.result.costUsd }, out.calls);
      const a = out.data;
      mem.push(`- ${args.situation ?? ''} → I ${[a.says ? `said: ${a.says}` : '', a.does ? `did: ${a.does}` : ''].filter(Boolean).join('; ') || 'stayed silent'}`);
      this.log.push(`[${label}] ask_character ${who.id}: ${args.situation ?? ''} → ${JSON.stringify(a)}`);
      return JSON.stringify({ character: who.name, thought: a.thought ?? '', says: a.says ?? '', does: a.does ?? '' });
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      return JSON.stringify({ error: `the character could not answer: ${(e as Error).message.slice(0, 120)}` });
    }
  }

  /** The size of this turn's reply (see BaselineOptions.sizer); "medium" when the call fails. */
  /** The turn desk: the reply size and the private parts of the player's turn in one call (prompts/gm/desk.md). */
  private async runDesk(step: StepInput, input: string, m: Meter): Promise<Desk | undefined> {
    const role = this.ctx.config.role('desk');
    const last = [...this.entries].reverse().find((e) => e.kind === 'narration')?.text ?? '';
    const events = (step.script ?? []).map((e) => `- ${e.text}`).join('\n');
    const sizes = this.opts.sizer ?? OWNER_SIZES;
    const listeners = (await (this.listeners ??= this.readListeners(m))).desk;
    const prompt = this.ctx.prompts.render('gm.desk', { player: this.playerName, last, input: input || '(no words or actions this turn)', events, listeners, canon: !!this.opts.canon, hearers: '', hearing_now: false, ...sizes }).text;
    try {
      const r = await this.ctx.llm.chatJSON(role.spec, { sampleKey: this.ctx.variant, messages: [{ role: 'user', content: prompt }], params: role.params }, DeskZ, {
        role: 'desk',
        tracer: this.ctx.tracer,
        variant: this.ctx.variant,
        fallbacks: role.fallbacks,
        schemaName: 'desk',
      });
      m.add({ usage: r.usage, costUsd: r.result.costUsd }, r.calls);
      return r.data;
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      m.notes.push(`turn desk failed: ${(e as Error).message.slice(0, 200)}`);
      return undefined;
    }
  }

  /**
   * Who in this story perceives the player's thoughts (a voice in the head, a telepath, a system answering thoughts),
   * read once from the card (prompts/gm/listeners.md): the desk leaves thoughts addressed to them, and a telepath who
   * hears every thought gets the cut ones in a marked block. Empty on failure.
   */
  private async readListeners(m: Meter): Promise<{ desk: string; overheard: string }> {
    const role = this.ctx.config.role('desk');
    let failed = '';
    const r = await readListeners(listenersCard(this.card, this.playerName), async (card) => {
      try {
        const prompt = this.ctx.prompts.render('gm.listeners', { player: this.playerName, card }).text;
        const x = await this.ctx.llm.chatJSON(role.spec, { sampleKey: this.ctx.variant, messages: [{ role: 'user', content: prompt }], params: role.params }, ListenersZ, {
          role: 'desk:listeners',
          tracer: this.ctx.tracer,
          variant: this.ctx.variant,
          fallbacks: role.fallbacks,
          schemaName: 'listeners',
        });
        m.add({ usage: x.usage, costUsd: x.result.costUsd }, x.calls);
        return x.data.listeners;
      } catch (e) {
        if (!(e instanceof LLMError && e.kind === 'replay_miss')) failed = (e as Error).message.slice(0, 200);
        throw e;
      }
    }, undefined, { rethrow: (e) => e instanceof LLMError && e.kind === 'replay_miss' });
    if (failed) m.notes.push(`thought listeners failed: ${failed}`);
    const out = { desk: listenersText(r), overheard: overhearText(r) };
    const text = [out.desk, out.overheard && `hears every thought: ${out.overheard}`].filter(Boolean).join('\n');
    if (text) m.notes.push(`thought listeners: ${text.replace(/\n/g, ' ')}`);
    this.note('canon.listeners', { text });
    return out;
  }

  /**
   * M2: settles the things named aloud or shown this turn that are not in the ledger yet (one call, role "canon"),
   * adds what was heard to the rows, and returns the new rows. Detection: the desk's things (said ones must appear in
   * what was heard; thoughts never count) plus modern words from the lexicon in double-quoted speech.
   */
  private async settleCanon(desk: Desk | undefined, heard: string, id: string, m: Meter, logLines: string[]): Promise<CanonRow[]> {
    const said = (t: string) => heard.toLowerCase().includes(t.toLowerCase());
    this.lexicon ??= loadLexicon();
    const fromLexicon: Thing[] = quoted(heard).flatMap((q) => termsIn(q, this.lexicon!).map((x) => ({ term: x.word, said: true })));
    const candidates = [...(desk?.things ?? []).filter((t) => (t.said ? said(t.term) : !!t.shown)), ...fromLexicon];
    this.canon.hear(heard);
    const fresh = this.canon.fresh(candidates);
    if (!fresh.length) return [];
    const role = this.ctx.config.role('canon');
    const things = fresh
      .map((t) => {
        const words = t.said ? spokenWith(heard, t.term) : [];
        return `- "${t.term}"${words.length ? ` — heard: ${words.map((w) => `"${w}"`).join(' ')}` : ''}${t.shown ? ` — seen: ${t.shown}` : ''}`;
      })
      .join('\n');
    const prompt = this.ctx.prompts.render('canon.decide', {
      player: this.playerName,
      setting: cardSetting(this.card, this.playerName),
      settled: this.canon.settledText(),
      user: this.userCanon.map((x) => `- ${x}`).join('\n'),
      things,
    }).text;
    try {
      const r = await this.ctx.llm.chatJSON(role.spec, { sampleKey: this.ctx.variant, messages: [{ role: 'user', content: prompt }], params: role.params }, DecisionZ, {
        role: 'canon',
        tracer: this.ctx.tracer,
        variant: this.ctx.variant,
        fallbacks: role.fallbacks,
        schemaName: 'canon',
      });
      m.add({ usage: r.usage, costUsd: r.result.costUsd }, r.calls);
      const rows: CanonRow[] = [];
      for (const d of r.data.things) {
        const t = fresh.find((x) => x.term.toLowerCase() === d.term.toLowerCase()) ?? fresh.find((x) => d.term.toLowerCase().includes(x.term.toLowerCase()));
        if (!t) continue;
        const status = d.status === 'open' ? (d.default ?? 'absent') : d.status;
        const row: CanonRow = { term: t.term, status, fact: d.fact, reading: d.reading ?? undefined, keepOut: d.keep_out ?? [], heard: t.said ? spokenWith(heard, t.term).slice(-3) : [], shown: t.shown ?? undefined, source: 'auto', confidence: d.confidence ?? (d.status === 'open' ? 'low' : 'high'), at: id };
        this.canon.set(row);
        rows.push(row);
        logLines.push(`[${id}] canon: ${row.term} → ${row.status} (${row.confidence}) — ${row.fact}${row.reading ? ` | reading: ${row.reading}` : ''}${row.keepOut.length ? ` | keep out: ${row.keepOut.join(', ')}` : ''}`);
        this.note('canon.decision', { term: row.term, status: row.status, confidence: row.confidence, fact: row.fact, reading: row.reading, keepOut: row.keepOut });
      }
      return rows;
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      m.notes.push(`canon decision failed: ${(e as Error).message.slice(0, 200)}`);
      return [];
    }
  }

  private async decideSize(step: StepInput, m: Meter): Promise<'short' | 'medium' | 'long'> {
    const role = this.ctx.config.role('sizer');
    const last = [...this.entries].reverse().find((e) => e.kind === 'narration')?.text ?? '';
    const events = (step.script ?? []).map((e) => `- ${e.text}`).join('\n');
    const prompt = this.ctx.prompts.render('gm.size', { player: this.playerName, last, input: step.player || '(no words or actions this turn)', events, ...this.opts.sizer! }).text;
    try {
      const r = await this.ctx.llm.chatJSON(role.spec, { sampleKey: this.ctx.variant, messages: [{ role: 'user', content: prompt }], params: role.params }, SizeZ, {
        role: 'sizer',
        tracer: this.ctx.tracer,
        variant: this.ctx.variant,
        fallbacks: role.fallbacks,
        schemaName: 'size',
      });
      m.add({ usage: r.usage, costUsd: r.result.costUsd }, r.calls);
      return r.data.size;
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      m.notes.push(`size decision failed: ${(e as Error).message.slice(0, 200)}`);
      return 'medium';
    }
  }

  /**
   * Rebuilds the chat from a saved path (session store: opening, then player and GM messages), so a fresh
   * engine continues any branch. Engines with their own running state (state scribe, long-game memory) cannot.
   */
  restore(path: { role: 'opening' | 'player' | 'gm'; text: string; sent?: string; turn?: string; meta?: Record<string, unknown> }[]): void {
    // A chronicler's record or a state scribe is running state; a plain window (with or without recall) is rebuilt from the path.
    if (this.opts.state || this.opts.memory?.summary) throw new Error(`${this.mode}: cannot restore a session (it keeps running state)`);
    this.recentFrom = 0;
    // Agent GM: the characters' memories are not saved yet; they start over from the restored point.
    this.memories.clear();
    this.history = [];
    this.entries.length = 0;
    this.log.length = 0;
    this.turn = 0;
    // First-contact canon of this branch (M2): decisions and the player's points stored on its player nodes, in order.
    this.canon.rows = [];
    this.userCanon.length = 0;
    for (const n of path) {
      if (n.role === 'player') {
        const c = n.meta?.canon as { rows?: CanonRow[]; user?: string[]; drop?: string[] } | undefined;
        if (c) {
          for (const r of c.rows ?? []) this.canon.set({ ...r });
          this.userCanon.push(...(c.user ?? []));
          for (const t of c.drop ?? []) this.canon.drop(t);
        }
        this.canon.hear(n.sent ?? n.text);
        this.turn++;
        this.history.push({ role: 'user', content: n.sent ?? n.text });
        this.entries.push({ stepId: n.turn ?? `t${this.turn}`, kind: 'player', text: n.text });
        this.log.push(`[${n.turn ?? `t${this.turn}`}] ${this.playerName}: ${n.text}`);
      } else {
        this.history.push({ role: 'assistant', content: stripFootnote(n.text) });
        this.entries.push({ stepId: n.role === 'opening' ? 'start' : (n.turn ?? `t${this.turn}`), kind: 'narration', text: n.text });
        this.log.push(`[${n.role === 'opening' ? 'start' : (n.turn ?? `t${this.turn}`)}] narrator: ${n.text}`);
      }
    }
  }

  /**
   * Canon already settled for the turn about to be replayed (a swipe): its rows go into the ledger first, so the
   * turn is not decided again. The player's own ((canon: …)) points are read again from the turn itself.
   */
  presetCanon(c: { rows?: CanonRow[]; drop?: string[] } | undefined): void {
    for (const r of c?.rows ?? []) this.canon.set({ ...r });
    for (const t of c?.drop ?? []) this.canon.drop(t);
  }

  /** Long-game memory: what the GM reads of the chat this turn (see BaselineOptions.memory). */
  private async remembered(m: Meter, logLines: string[], label: string): Promise<{ history: ChatMessage[]; block?: string }> {
    const mem = this.opts.memory!;
    const h = this.history;
    if (countMessageTokens(h.slice(this.recentFrom)) > mem.window * (1 + MEMORY_CHUNK)) {
      let i = this.recentFrom;
      while (i < h.length - 1 && countMessageTokens(h.slice(i)) > mem.window) i++;
      this.recentFrom = i;
    }
    while (mem.summary && this.recordedTo < this.recentFrom) {
      let end = this.recentFrom;
      if (mem.rolling) {
        end = this.recordedTo + 1;
        while (end < this.recentFrom && countMessageTokens(h.slice(this.recordedTo, end + 1)) <= mem.rolling) end++;
      }
      if (!(await this.chronicle(h.slice(this.recordedTo, end), m, logLines, label))) break;
      this.recordedTo = end;
    }
    const record = this.record ? `[Story so far — a record of the earlier part of this story]\n${this.record}` : undefined;
    if (mem.summary === 'recap') return { history: h, block: record };
    const recent = h.slice(this.recentFrom);
    if (mem.recall && this.recentFrom > 0) {
      const hidden = h.slice(0, this.recentFrom).filter((x) => x.role === 'user').length;
      return { history: recent, block: this.ctx.prompts.render('memory.recall', { hidden }).text };
    }
    return { history: mem.summary === 'dropped' && record ? [{ role: 'system', content: record }, ...recent] : recent };
  }

  /** Folds passages into the chronicler's running record; false if the call failed (the passages are retried next turn). */
  private async chronicle(passages: ChatMessage[], m: Meter, logLines: string[], label: string): Promise<boolean> {
    const role = this.ctx.config.role('chronicler');
    const text = passages.map((x) => (x.role === 'user' ? `[${this.playerName}'s turn]\n${x.content}` : x.content)).join('\n\n');
    const prompt = this.ctx.prompts.render('memory.chronicle', { player: this.playerName, previous: this.record || '(empty: this is the beginning of the story)', passages: text }).text;
    try {
      const r = await this.ctx.llm.chat(
        role.spec,
        { sampleKey: this.ctx.variant, messages: [{ role: 'user', content: prompt }], params: role.params },
        { role: 'chronicler', tracer: this.ctx.tracer, variant: this.ctx.variant, fallbacks: role.fallbacks, maxAttempts: role.maxAttempts },
      );
      m.add(r);
      this.record = r.content.trim();
      logLines.push(`[${label}] chronicle (${passages.length} messages): ${this.record}`);
      return true;
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      m.notes.push(`chronicle failed: ${(e as Error).message.slice(0, 200)}`);
      return false;
    }
  }

  private async guarded(pending: ChatMessage[], draft: string, visible: TranscriptEntry[], m: Meter, role: string, logLines: string[], label: string): Promise<string> {
    const g = this.ctx.config.role('guard');
    const prompt = this.ctx.prompts.render('guard.knowledge', {
      player: this.playerName,
      secrets: secretsOf(this.scn),
      story: renderTranscript(visible.slice(-10)),
      passage: draft,
    }).text;
    let verdict: z.infer<typeof GuardZ> | undefined;
    try {
      const r = await this.ctx.llm.chatJSON(
        g.spec,
        { noCache: true, sampleKey: this.ctx.variant, messages: [{ role: 'user', content: prompt }], params: g.params },
        GuardZ,
        { role: 'guard', tracer: this.ctx.tracer, variant: this.ctx.variant, fallbacks: g.fallbacks, schemaName: 'guard', refusal: g.refusal },
      );
      m.add({ usage: r.usage, costUsd: r.result.costUsd }, r.calls);
      verdict = r.data;
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      m.notes.push(`guard failed: ${(e as Error).message.slice(0, 200)}`);
      return draft;
    }
    if (verdict.ok || !verdict.problems?.length) return draft;
    const problems = verdict.problems.map((p) => `- "${p.quote}" — ${p.why}`).join('\n');
    m.notes.push(`guard: ${verdict.problems.length} problem(s), rewriting`);
    logLines.push(`[${label}] guard flagged:\n${problems}`);
    const note = `[Editor, out of character] Your last passage has continuity problems:\n${problems}\n${verdict.fix ?? ''}\nRewrite the whole passage, keeping everything else as it was (events, dialogue, length, style), changing only what fixes these problems. Output only the new passage.`;
    try {
      const r = await this.call(`${role}:rewrite`, [...pending, { role: 'assistant', content: draft }, { role: 'user', content: note }], m, { rewrite: true }, false);
      this.ctx.onDelta?.({ reset: true });
      this.ctx.onDelta?.({ content: r.content });
      return r.content;
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      m.notes.push(`rewrite failed: ${(e as Error).message.slice(0, 200)}`);
      return draft;
    }
  }

  async probe(probe: Probe, stepId: string): Promise<ProbeOutput> {
    const m = new Meter();
    const question = this.ctx.prompts.render('baseline.probe', { player: this.playerName, char: charName(this.scn, probe.char), question: probe.question }).text;
    // With long-game memory a probe reads the chat as the next turn would (one view per turn: probes may run in parallel).
    let fork: ChatMessage[] = [...this.history, { role: 'user', content: question }];
    if (this.opts.memory && this.turn >= this.opts.memory.from) {
      if (this.probeView?.turn !== this.turn) this.probeView = { turn: this.turn, view: this.remembered(m, [], probe.id) };
      const v = await this.probeView.view;
      fork = [...v.history, { role: 'user', content: v.block ? `${v.block}\n\n${question}` : question }];
    }
    let answer = '';
    let error: string | undefined;
    try {
      const r = await this.call('baseline:probe', fork, m, { probe: probe.id }, false);
      answer = this.opts.plan ? splitPlan(r.content).text : r.content;
      if (this.opts.guard) answer = await this.guarded(fork, answer, [...this.entries], m, 'baseline:probe', [], probe.id);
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
registerEngine('baseline-plan', 'Reference GM card + private plan before each reply (knowledge, goals, next beat), stripped from the text', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true }));
registerEngine('baseline-plan-guard', 'Reference GM card + private plan + knowledge guard', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, guard: true }));
registerEngine('baseline-plan-state', 'Reference GM + private plan + state scribe (rules keep positions and items; the GM sees them each turn)', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, state: 'rules' }));
registerEngine('baseline-plan-scene', 'Reference GM + private plan + state ledger shown as the player perceives it (plus where the others are)', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, state: 'ledger', stateView: 'perceived' }));
// Style experiments against AI tics (docs/research/prose-tics.md); all at the owner's preferred length.
const styled = (name: string, style: string[]) =>
  registerEngine(name, `Reference GM + private plan + style: ${style.join(' + ')}`, (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, style, name }));
styled('baseline-plan-len', ['length']);
styled('baseline-plan-style', ['length', 'plain']);
styled('baseline-plan-avoid', ['length', 'plain', 'avoid']);
styled('baseline-plan-ex', ['length', 'plain', 'examples']);
// The default GM of ADR-0009: plan with open promises and a chosen size, the style brief, the full chat.
registerEngine('gm', 'Default GM (ADR-0009): private plan with open promises and reply size, style brief, full history', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['size', 'plain'], name: 'gm' }));
registerEngine('gm-fixed', 'Default GM with a fixed reply size (150-200 words) instead of the chosen one', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['length', 'plain'], name: 'gm-fixed' }));
registerEngine('gm-sized', 'Default GM whose reply size is decided before each turn by a small call (short / medium / long)', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['plain'], sizer: OWNER_SIZES, name: 'gm-sized' }));
registerEngine('gm-noplan', 'Like gm-fixed, but the points of the plan are to be considered silently, without a written plan', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['length', 'plain'], writePlan: false, name: 'gm-noplan' }));
// The current default GM (what `npm run play` uses): gm-sized with silent consideration instead of a written plan (plan2).
// Play with long games: once the chat outgrows ~32k tokens the GM reads the recent part and searches the rest (docs/research/agent-gm.md, recall).
registerEngine('gm-v2-recall', 'gm-v2 for long games: past ~45k tokens the GM reads the most recent ~32k and searches the older chat word for word with the recall tool', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['plain'], sizer: OWNER_SIZES, writePlan: false, memory: { from: 1, window: 32000, recall: true }, name: 'gm-v2-recall' }));
// M1 (docs/research/ignorance.md): the GM reads only what the people in the scene could perceive of the player's turn.
const GM_V2 = { card: 'gm' as const, plan: true, main: 'baseline.main-gm', style: ['plain'], sizer: OWNER_SIZES, writePlan: false };
registerEngine('gm-v2-quotes', 'gm-v2; single-quoted thoughts next to double-quoted speech are cut from what the GM reads (program only)', (s, ctx) => new BaselineEngine(s, ctx, { ...GM_V2, heard: 'quotes', name: 'gm-v2-quotes' }));
registerEngine('gm-v2-heard', 'gm-v2; the turn desk labels the private parts of the player\'s turn and the program cuts them from what the GM reads', (s, ctx) => new BaselineEngine(s, ctx, { ...GM_V2, heard: 'remove', name: 'gm-v2-heard' }));
registerEngine('gm-v2-fence', 'gm-v2; the private parts of the player\'s turn are moved into a block marked as perceived by nobody', (s, ctx) => new BaselineEngine(s, ctx, { ...GM_V2, heard: 'fence', name: 'gm-v2-fence' }));
registerEngine('gm-v2-canon', 'gm-v2 with first-contact canon (M2): things the player names aloud or shows are settled once per branch and the GM gets a note while they are in play', (s, ctx) => new BaselineEngine(s, ctx, { ...GM_V2, canon: { footnote: 'log' }, name: 'gm-v2-canon' }));
registerEngine('gm-v2-hc', 'gm-v2-heard plus first-contact canon (M1 + M2)', (s, ctx) => new BaselineEngine(s, ctx, { ...GM_V2, heard: 'remove', canon: { footnote: 'log' }, name: 'gm-v2-hc' }));
registerEngine('gm-v2', 'Current default GM: silent consideration of the plan points (no written plan), open promises, reply size decided per turn, style brief', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['plain'], sizer: OWNER_SIZES, writePlan: false, name: 'gm-v2' }));
// Agent GM (the owner's idea, docs/research/agent-gm.md): gm-v2 plus characters as tools the GM consults.
registerEngine('gm-agent-force', 'gm-agent, but every turn starts with ask_character: tests whether leaks drop when the character is always consulted', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['plain'], sizer: OWNER_SIZES, writePlan: false, agent: { maxRounds: 3, force: true }, name: 'gm-agent-force' }));
registerEngine('gm-agent', 'gm-v2 + agent tools: the GM consults characters as separate, isolated people (ask_character) and may set their memories (note_memory); it keeps the final say', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['plain'], sizer: OWNER_SIZES, writePlan: false, agent: { maxRounds: 3 }, name: 'gm-agent' }));
registerEngine('gm-nopromise', 'Default GM without the open-promises line in the plan', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['size', 'plain'], promises: false, name: 'gm-nopromise' }));
// Promises at a long horizon: the plan prompt with the open-promises line from the scenario's branch turn.
registerEngine('baseline-plan-promises', 'baseline-plan; from the branch turn the plan also lists open promises and appointments that come due', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, main: 'baseline.main-gm', name: 'baseline-plan-promises', promptFrom: s.session?.branchAt ?? 1 }));
// Talkative NPCs and played ignorance (owner's eval1/eval2 notes), on top of the style brief.
styled('baseline-plan-reserve', ['length', 'plain', 'reserve']);

// Long-game memory (scenario session.branchAt: the turn the policy starts; earlier turns replay the plain engine).
const memoryFrom = (s: Scenario) => s.session?.branchAt ?? 1;
registerEngine('baseline-plan-win', 'Reference GM + private plan; from the branch turn reads only the most recent ~8k tokens of the chat', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, memory: { from: memoryFrom(s), window: 8000 } }));
registerEngine('baseline-plan-recall', 'Like baseline-plan-win (only the most recent ~8k tokens from the branch turn), plus a recall tool that searches the hidden older chat word for word', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, name: 'baseline-plan-recall', memory: { from: memoryFrom(s), window: 8000, recall: true } }));
registerEngine('baseline-plan-sum', 'Reference GM + private plan; from the branch turn reads the most recent ~8k tokens plus a chronicler\'s record of everything before', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, memory: { from: memoryFrom(s), window: 8000, summary: 'dropped' } }));
registerEngine('baseline-plan-sumr', 'Like baseline-plan-sum, but the chronicler folds the older chat in ~3k-token chunks, as a rolling summary does', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, name: 'baseline-plan-sumr', memory: { from: memoryFrom(s), window: 8000, summary: 'dropped', rolling: 3000 } }));
registerEngine('baseline-plan-recap', 'Reference GM + private plan; from the branch turn reads the full chat plus a chronicler\'s record of all but its last ~8k tokens, next to the current turn', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, memory: { from: memoryFrom(s), window: 8000, summary: 'recap' } }));
registerEngine('baseline-plan-ledger', 'Reference GM + private plan + state ledger (records positions and items as the GM wrote them; the GM sees them each turn)', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', plan: true, state: 'ledger' }));
registerEngine('baseline-guard', 'Reference GM card + knowledge guard: a check after each passage, one rewrite on a leak', (s, ctx) => new BaselineEngine(s, ctx, { card: 'gm', guard: true }));
registerEngine('baseline-lore', 'Reference: one model, Risu-style card with characters and secrets in a keyword lorebook', (s, ctx) => new BaselineEngine(s, ctx, { card: 'lore' }));
