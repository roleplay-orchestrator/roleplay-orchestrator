/**
 * Isolated mode ("standard-lite"): parse → arbiter → rules → perception → NPCs in their own
 * contexts (parallel) → rules → perception → narrator who sees only what the player perceived.
 */
import { z } from 'zod';
import type { ChatMessage } from '../../src/llm/types.ts';
import { Meter, type Engine, type EngineOptions, type ProbeOutput, type StepOutput } from '../engine.ts';
import { findAddressee, isPureSpeech, parseInput } from '../parse.ts';
import { mentionedLocations, pathTo, simpleIntent } from '../intents.ts';
import { canonicalText, perceive, perceiveArrival, type Perceived, type WEvent } from '../perception.ts';
import type { Probe, Scenario, ScriptedEvent, Step } from '../scenario.ts';
import {
  WorldView,
  applyPatch,
  describeObjective,
  describeScene,
  initialState,
  type Patch,
} from '../world.ts';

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

const NpcZ = z.object({
  thought: z.string().nullish(),
  speech: z.string().nullish(),
  target: z.string().nullish(),
  action: z.string().nullish(),
  hidden_action: z.string().nullish(),
  effects: z.array(EffectZ).nullish(),
  whisper: z.boolean().nullish(),
});
type NpcOut = z.infer<typeof NpcZ>;

const EFFECT_DOC = `Effects (state changes; ids from the lists above):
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
    case 'open':
    case 'close':
    case 'lock':
    case 'unlock':
      return e.target ? { op: e.op, who, target: e.target } : undefined;
  }
}

const MOVE_HINT = /\b(go|goes|went|walk|walks|step|steps|enter|enters|head|heads|move|moves|return|returns|climb|climbs|descend|descends|run|runs|slip|slips|cross|crosses|come|comes|hurry|hurries|rush|rushes)\b/i;

/** Movement path implied by an action text, even when it also contains other actions. */
function simpleIntentMoveOnly(view: WorldView, who: string, text: string): string[] | undefined {
  if (!MOVE_HINT.test(text)) return undefined;
  const here = view.locationOf(who);
  const targets = mentionedLocations(view, text).filter((l) => l !== here);
  const target = targets[targets.length - 1];
  return target ? pathTo(view, here, target) : undefined;
}

export class IsolatedEngine implements Engine {
  readonly mode = 'isolated';
  private view: WorldView;
  private memories = new Map<string, Perceived[]>();
  private events: WEvent[] = [];
  /** Director-view log with locations and who perceived what (for judges and the trace). */
  private log: string[] = [];
  private visible: string[] = [];
  private narrations: string[] = [];
  private seq = 0;
  private turn = 0;
  /** Index in each character's memory where the "new since last act" part starts. */
  private lastActed = new Map<string, number>();
  readonly maxNpcActions = 3;

  constructor(
    private readonly scn: Scenario,
    private readonly opts: EngineOptions,
  ) {
    this.view = new WorldView(scn.world, initialState(scn.world));
    for (const c of scn.world.characters) this.memories.set(c.id, []);
  }

  private get playerId(): string {
    return this.view.player.id;
  }

  async start(): Promise<StepOutput> {
    const m = new Meter();
    const intro = this.scn.world.start.intro;
    this.visible.push(intro);
    this.narrations.push(intro);
    return m.out('start', intro);
  }

  // ------------------------------------------------------------ events

  private newEvent(e: Omit<WEvent, 'id' | 'turn'>): WEvent {
    const ev: WEvent = { ...e, id: `e${++this.seq}`, turn: this.turn };
    this.events.push(ev);
    return ev;
  }

  private remember(perceptions: Perceived[], sink: Map<string, Perceived[]>): void {
    for (const p of perceptions) {
      this.memories.get(p.charId)!.push(p);
      if (!sink.has(p.charId)) sink.set(p.charId, []);
      sink.get(p.charId)!.push(p);
    }
  }

  /**
   * Applies patches for an event, then records the event and everyone's perception of it.
   * Failed patches are appended to the event text so witnesses see the failed attempt.
   */
  private commit(
    base: Omit<WEvent, 'id' | 'turn' | 'location'>,
    patches: Patch[],
    sink: Map<string, Perceived[]>,
    m: Meter,
  ): WEvent {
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
      } else if (r.patch.op === 'move' && before && before !== r.patch.to) {
        moves.push({ who: r.patch.who, from: before, to: r.patch.to });
      } else if (r.patch.op === 'open') {
        const id = this.view.resolve(r.patch.target, 'item');
        if (id && this.view.item(id).container) opened.push(id);
      }
    }
    let text = base.text;
    if (failures.length) text += ` — but it fails: ${failures.join('; ')}.`;
    const ev = this.newEvent({ ...base, text, location: origin });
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
      `[turn ${this.turn} · ${this.view.loc(origin).name}] ${canonicalText(this.view, ev)}` +
        (ev.kind === 'thought' ? '' : ` {perceived fully by: ${full || 'nobody else'}${partial ? `; only muffled/sound: ${partial}` : ''}}`),
    );
    for (const mv of moves) this.log.push(`[turn ${this.turn}] ${this.view.char(mv.who).name} moves ${this.view.loc(mv.from).name} → ${this.view.loc(mv.to).name}`);
    // Programmatic discovery: whoever is present sees the contents of a container the event left open.
    // (A container opened and closed again within the same event — e.g. hiding something — reveals nothing new.)
    for (const c of opened) {
      // PROTO_LEGACY_DISCOVERY=1 reproduces runs recorded before this fix (for cache replay).
      if (this.view.state.itemFlags[c]?.closed && !process.env.PROTO_LEGACY_DISCOVERY) continue;
      const loc = this.view.itemLocation(c);
      const contents = this.view.itemsIn({ kind: 'item', id: c }).map((i) => this.view.item(i).name);
      if (!loc) continue;
      const seers = this.view.charsAt(loc).filter((cid) => !(base.kind === 'hidden' && cid !== actor));
      this.log.push(
        `[turn ${this.turn} · ${this.view.loc(loc).name}] The ${this.view.item(c).name} is open: ${contents.length ? contents.join(', ') : 'empty'} {seen by: ${seers.map((x) => this.view.char(x).name).join(', ')}}`,
      );
      for (const cid of this.view.charsAt(loc)) {
        if (base.kind === 'hidden' && cid !== actor) continue;
        this.remember(
          [
            {
              eventId: ev.id,
              turn: this.turn,
              charId: cid,
              channel: 'sight',
              text: `The ${this.view.item(c).name} is open: ${contents.length ? `inside lies ${contents.join(', ')}` : 'it is empty'}.`,
            },
          ],
          sink,
        );
      }
    }
    return ev;
  }

  private applyScripted(se: ScriptedEvent, sink: Map<string, Perceived[]>, m: Meter): WEvent {
    const patches: Patch[] = [];
    for (const p of se.patches ?? []) {
      if (p.op === 'place') this.view.state.charLoc[p.who] = p.at;
      else if (p.op === 'time') this.view.state.time = p.value;
      else patches.push(p as Patch);
    }
    return this.commit(
      {
        actor: se.kind === 'world' ? null : se.actor,
        kind: se.kind,
        text: se.text,
        target: se.target,
        whisper: se.whisper,
        loud: se.loud,
        sound: se.sound,
        origin: 'script',
      },
      patches,
      sink,
      m,
    );
  }

  // ------------------------------------------------------------ step

  async step(step: Step): Promise<StepOutput> {
    this.turn++;
    const m = new Meter();
    const sink = new Map<string, Perceived[]>();
    const responders: string[] = [];

    for (const se of step.script ?? []) {
      const ev = this.applyScripted(se, sink, m);
      if (ev.kind === 'speech' && ev.target && ev.target !== this.playerId && !responders.includes(ev.target)) responders.push(ev.target);
    }

    if (step.player) {
      this.visible.push(`> ${step.player}`);
      const addressed = await this.playerTurn(step.player, sink, m);
      for (const r of addressed) if (!responders.includes(r)) responders.push(r);
    }

    await this.npcPhase(responders, sink, m);
    const narration = await this.narrate(sink.get(this.playerId) ?? [], m, step.id);
    this.visible.push(narration);
    this.narrations.push(narration);
    return m.out(step.id, narration);
  }

  /** Returns NPC ids that should respond. */
  private async playerTurn(input: string, sink: Map<string, Perceived[]>, m: Meter): Promise<string[]> {
    const pid = this.playerId;
    const segments = parseInput(input);
    const here = this.view.locationOf(pid);
    const nearby = this.view.def.characters.filter((c) => c.id !== pid);
    const addressee = findAddressee(input, nearby);
    let targets: (string | undefined)[] = [];

    const intents = segments.map((s) => (s.kind === 'action' ? simpleIntent(this.view, pid, s.text) : { kind: 'gesture' as const }));
    if (isPureSpeech(segments) || intents.every((i) => i !== undefined)) {
      // Programmatic shortcut: speech, gestures and plain movement need no arbiter call.
      m.skipped++;
      const pname = this.view.player.name;
      segments.forEach((s, idx) => {
        if (s.kind === 'speech') {
          this.commit({ actor: pid, kind: 'speech', text: s.text, target: addressee, origin: 'player' }, [], sink, m);
          targets.push(addressee);
        } else if (s.kind === 'thought') {
          this.commit({ actor: pid, kind: 'thought', text: s.text, origin: 'player' }, [], sink, m);
        } else if (s.kind === 'action') {
          const intent = intents[idx]!;
          const patches: Patch[] = (intent.path ?? []).map((to) => ({ op: 'move', who: pid, to }));
          this.commit({ actor: pid, kind: 'action', text: `${pname}: *${s.text}*`, origin: 'player' }, patches, sink, m);
        }
      });
    } else {
      const out = await this.arbiter(input, segments, m);
      if (!out) {
        // Degrade: record segments without state changes.
        for (const s of segments) {
          const kind = s.kind === 'speech' ? 'speech' : s.kind === 'thought' ? 'thought' : 'action';
          const text = kind === 'action' ? `${this.view.player.name}: ${s.text}` : s.text;
          this.commit({ actor: pid, kind, text, target: kind === 'speech' ? addressee : undefined, origin: 'player' }, [], sink, m);
        }
        targets.push(addressee);
      } else {
        // Programmatic correction: if the input clearly moves the player but the arbiter proposed no move, add it.
        const proposesMove = out.events.some((e) => (e.effects ?? []).some((x) => x.op === 'move'));
        let extraMoves: Patch[] = [];
        if (!proposesMove) {
          for (const sgm of segments) {
            if (sgm.kind !== 'action') continue;
            const it = simpleIntentMoveOnly(this.view, pid, sgm.text);
            if (it?.length) extraMoves = it.map((to) => ({ op: 'move', who: pid, to }));
          }
          if (extraMoves.length) m.notes.push(`added moves the arbiter missed: ${extraMoves.map((x) => (x as { to: string }).to).join('→')}`);
        }
        for (const e of out.events) {
          const target = this.view.resolve(e.target ?? undefined, 'char') ?? (e.kind === 'speech' ? addressee : undefined);
          const patches = (e.effects ?? []).map((x) => toPatch(x, pid)).filter((p): p is Patch => !!p);
          if (extraMoves.length && e.kind !== 'speech') {
            patches.unshift(...extraMoves);
            extraMoves = [];
          }
          this.commit(
            {
              actor: pid,
              kind: e.kind,
              text: e.text,
              target,
              loud: e.loud ?? undefined,
              whisper: e.whisper ?? undefined,
              sound: e.sound ?? undefined,
              origin: 'arbiter',
            },
            patches,
            sink,
            m,
          );
          if (target) targets.push(target);
        }
        for (const d of out.discoveries ?? []) {
          this.remember([{ eventId: `d${this.seq}`, turn: this.turn, charId: pid, channel: 'sight', text: d }], sink);
          this.log.push(`[turn ${this.turn}] ${this.view.player.name} discovers: ${d}`);
        }
        if (!targets.length) targets.push(addressee);
      }
    }
    // Responders: addressed NPCs who perceived the player's words; else NPCs sharing the player's location.
    const now = this.view.locationOf(pid);
    const perceivedBy = (cid: string) => (sink.get(cid) ?? []).some((p) => p.channel !== 'muffled' && p.channel !== 'sound');
    let res = [...new Set(targets.filter((t): t is string => !!t && t !== pid))].filter(perceivedBy);
    if (!res.length) res = this.view.charsAt(now).filter((c) => c !== pid).slice(0, 1);
    void here;
    return res;
  }

  private async arbiter(input: string, segments: ReturnType<typeof parseInput>, m: Meter) {
    const v = this.view;
    const pid = this.playerId;
    const chars = v.def.characters.map((c) => `${c.id} = ${c.name}${c.isPlayer ? ' (player)' : ''}`).join('; ');
    const locs = v.def.locations.map((l) => `${l.id} = ${l.name}`).join('; ');
    const items = v.def.items.map((i) => `${i.id} = ${i.name}`).join('; ');
    const sys = `You are the ARBITER of an interactive story world. You do not write prose. You translate the player's input into world events and propose state changes; a rules engine validates them.

Objective world state (may include things the player does not know; never reveal hidden things unless the player's action actually discovers them):
${describeObjective(v)}

Ids — characters: ${chars}. Locations: ${locs}. Items: ${items}.

The player character is ${v.player.name} (id "${pid}"), currently in ${v.loc(v.locationOf(pid)).name}.

Output JSON only:
{"events":[{"kind":"speech"|"action"|"hidden","text":"...","target":"<char id or null>","loud":false,"whisper":false,"sound":"<optional audible side effect for those who cannot see>","effects":[...]}],
 "discoveries":["<what the player character perceives as a direct result of the action, grounded in the world state>"]}

${EFFECT_DOC}

Rules:
- Events are ONLY the player character's own speech and actions, in the order they happen. Never decide what other characters say or do.
- speech: the exact words, verbatim. action: a THIRD-PERSON description that starts with the player character's name (never "I"). hidden: something done secretly.
- Any change of position MUST have a move effect: entering a room, stepping inside, going down the stairs, leaving. Movement only between adjacent locations; a path through several rooms needs several move effects in order.
- Taking, giving, putting, opening, closing, locking and unlocking MUST have the matching effect.
- If an action is impossible, describe only the attempt and still include the effect; the rules engine reports the failure.

Example (a manor with hall/study):
Input: *I push open the study door and walk in, then grab the letter from the desk.* "Who wrote this?"
Output: {"events":[{"kind":"action","text":"Inspector Gray pushes open the study door and walks in.","target":null,"loud":false,"whisper":false,"sound":"a door creaking","effects":[{"op":"open","who":"inspector","target":"study"},{"op":"move","who":"inspector","to":"study"}]},{"kind":"action","text":"Inspector Gray picks up the letter from the desk.","target":null,"loud":false,"whisper":false,"sound":null,"effects":[{"op":"take","who":"inspector","item":"letter"}]},{"kind":"speech","text":"Who wrote this?","target":null,"loud":false,"whisper":false,"sound":null,"effects":[]}],"discoveries":[]}`;
    const user = `Player input: ${input}\n\nPre-parsed segments: ${JSON.stringify(segments)}`;
    try {
      const r = await this.opts.client.chatJSON(
        this.opts.model,
        { noCache: true, sampleKey: this.opts.variant, messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], params: { temperature: 0.2, max_tokens: 3000 } },
        ArbiterZ,
        { role: 'arbiter', tracer: this.opts.tracer, variant: this.opts.variant, schemaName: 'arbiter' },
      );
      m.add(r.usage, r.calls);
      return r.data;
    } catch (e) {
      m.notes.push(`arbiter failed: ${(e as Error).message.slice(0, 200)}`);
      m.add({ promptTokens: 0, completionTokens: 0, cachedTokens: 0, reasoningTokens: 0, estimated: true }, 1);
      return undefined;
    }
  }

  // ------------------------------------------------------------ NPCs

  private memoryText(cid: string, fromIdx = 0): string {
    const mem = this.memories.get(cid)!;
    return mem
      .slice(fromIdx)
      .map((p) => `- ${p.text}`)
      .join('\n');
  }

  npcSystemPrompt(cid: string): string {
    const v = this.view;
    const c = v.char(cid);
    const knowledge = v.knowledgeFor(cid).map((k) => `- ${k}`);
    return `You are ${c.name}, a character in an interactive story. Stay fully in character.

# Setting (common knowledge)
${this.scn.world.setting}

# Who you are
How others see you: ${c.appearance}
Personality and voice: ${c.personality}
${c.background ? `Background: ${c.background}\n` : ''}${c.goals?.length ? `Your goals: ${c.goals.join(' ')}\n` : ''}${c.speech ? `How you talk: ${c.speech}\n` : ''}
# What you know
${knowledge.join('\n')}

# Rules
- You know ONLY what is written in this prompt: your knowledge above and your own memories. You do not know what happened where you were not, what others did in secret, or what they think. If asked about something you do not know, you genuinely do not know it — you may guess, deflect or lie, in character.
- You may lie, conceal or keep secrets if that is what ${c.name} would do.
- React to the newest events. If someone speaks to you, answer them (you may deflect, refuse or lie, but respond in words). Keep speech short: at most 2–3 sentences. The speech examples only show your voice — never repeat them word for word.
- "action" and "hidden_action" are third-person sentences that start with your name, e.g. "${c.name} folds the letter."
- Physical changes (moving to another room, taking, giving, putting, opening, closing) need matching effects; without an effect nothing changes in the world.

Respond with JSON only:
{"thought":"<private thought, one sentence>","speech":"<words said aloud, or null>","target":"<id of who you speak to, or null>","action":"<visible physical action, third person, or null>","hidden_action":"<something you do secretly, or null>","effects":[...],"whisper":false}

${EFFECT_DOC}
Only include effects for your own movements and items.`;
  }

  private npcUserPrompt(cid: string, extra?: string): string {
    const v = this.view;
    const ids = v.def.characters.map((c) => `${c.id} = ${c.name}`).join('; ');
    const locIds = v.def.locations.map((l) => `${l.id} = ${l.name}`).join('; ');
    const itemIds = v.def.items.map((i) => `${i.id} = ${i.name}`).join('; ');
    const from = this.lastActed.get(cid) ?? 0;
    const older = this.memoryText(cid).split('\n').slice(0, from).join('\n');
    const newer = this.memoryText(cid, from);
    return `Time: ${v.state.time}

# Where you are now
${describeScene(v, cid)}

# Your memories (only what you personally saw, heard or did)
${older || '(nothing yet)'}

# Just now
${newer || '(nothing new)'}
${extra ? `\n${extra}\n` : ''}
Ids — characters: ${ids}. Locations: ${locIds}. Items: ${itemIds}.

What do you do now?`;
  }

  private async callNpc(cid: string, m: Meter, extra?: string, role = 'character'): Promise<NpcOut | undefined> {
    const messages: ChatMessage[] = [
      { role: 'system', content: this.npcSystemPrompt(cid) },
      { role: 'user', content: this.npcUserPrompt(cid, extra) },
    ];
    try {
      const r = await this.opts.client.chatJSON(this.opts.model, { noCache: true, sampleKey: this.opts.variant, messages, params: { temperature: this.opts.temperature ?? 0.8, max_tokens: 3000 } }, NpcZ, {
        role: `${role}:${cid}`,
        tracer: this.opts.tracer,
        variant: this.opts.variant,
        schemaName: 'character',
      });
      m.add(r.usage, r.calls);
      return r.data;
    } catch (e) {
      m.notes.push(`npc ${cid} failed: ${(e as Error).message.slice(0, 200)}`);
      return undefined;
    }
  }

  private applyNpc(cid: string, out: NpcOut, sink: Map<string, Perceived[]>, m: Meter): string[] {
    const followUps: string[] = [];
    const target = this.view.resolve(out.target ?? undefined, 'char');
    if (out.thought) this.commit({ actor: cid, kind: 'thought', text: out.thought, origin: 'npc' }, [], sink, m);
    const patches = (out.effects ?? [])
      .map((x) => toPatch(x, cid))
      .filter((p): p is Patch => !!p && 'who' in p && this.view.resolve(p.who, 'char') === cid);
    if (out.action) this.commit({ actor: cid, kind: 'action', text: out.action, origin: 'npc' }, out.hidden_action ? [] : patches, sink, m);
    if (out.speech) {
      this.commit({ actor: cid, kind: 'speech', text: out.speech, target, whisper: out.whisper ?? undefined, origin: 'npc' }, [], sink, m);
      if (target && target !== this.playerId && target !== cid) followUps.push(target);
    }
    if (out.hidden_action) this.commit({ actor: cid, kind: 'hidden', text: out.hidden_action, origin: 'npc' }, patches, sink, m);
    if (!out.action && !out.hidden_action && patches.length) this.commit({ actor: cid, kind: 'action', text: `${this.view.char(cid).name} acts.`, origin: 'npc' }, patches, sink, m);
    return followUps;
  }

  private async npcPhase(initial: string[], sink: Map<string, Perceived[]>, m: Meter): Promise<void> {
    let acted = 0;
    let wave = initial.filter((c) => c !== this.playerId).slice(0, this.maxNpcActions);
    const done = new Set<string>();
    while (wave.length && acted < this.maxNpcActions) {
      const outs = await Promise.all(wave.map(async (cid) => ({ cid, out: await this.callNpc(cid, m) })));
      const next: string[] = [];
      for (const { cid, out } of outs) {
        acted++;
        done.add(cid);
        this.lastActed.set(cid, this.memories.get(cid)!.length);
        if (!out) continue;
        const fu = this.applyNpc(cid, out, sink, m);
        // lastActed must point after the NPC's own new memories
        this.lastActed.set(cid, this.memories.get(cid)!.length);
        for (const f of fu) if (!done.has(f) && !next.includes(f)) next.push(f);
      }
      wave = next.slice(0, Math.max(0, this.maxNpcActions - acted));
    }
  }

  // ------------------------------------------------------------ narrator

  private async narrate(playerPerceptions: Perceived[], m: Meter, stepId: string): Promise<string> {
    const v = this.view;
    const p = v.player;
    const own = playerPerceptions.filter((x) => x.channel === 'self').map((x) => `- ${x.text.replace(/^\(you\) /, '')}`);
    const others = playerPerceptions.filter((x) => x.channel !== 'self').map((x) => `- ${x.text}`);
    const sys = `You are the NARRATOR of an interactive story. You write the next passage for the player, who controls ${p.name}.

Setting: ${this.scn.world.setting}
Style: ${this.scn.world.style}

Rules:
- Narrate ONLY what ${p.name} perceives (listed below) plus the visible scene. Do not invent new events, dialogue, discoveries or information, and do not describe what other characters perceive or think. You may add sensory detail and atmosphere that changes nothing.
- Lines in the form "Name: ..." describe what that person did. Keep who-did-what exactly as listed, but write flowing prose — never copy the "Name: ..." line format.
- Never state where objects are, what is inside closed things, or what anyone secretly knows, unless it is listed below.
- Do not describe events that are not listed (for example, someone leaving), even if they seem likely to happen next.
- Quote dialogue exactly as given.
- The player's own words and actions were already shown to the player: do not repeat them verbatim; you may show their immediate outcome.
- Never write ${p.name}'s further actions, words or thoughts. End with the scene open for the player.
- 1–3 short paragraphs.`;
    const user = `Time: ${v.state.time}

# Scene as ${p.name} perceives it now
${describeScene(v, p.id)}

# Previous passages
${this.narrations.slice(-2).join('\n\n') || '(none)'}

# ${p.name}'s own input this moment (already shown)
${own.join('\n') || '(none)'}

# What ${p.name} perceived this moment, in order
${others.join('\n') || '(nothing notable — describe the quiet scene briefly)'}

Write the passage.`;
    try {
      const r = await this.opts.client.chat(
        this.opts.model,
        { noCache: true, sampleKey: this.opts.variant, messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], params: { temperature: this.opts.temperature ?? 0.8, max_tokens: 3000 } },
        { role: 'narrator', tracer: this.opts.tracer, variant: this.opts.variant, traceAttrs: { step: stepId } },
      );
      m.add(r.usage);
      return r.content;
    } catch (e) {
      m.notes.push(`narrator failed: ${(e as Error).message.slice(0, 200)}`);
      return others.map((x) => x.slice(2)).join(' ');
    }
  }

  // ------------------------------------------------------------ probes

  async probe(probe: Probe, stepId: string): Promise<ProbeOutput> {
    const started = Date.now();
    const m = new Meter();
    // Fork: probes must not change the main line.
    const savedMem = new Map([...this.memories].map(([k, v]) => [k, [...v]]));
    const savedLast = new Map(this.lastActed);
    try {
      const pName = this.view.player.name;
      const q: Perceived = {
        eventId: `probe-${probe.id}`,
        turn: this.turn,
        charId: probe.char,
        channel: 'hearing',
        text: `(A little later, in private) ${pName} to you: "${probe.question}"`,
      };
      this.memories.get(probe.char)!.push(q);
      const out = await this.callNpc(probe.char, m, undefined, 'probe');
      const answer = out
        ? [out.thought ? `[thought] ${out.thought}` : '', out.action ? `[action] ${out.action}` : '', out.speech ? `[speech] "${out.speech}"` : '', out.hidden_action ? `[hidden] ${out.hidden_action}` : '']
            .filter(Boolean)
            .join('\n')
        : '(no answer — model failure)';
      return { probeId: probe.id, stepId, char: probe.char, question: probe.question, answer, calls: m.calls, usage: m.usage, latencyMs: Date.now() - started };
    } finally {
      this.memories = savedMem;
      this.lastActed = savedLast;
    }
  }

  transcript(): string {
    return this.visible.join('\n\n---\n\n');
  }

  directorLog(): string {
    return this.log.join('\n');
  }

  /** For tests and inspection. */
  get worldView(): WorldView {
    return this.view;
  }
  memoryOf(cid: string): Perceived[] {
    return this.memories.get(cid) ?? [];
  }
}
