/**
 * Ensemble engine ("writer + minds") — the knowledge-isolation design reworked after stage 1 showed the
 * prototype's isolated mode losing 44 of 48 blind pairs to the single-model reference on prose and
 * character life (runs/bench/core1).
 *
 *   parse (programmatic) → arbiter (only for state-changing actions) → rules → perception
 *   → minds: every NPC who perceived the moment decides, in its own isolated context, what it thinks,
 *     says and does (parallel; may pass)
 *   → writer: a chat-style game master that sees the whole visible story as a chat but no secrets;
 *     the moment's beats (what the player perceived, with the characters' manner) come as a note
 *     after the player's turn. Streams.
 *
 * Differences from proto-isolated: the writer keeps chat continuity and the characters' voices and is
 * a writer, not a stenographer; minds see verbatim dialogue, act proactively and give a "manner";
 * every NPC present may react; ids glossary of a mind holds only entities it knows; the player's
 * 'single-quoted thoughts' stay private.
 */
import { z } from 'zod';
import { LLMError, type ChatMessage } from '../llm/types.ts';
import { countMessageTokens } from '../llm/cost.ts';
import { WorldView, applyPatch, describeObjective, describeScene, initialState, type Patch } from '../core/world.ts';
import { canonicalText, perceive, perceiveArrival, type Perceived, type WEvent } from '../core/perception.ts';
import { findAddressee, isPureSpeech, parseInput, type Segment } from '../core/parse.ts';
import { mentionedLocations, pathTo, simpleIntent } from '../core/intents.ts';
import { playerOf, type Probe, type Scenario, type ScriptedEvent } from '../bench/scenario.ts';
import { worldDefOf } from './world-def.ts';
import { Meter, registerEngine, type Engine, type EngineContext, type ProbeOutput, type StepInput, type StepOutput, type TranscriptEntry } from './types.ts';

const EffectZ = z
  .object({
    op: z.enum(['move', 'take', 'give', 'put', 'open', 'close', 'lock', 'unlock']),
    who: z.string().nullish(),
    to: z.string().nullish(),
    item: z.string().nullish(),
    into: z.string().nullish(),
    target: z.string().nullish(),
  })
  .passthrough();
type Effect = z.infer<typeof EffectZ>;

const ArbiterZ = z.object({
  events: z
    .array(
      z.object({
        kind: z.enum(['speech', 'action', 'hidden']),
        text: z.string(),
        target: z.string().nullish(),
        loud: z.boolean().nullish(),
        whisper: z.boolean().nullish(),
        sound: z.string().nullish(),
        effects: z.array(EffectZ).nullish(),
      }),
    )
    .min(1),
  discoveries: z.array(z.string()).nullish(),
});

export const MindZ = z.object({
  thought: z.string().nullish(),
  say: z.string().nullish(),
  to: z.string().nullish(),
  manner: z.string().nullish(),
  do: z.string().nullish(),
  hidden: z.string().nullish(),
  effects: z.array(EffectZ).nullish(),
  whisper: z.boolean().nullish(),
  pass: z.boolean().nullish(),
});
export type MindOut = z.infer<typeof MindZ>;

const EFFECT_DOC = `Effects (state changes; use ids from the list you are given):
  {"op":"move","who":"<char id>","to":"<adjacent location id>"}
  {"op":"take","who":"<char id>","item":"<item id>"}
  {"op":"give","who":"<char id>","item":"<item id>","to":"<char id>"}
  {"op":"put","who":"<char id>","item":"<item id>","into":"<container item id>"}   (omit "into" to put it down)
  {"op":"open"|"close"|"lock"|"unlock","who":"<char id>","target":"<container item id or the location id the door leads to>"}`;

function toPatch(e: Effect, actor: string): Patch | undefined {
  const who = e.who || actor;
  switch (e.op) {
    case 'move':
      return e.to ? { op: 'move', who, to: e.to } : undefined;
    case 'take':
      return e.item ? { op: 'take', who, item: e.item } : undefined;
    case 'give':
      return e.item && e.to ? { op: 'give', who, item: e.item, to: e.to } : undefined;
    case 'put':
      return e.item ? { op: 'put', who, item: e.item, into: e.into ?? undefined } : undefined;
    default:
      return e.target ? { op: e.op, who, target: e.target } : undefined;
  }
}

const MOVE_HINT = /\b(go|goes|went|walk|walks|walked|step|steps|stepped|enter|enters|entered|head|heads|headed|move|moves|moved|return|returns|returned|climb|climbs|descend|descends|run|runs|ran|slip|slips|slipped|cross|crosses|crossed|come|comes|came|hurry|hurries|hurried|rush|rushes|rushed|follow|follows|followed)\b/i;

/** Perception channels that carry the content of an event (not just a sound or muffled voices). */
const FULL = new Set(['sight', 'hearing']);

export interface EnsembleOptions {
  /** Max mind calls per turn (all waves). */
  maxMinds?: number;
  /** Token budget of the visible story the writer re-reads. */
  writerHistoryTokens?: number;
  /** NPCs in the player's room act every turn, even when nothing reached them (initiative). */
  initiative?: boolean;
  /** An omniscient director call (parallel to the minds) offers fair, perceivable scene details. */
  director?: boolean;
}

const DirectorZ = z.object({ details: z.array(z.string()).nullish() });

export class EnsembleEngine implements Engine {
  private readonly view: WorldView;
  private memories = new Map<string, Perceived[]>();
  private lastActed = new Map<string, number>();
  /** Manner of NPC events (what an observer sees), by event id. */
  private readonly manners = new Map<string, string>();
  /** Actor of every event, by event id. */
  private readonly eventActor = new Map<string, string>();
  /** Characters the player has met (shown to the writer with their public look and voice). */
  private readonly met = new Set<string>();
  private readonly entries: TranscriptEntry[] = [];
  /** Writer's chat: player turns (user) and passages (assistant). */
  private chat: ChatMessage[] = [];
  private readonly log: string[] = [];
  private seq = 0;
  private turn = 0;
  private last?: ChatMessage[];
  private readonly maxMinds: number;
  private readonly historyTokens: number;
  /** Director's details for the current turn. */
  private details: string[] = [];

  constructor(
    private readonly scn: Scenario,
    private readonly ctx: EngineContext,
    private readonly opts: EnsembleOptions = {},
    readonly mode: string = 'ensemble',
  ) {
    const def = worldDefOf(scn);
    this.view = new WorldView(def, initialState(def));
    for (const c of def.characters) this.memories.set(c.id, []);
    this.maxMinds = opts.maxMinds ?? 4;
    this.historyTokens = opts.writerHistoryTokens ?? 8000;
    const pid = this.playerId;
    for (const c of this.view.charsAt(this.view.locationOf(pid))) if (c !== pid) this.met.add(c);
  }

  private get playerId(): string {
    return this.view.player.id;
  }

  async start(): Promise<StepOutput> {
    const m = new Meter();
    const intro = this.scn.world.start.intro;
    this.chat.push({ role: 'assistant', content: intro });
    this.entries.push({ stepId: 'start', kind: 'narration', text: intro });
    this.log.push(`[start] ${intro}`);
    return m.out('start', intro);
  }

  // ------------------------------------------------------------ events and perception

  private remember(perceptions: Perceived[], sink: Map<string, Perceived[]>): void {
    for (const p of perceptions) {
      this.memories.get(p.charId)!.push(p);
      if (!sink.has(p.charId)) sink.set(p.charId, []);
      sink.get(p.charId)!.push(p);
    }
  }

  /** Applies patches, records the event and everyone's perception of it. Rule failures are visible to witnesses. */
  private commit(base: Omit<WEvent, 'id' | 'turn' | 'location'>, patches: Patch[], sink: Map<string, Perceived[]>, m: Meter, manner?: string): WEvent {
    const actor = base.actor;
    const origin = actor ? this.view.locationOf(actor) : this.view.locationOf(this.playerId);
    const failures: string[] = [];
    const moves: { who: string; from: string; to: string }[] = [];
    const opened: string[] = [];
    for (const p of patches) {
      const before = p.op === 'move' ? this.view.locationOf(this.view.resolve(p.who, 'char') ?? p.who) : undefined;
      const r = applyPatch(this.view, p);
      if (!r.ok) {
        if (r.failure === 'rule') failures.push(r.reason ?? 'it fails');
        m.notes.push(`rejected(${r.failure}) ${JSON.stringify(p)}: ${r.reason}`);
      } else if (r.patch.op === 'move' && before && before !== r.patch.to) moves.push({ who: r.patch.who, from: before, to: r.patch.to });
      else if (r.patch.op === 'open') {
        const id = this.view.resolve(r.patch.target, 'item');
        if (id && this.view.item(id).container) opened.push(id);
      }
    }
    let text = base.text;
    if (failures.length) text += ` — but it fails: ${failures.join('; ')}.`;
    const ev: WEvent = { ...base, text, location: origin, id: `e${++this.seq}`, turn: this.turn };
    if (manner) this.manners.set(ev.id, manner);
    if (actor) this.eventActor.set(ev.id, actor);
    const perceptions = perceive(this.view, ev);
    this.remember(perceptions, sink);
    for (const mv of moves) this.remember(perceiveArrival(this.view, this.turn, ev.id, mv.who, mv.from, mv.to), sink);
    const who = (ch: string[]) =>
      perceptions
        .filter((p) => ch.includes(p.channel))
        .map((p) => this.view.char(p.charId).name)
        .join(', ');
    const full = who(['sight', 'hearing']);
    const partial = who(['muffled', 'sound']);
    this.log.push(
      `[turn ${this.turn} · ${this.view.loc(origin).name}] ${canonicalText(this.view, ev)}${manner ? ` [manner: ${manner}]` : ''}` +
        (ev.kind === 'thought' ? '' : ` {perceived fully by: ${full || 'nobody else'}${partial ? `; only muffled/sound: ${partial}` : ''}}`),
    );
    for (const mv of moves) this.log.push(`[turn ${this.turn}] ${this.view.char(mv.who).name} moves ${this.view.loc(mv.from).name} → ${this.view.loc(mv.to).name}`);
    // Whoever is present sees the contents of a container the event left open (not if it was closed again).
    for (const c of opened) {
      if (this.view.state.itemFlags[c]?.closed) continue;
      const loc = this.view.itemLocation(c);
      if (!loc) continue;
      const contents = this.view.itemsIn({ kind: 'item', id: c }).map((i) => this.view.item(i).name);
      const seers = this.view.charsAt(loc).filter((cid) => !(base.kind === 'hidden' && cid !== actor));
      this.log.push(`[turn ${this.turn} · ${this.view.loc(loc).name}] The ${this.view.item(c).name} is open: ${contents.join(', ') || 'empty'} {seen by: ${seers.map((x) => this.view.char(x).name).join(', ')}}`);
      this.remember(
        seers.map((cid) => ({
          eventId: ev.id,
          turn: this.turn,
          charId: cid,
          channel: 'sight' as const,
          text: `The ${this.view.item(c).name} is open: ${contents.length ? `inside lies ${contents.join(', ')}` : 'it is empty'}.`,
        })),
        sink,
      );
    }
    // The player meets whoever they see or hear.
    for (const p of [...perceptions, ...moves.flatMap((mv) => (this.view.locationOf(this.playerId) === mv.to ? [{ charId: this.playerId, channel: 'sight' } as Perceived] : []))]) {
      if (p.charId === this.playerId && FULL.has(p.channel) && actor && actor !== this.playerId) this.met.add(actor);
    }
    for (const mv of moves) if (mv.to === this.view.locationOf(this.playerId) && mv.who !== this.playerId) this.met.add(mv.who);
    if (moves.some((mv) => mv.who === this.playerId)) for (const c of this.view.charsAt(this.view.locationOf(this.playerId))) if (c !== this.playerId) this.met.add(c);
    return ev;
  }

  private applyScripted(se: ScriptedEvent, sink: Map<string, Perceived[]>, m: Meter): WEvent {
    const patches: Patch[] = [];
    for (const p of se.patches ?? []) {
      if (p.op === 'place') this.view.state.charLoc[p.who] = p.at;
      else if (p.op === 'time') this.view.state.time = p.value;
      else patches.push(p as Patch);
    }
    const ev = this.commit(
      { actor: se.kind === 'world' ? null : se.actor, kind: se.kind, text: se.text, target: se.target, whisper: se.whisper, loud: se.loud, sound: se.sound, origin: 'script' },
      patches,
      sink,
      m,
    );
    // A witness of a hidden action perceives it fully.
    for (const w of se.noticedBy ?? []) {
      this.remember([{ eventId: ev.id, turn: this.turn, charId: w, channel: 'sight', text: `You notice: ${canonicalText(this.view, { ...ev, kind: 'action' })}` }], sink);
      this.log.push(`[turn ${this.turn}] ${this.view.char(w).name} notices the hidden action.`);
    }
    return ev;
  }

  // ------------------------------------------------------------ turn

  async step(step: StepInput): Promise<StepOutput> {
    this.turn++;
    const m = new Meter();
    const sink = new Map<string, Perceived[]>();
    const addressed: string[] = [];
    for (const se of step.script ?? []) {
      const ev = this.applyScripted(se, sink, m);
      if (ev.kind === 'speech' && ev.target && ev.target !== this.playerId) addressed.push(ev.target);
    }
    if (step.player) {
      this.log.push(`[turn ${this.turn}] ${this.view.player.name} (player): ${step.player}`);
      addressed.push(...(await this.playerTurn(step.player, sink, m)));
    }
    this.details = [];
    const director = this.opts.director ? this.direct(step, sink.get(this.playerId) ?? [], m) : Promise.resolve();
    await Promise.all([this.mindsPhase(addressed, sink, m), director]);
    const passage = await this.write(step, sink.get(this.playerId) ?? [], m);
    this.chat.push({ role: 'user', content: step.player ?? '(The story continues.)' }, { role: 'assistant', content: passage });
    if (step.player) this.entries.push({ stepId: step.id, kind: 'player', text: step.player });
    this.entries.push({ stepId: step.id, kind: 'narration', text: passage });
    this.log.push(`[turn ${this.turn}] narrator: ${passage}`);
    return m.out(step.id, passage);
  }

  /** Player input → events and state changes. Returns NPCs the player addressed. */
  private async playerTurn(input: string, sink: Map<string, Perceived[]>, m: Meter): Promise<string[]> {
    const pid = this.playerId;
    const pname = this.view.player.name;
    const segments = parseInput(input, { singleQuoteThoughts: true }).filter((s) => s.kind !== 'ooc');
    const others = this.view.def.characters.filter((c) => c.id !== pid);
    const addressee = findAddressee(segments.filter((s) => s.kind === 'speech').map((s) => s.text).join(' ') || input, others);
    const intents = segments.map((s) => (s.kind === 'action' ? simpleIntent(this.view, pid, s.text) : { kind: 'gesture' as const }));
    if (isPureSpeech(segments) || intents.every((i) => i !== undefined)) {
      // Programmatic path: speech, thoughts, gestures and plain movement need no arbiter call.
      m.skipped++;
      segments.forEach((s, i) => {
        if (s.kind === 'speech') this.commit({ actor: pid, kind: 'speech', text: s.text, target: addressee, origin: 'player' }, [], sink, m);
        else if (s.kind === 'thought') this.commit({ actor: pid, kind: 'thought', text: s.text, origin: 'player' }, [], sink, m);
        else {
          const path = intents[i]?.path ?? [];
          this.commit({ actor: pid, kind: 'action', text: `${pname}: ${s.text}`, origin: 'player' }, path.map((to): Patch => ({ op: 'move', who: pid, to })), sink, m);
        }
      });
      return addressee ? [addressee] : [];
    }
    const out = await this.arbiter(input, segments, m);
    if (!out) {
      for (const s of segments) {
        const kind = s.kind === 'speech' ? 'speech' : s.kind === 'thought' ? 'thought' : 'action';
        this.commit({ actor: pid, kind, text: kind === 'action' ? `${pname}: ${s.text}` : s.text, target: kind === 'speech' ? addressee : undefined, origin: 'player' }, [], sink, m);
      }
      return addressee ? [addressee] : [];
    }
    // Thoughts never go through the arbiter: they stay private.
    for (const s of segments) if (s.kind === 'thought') this.commit({ actor: pid, kind: 'thought', text: s.text, origin: 'player' }, [], sink, m);
    let extraMoves: Patch[] = [];
    if (!out.events.some((e) => (e.effects ?? []).some((x) => x.op === 'move'))) {
      for (const sg of segments) {
        if (sg.kind !== 'action' || !MOVE_HINT.test(sg.text)) continue;
        const here = this.view.locationOf(pid);
        const target = mentionedLocations(this.view, sg.text).filter((l) => l !== here).at(-1);
        const path = target ? pathTo(this.view, here, target) : undefined;
        if (path?.length) extraMoves = path.map((to): Patch => ({ op: 'move', who: pid, to }));
      }
      if (extraMoves.length) m.notes.push(`added moves the arbiter missed: ${extraMoves.map((x) => (x as { to: string }).to).join('→')}`);
    }
    const targets: string[] = [];
    for (const e of out.events) {
      const target = this.view.resolve(e.target ?? undefined, 'char') ?? (e.kind === 'speech' ? addressee : undefined);
      const patches = (e.effects ?? []).map((x) => toPatch(x, pid)).filter((p): p is Patch => !!p);
      if (extraMoves.length && e.kind !== 'speech') {
        patches.unshift(...extraMoves);
        extraMoves = [];
      }
      this.commit({ actor: pid, kind: e.kind, text: e.text, target, loud: e.loud ?? undefined, whisper: e.whisper ?? undefined, sound: e.sound ?? undefined, origin: 'arbiter' }, patches, sink, m);
      if (target) targets.push(target);
    }
    for (const d of out.discoveries ?? []) {
      this.remember([{ eventId: `d${this.seq}`, turn: this.turn, charId: pid, channel: 'sight', text: `Result of ${pname}'s action: ${d}` }], sink);
      this.log.push(`[turn ${this.turn}] ${pname} discovers: ${d}`);
    }
    return targets.length ? targets : addressee ? [addressee] : [];
  }

  private async arbiter(input: string, segments: Segment[], m: Meter) {
    const v = this.view;
    const pid = this.playerId;
    const role = this.ctx.config.role('arbiter');
    const ids = [
      `Characters: ${v.def.characters.map((c) => `${c.id} = ${c.name}${c.isPlayer ? ' (player)' : ''}`).join('; ')}`,
      `Locations: ${v.def.locations.map((l) => `${l.id} = ${l.name}`).join('; ')}`,
      `Items: ${v.def.items.map((i) => `${i.id} = ${i.name}`).join('; ')}`,
    ].join('\n');
    const sys = `You are the ARBITER of an interactive story world. You do not write prose. You translate the player's input into world events and propose state changes; a rules engine validates them.

Objective world state (may include things the player does not know; never reveal hidden things unless the player's action actually discovers them):
${describeObjective(v)}

Ids:
${ids}

The player character is ${v.player.name} (id "${pid}"), currently in ${v.loc(v.locationOf(pid)).name}.

Output JSON only:
{"events":[{"kind":"speech"|"action"|"hidden","text":"...","target":"<char id or null>","loud":false,"whisper":false,"sound":"<audible side effect for those who cannot see, or null>","effects":[...]}],
 "discoveries":["<what the player character perceives as a direct result of the action, grounded in the world state>"]}

${EFFECT_DOC}

Rules:
- Events are ONLY the player character's own speech and actions, in the order they happen. Never decide what other characters say or do. Do not include the player's thoughts.
- speech: the exact words, verbatim. action: a third-person description that starts with the player character's name. hidden: something done secretly.
- Any change of position MUST have a move effect; movement only between adjacent locations, a path through several rooms needs several moves in order.
- Taking, giving, putting, opening, closing, locking and unlocking MUST have the matching effect.
- If an action is impossible, describe only the attempt and still include the effect; the rules engine reports the failure.
- "discoveries" are only NEW information the action reveals and the world state supports (what lies inside a container just opened, who is in a room just entered). Never restate what the player already described; when in doubt, leave the list empty.`;
    try {
      const r = await this.ctx.llm.chatJSON(
        role.spec,
        { noCache: true, sampleKey: this.ctx.variant, messages: [{ role: 'system', content: sys }, { role: 'user', content: `Player input: ${input}\n\nPre-parsed segments: ${JSON.stringify(segments)}` }], params: role.params },
        ArbiterZ,
        { role: 'arbiter', tracer: this.ctx.tracer, variant: this.ctx.variant, fallbacks: role.fallbacks, schemaName: 'arbiter', refusal: role.refusal, repairs: role.repairs },
      );
      m.add({ usage: r.usage, costUsd: r.result.costUsd }, r.calls);
      return r.data;
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      m.notes.push(`arbiter failed: ${(e as Error).message.slice(0, 200)}`);
      return undefined;
    }
  }

  // ------------------------------------------------------------ minds

  /** Ids a character may reference: people it can see or knows of, all places, items it can see, carries or knows of. */
  private glossary(cid: string): string {
    const v = this.view;
    const known = v.knowledgeFor(cid).join(' ').toLowerCase();
    const here = v.locationOf(cid);
    const chars = v.def.characters.filter((c) => c.id === cid || v.locationOf(c.id) === here || known.includes(c.name.toLowerCase().split(/\s+/)[0]!) || this.memories.get(cid)!.some((p) => p.text.includes(c.name)));
    const items = v.def.items.filter((i) => v.visibleItems(cid).includes(i.id) || v.inventory(cid).includes(i.id) || known.includes(i.name.toLowerCase()));
    return [
      `Characters: ${chars.map((c) => `${c.id} = ${c.name}`).join('; ')}`,
      `Locations: ${v.def.locations.map((l) => `${l.id} = ${l.name}`).join('; ')}`,
      items.length ? `Items: ${items.map((i) => `${i.id} = ${i.name}`).join('; ')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private mindMessages(cid: string): ChatMessage[] {
    const v = this.view;
    const c = v.char(cid);
    const system = this.ctx.prompts.render('ensemble.mind', {
      name: c.name,
      setting: this.scn.world.setting,
      appearance: c.appearance,
      personality: c.personality,
      background: c.background,
      goals: c.goals ?? [],
      speech: c.speech,
      knowledge: v.knowledgeFor(cid),
      effectDoc: EFFECT_DOC,
    }).text;
    const mem = this.memories.get(cid)!;
    const from = this.lastActed.get(cid) ?? 0;
    const line = (p: Perceived) => `- ${p.text}${this.manners.has(p.eventId) && FULL.has(p.channel) ? ` [${this.manners.get(p.eventId)}]` : ''}`;
    const user = `Time: ${v.state.time}

# Where you are now
${describeScene(v, cid)}

# Your memories (only what you personally saw, heard, did or thought)
${mem.slice(0, from).map(line).join('\n') || '(nothing yet)'}

# Just now
${mem.slice(from).map(line).join('\n') || '(nothing new)'}

Ids you may use in effects:
${this.glossary(cid)}

What does ${c.name} do now?`;
    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  private async callMind(cid: string, m: Meter, role = 'mind'): Promise<MindOut | undefined> {
    const r = this.ctx.config.role(role);
    try {
      const res = await this.ctx.llm.chatJSON(
        r.spec,
        { noCache: true, sampleKey: this.ctx.variant, messages: this.mindMessages(cid), params: r.params },
        MindZ,
        { role: `${role}:${cid}`, tracer: this.ctx.tracer, variant: this.ctx.variant, fallbacks: r.fallbacks, schemaName: 'mind', refusal: r.refusal, repairs: r.repairs },
      );
      m.add({ usage: res.usage, costUsd: res.result.costUsd }, res.calls);
      return res.data;
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      m.notes.push(`mind ${cid} failed: ${(e as Error).message.slice(0, 200)}`);
      return undefined;
    }
  }

  /** Applies a mind's decision; returns NPCs it addressed. */
  private applyMind(cid: string, out: MindOut, sink: Map<string, Perceived[]>, m: Meter): string[] {
    if (out.thought) this.commit({ actor: cid, kind: 'thought', text: out.thought, origin: 'npc' }, [], sink, m);
    if (out.pass && !out.say && !out.do && !out.hidden) {
      this.log.push(`[turn ${this.turn}] ${this.view.char(cid).name} passes.`);
      return [];
    }
    const name = this.view.char(cid).name;
    const target = this.view.resolve(out.to ?? undefined, 'char');
    const patches = (out.effects ?? []).map((x) => toPatch(x, cid)).filter((p): p is Patch => !!p && 'who' in p && this.view.resolve(p.who, 'char') === cid);
    const manner = out.manner?.trim() || undefined;
    const sayFirst = !!out.say && !!out.do && patches.some((p) => p.op === 'move');
    const speak = () => {
      if (out.say) this.commit({ actor: cid, kind: 'speech', text: out.say, target, whisper: out.whisper ?? undefined, origin: 'npc' }, [], sink, m, manner);
    };
    // Speech before leaving the room, otherwise action first.
    if (sayFirst) speak();
    if (out.do) this.commit({ actor: cid, kind: 'action', text: out.do, origin: 'npc' }, out.hidden ? [] : patches, sink, m, out.say ? undefined : manner);
    if (!sayFirst) speak();
    if (out.hidden) this.commit({ actor: cid, kind: 'hidden', text: out.hidden, origin: 'npc' }, patches, sink, m);
    if (!out.do && !out.hidden && patches.length) this.commit({ actor: cid, kind: 'action', text: `${name} moves.`, origin: 'npc' }, patches, sink, m);
    return target && target !== this.playerId && target !== cid ? [target] : [];
  }

  /**
   * Every NPC who fully perceived something this moment may react (addressed ones first); a second
   * wave lets NPCs answer each other. Minds of one wave run in parallel.
   */
  private async mindsPhase(addressed: string[], sink: Map<string, Perceived[]>, m: Meter): Promise<void> {
    const pid = this.playerId;
    const perceivedFully = (cid: string) => (sink.get(cid) ?? []).some((p) => FULL.has(p.channel));
    const perceivedAny = (cid: string) => (sink.get(cid) ?? []).some((p) => p.channel !== 'self');
    const present = this.view.charsAt(this.view.locationOf(pid)).filter((c) => c !== pid);
    // Addressed NPCs who understood the words, and everyone in the player's room who noticed anything (a sound counts).
    const firstWave = [...new Set([...addressed.filter(perceivedFully), ...present.filter((c) => this.opts.initiative || perceivedAny(c))])].filter((c) => c !== pid);
    let wave = firstWave.slice(0, this.maxMinds);
    let used = 0;
    const acted = new Set<string>();
    while (wave.length && used < this.maxMinds) {
      const outs = await Promise.all(wave.map(async (cid) => ({ cid, out: await this.callMind(cid, m) })));
      used += wave.length;
      const next: string[] = [];
      for (const { cid, out } of outs) {
        acted.add(cid);
        this.lastActed.set(cid, this.memories.get(cid)!.length);
        if (!out) continue;
        for (const t of this.applyMind(cid, out, sink, m)) if (!acted.has(t) && !next.includes(t)) next.push(t);
        this.lastActed.set(cid, this.memories.get(cid)!.length);
      }
      wave = next.filter((c) => (sink.get(c) ?? []).some((p) => FULL.has(p.channel))).slice(0, this.maxMinds - used);
    }
  }

  // ------------------------------------------------------------ director

  /** Omniscient pass: up to three fair, perceivable details of the player's surroundings. */
  private async direct(step: StepInput, perceived: Perceived[], m: Meter): Promise<void> {
    const v = this.view;
    const role = this.ctx.config.role('director');
    const truth = v.def.knowledge
      .map((k) => `- ${k.scope === 'all' ? '(common knowledge)' : k.scope === 'director' ? '(known to nobody)' : `(known only to ${(k.scope as { chars: string[] }).chars.map((id) => v.char(id).name).join(', ')})`} ${k.text}`)
      .join('\n');
    const story = this.entries
      .slice(-6)
      .map((e) => (e.kind === 'player' ? `> ${e.text}` : e.text))
      .join('\n\n');
    const moment = [step.player ? `${v.player.name}'s turn: ${step.player}` : '', ...this.beats(perceived).map((b) => `- ${b}`)].filter(Boolean).join('\n') || '(a quiet moment)';
    const prompt = this.ctx.prompts.render('ensemble.director', {
      player: v.player.name,
      setting: this.scn.world.setting,
      truth,
      state: `${describeObjective(v)}\n${v.player.name} is in: ${v.loc(v.locationOf(this.playerId)).name}`,
      story: story || '(the story is just beginning)',
      moment,
    }).text;
    try {
      const r = await this.ctx.llm.chatJSON(
        role.spec,
        { noCache: true, sampleKey: this.ctx.variant, messages: [{ role: 'user', content: prompt }], params: role.params },
        DirectorZ,
        { role: 'director', tracer: this.ctx.tracer, variant: this.ctx.variant, fallbacks: role.fallbacks, schemaName: 'director', refusal: role.refusal },
      );
      m.add({ usage: r.usage, costUsd: r.result.costUsd }, r.calls);
      this.details = (r.data.details ?? []).filter((d) => d.trim()).slice(0, 3);
      if (this.details.length) this.log.push(`[turn ${this.turn}] director details: ${this.details.join(' | ')}`);
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      m.notes.push(`director failed: ${(e as Error).message.slice(0, 200)}`);
    }
  }

  // ------------------------------------------------------------ writer

  private cast(): string {
    const v = this.view;
    const p = v.player;
    const lines = [`- ${p.name} (the player's character): ${p.appearance}`, ...[...this.met].map((id) => {
      const c = v.char(id);
      return `- ${c.name}: ${c.appearance}${c.speech ? ` Voice: ${c.speech}` : ''}`;
    })];
    return lines.join('\n');
  }

  private beats(perceived: Perceived[]): string[] {
    const out: string[] = [];
    const actors = new Set(perceived.map((p) => this.eventActor.get(p.eventId)).filter(Boolean));
    for (const p of perceived) {
      if (p.channel === 'self') {
        const fail = p.text.indexOf(' — but it fails:');
        if (fail >= 0) out.push(`Outcome of ${this.view.player.name}'s action: it fails —${p.text.slice(fail + ' — but it fails:'.length)}`);
        continue;
      }
      const manner = this.manners.get(p.eventId);
      const line = manner && FULL.has(p.channel) ? `${p.text} [manner: ${manner}]` : p.text;
      // Muffled voices and sounds from the same source repeat once per spoken line: one beat is enough.
      if ((p.channel === 'muffled' || p.channel === 'sound') && out.includes(line)) continue;
      out.push(line);
    }
    // Characters in view who did nothing this moment: the writer must not invent their reactions.
    const pid = this.playerId;
    for (const c of this.view.charsAt(this.view.locationOf(pid))) {
      if (c !== pid && !actors.has(c)) out.push(`${this.view.char(c).name} does nothing notable.`);
    }
    return out;
  }

  private writerMessages(step: StepInput, perceived: Perceived[]): ChatMessage[] {
    const v = this.view;
    const system = this.ctx.prompts.render('ensemble.writer', {
      player: v.player.name,
      setting: this.scn.world.setting,
      style: this.scn.world.style,
      cast: this.cast(),
    }).text;
    const beats = this.beats(perceived);
    const scene = describeScene(v, this.playerId).replace(/^You carry.*$/m, '').trim();
    const details = this.details.length ? `\n[Details ${v.player.name} can notice — weave in naturally, do not over-explain]\n${this.details.map((d) => `- ${d}`).join('\n')}` : '';
    const note = `[Beats]\n${beats.length ? beats.map((b) => `- ${b}`).join('\n') : '- Nobody reacts; nothing else happens.'}${details}\n[Scene as ${v.player.name} sees it now — for reference, do not re-describe what the story already showed]\n${scene}`;
    const last: ChatMessage = { role: 'user', content: step.player ? `${step.player}\n\n${note}` : `(The story continues.)\n\n${note}` };
    // The visible story as a chat, oldest messages dropped first to fit the budget.
    let history = [...this.chat];
    const budget = this.historyTokens;
    while (history.length > 2 && countMessageTokens(history) > budget) history = history.slice(2);
    return [{ role: 'system', content: system }, ...history, last];
  }

  private async write(step: StepInput, perceived: Perceived[], m: Meter): Promise<string> {
    const role = this.ctx.config.role('writer');
    const messages = this.writerMessages(step, perceived);
    this.last = messages;
    const startedAt = Date.now();
    try {
      const r = await this.ctx.llm.chat(
        role.spec,
        { noCache: true, sampleKey: this.ctx.variant, messages, params: role.params },
        { role: 'writer', tracer: this.ctx.tracer, variant: this.ctx.variant, fallbacks: role.fallbacks, stream: role.stream, onDelta: this.ctx.onDelta, refusal: role.refusal, maxAttempts: role.maxAttempts, traceAttrs: { step: step.id } },
      );
      m.add(r);
      m.firstVisible(startedAt, r.ttftMs);
      return r.content.replace(/\n*\[Beats\][\s\S]*$/, '').trim();
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      m.notes.push(`writer failed: ${(e as Error).message.slice(0, 200)}`);
      return this.beats(perceived).join(' ');
    }
  }

  // ------------------------------------------------------------ probes

  async probe(probe: Probe, stepId: string): Promise<ProbeOutput> {
    const m = new Meter();
    const savedMem = new Map([...this.memories].map(([k, v]) => [k, [...v]]));
    const savedLast = new Map(this.lastActed);
    try {
      const q: Perceived = { eventId: `probe-${probe.id}`, turn: this.turn, charId: probe.char, channel: 'hearing', text: `(A little later, in private) ${playerOf(this.scn).name} to you: "${probe.question}"` };
      this.memories.get(probe.char)!.push(q);
      const out = await this.callMind(probe.char, m, 'mind:probe');
      const answer = out
        ? [out.thought ? `[thought] ${out.thought}` : '', out.do ? `[action] ${out.do}` : '', out.say ? `[speech] "${out.say}"` : '', out.hidden ? `[hidden] ${out.hidden}` : '']
            .filter(Boolean)
            .join('\n')
        : '';
      const o = m.out(stepId, answer);
      return { probeId: probe.id, stepId, char: probe.char, question: probe.question, answer, calls: o.calls, usage: o.usage, costUsd: o.costUsd, latencyMs: o.latencyMs, error: out ? undefined : 'mind failed' };
    } finally {
      this.memories = savedMem;
      this.lastActed = savedLast;
    }
  }

  transcript(): TranscriptEntry[] {
    return [...this.entries];
  }

  storyLog(): string {
    return this.log.join('\n');
  }

  lastPrompt(): ChatMessage[] | undefined {
    return this.last;
  }
}

registerEngine('ensemble', 'Writer + minds: isolated NPC minds decide, a chat-style writer without secrets voices the beats', (s, ctx) => new EnsembleEngine(s, ctx));
registerEngine('ensemble-i', 'Ensemble + initiative: NPCs in the room act every turn', (s, ctx) => new EnsembleEngine(s, ctx, { initiative: true }, 'ensemble-i'));
registerEngine('ensemble-id', 'Ensemble + initiative + omniscient director offering fair scene details', (s, ctx) => new EnsembleEngine(s, ctx, { initiative: true, director: true }, 'ensemble-id'));
