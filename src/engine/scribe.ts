/**
 * State scribe for the single-GM engine (ADR-0008, stage 2 groundwork): the world state is kept by the
 * rules engine (src/core/world.ts); after each GM passage a cheap call lists the physical changes the
 * passage describes, the rules apply what is possible, and the GM sees the resulting state next turn.
 * The scribe runs in the background between turns, so it adds no latency to the player's wait.
 */
import { z } from 'zod';
import { LLMError } from '../llm/types.ts';
import { WorldView, applyPatch, describeObjective, initialState, type DoorState, type Patch, type PatchResult } from '../core/world.ts';
import type { Scenario, ScriptedEvent } from '../bench/scenario.ts';
import { worldDefOf } from './world-def.ts';
import type { EngineContext, Meter } from './types.ts';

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
const ScribeZ = z.object({ effects: z.array(EffectZ).nullish() });

const EFFECT_DOC = `Effects (ids from the list above; "who" is the character who acts):
  {"op":"move","who":"<char id>","to":"<location id>"}
  {"op":"take","who":"<char id>","item":"<item id>"}
  {"op":"give","who":"<char id>","item":"<item id>","to":"<char id>"}
  {"op":"put","who":"<char id>","item":"<item id>","into":"<container item id>"}   (omit "into" to put it down)
  {"op":"open"|"close"|"lock"|"unlock","who":"<char id>","target":"<container item id or the location id the door leads to>"}`;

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

/**
 * How the scribe's effects reach the state. 'rules': the rules engine validates each one (a move must follow
 * an exit, an item must be at hand), as in the prototype. 'ledger': the GM's passage is the authority and the
 * state only records it — a move may cross several rooms, an item changes hands wherever it was, a door
 * opens even if the record said locked; only references to unknown ids are dropped. With 'rules', 42% of
 * the effects in sess3 were rejected and the state drifted away from the story the GM had written.
 */
export type ScribeMode = 'rules' | 'ledger';

/** A door named by a location: between the actor and there, the room's only door, or the only door of there. */
function ledgerDoor(view: WorldView, here: string, loc: string): DoorState | undefined {
  const direct = view.door(here, loc);
  if (direct) return direct;
  const touching = (l: string) => view.state.doors.filter((d) => d.a === l || d.b === l);
  if (loc === here) {
    const own = touching(here);
    return own.length === 1 ? own[0] : undefined;
  }
  const theirs = touching(loc);
  return theirs.length === 1 ? theirs[0] : undefined;
}

export function applyLedger(view: WorldView, patch: Patch): PatchResult {
  const s = view.state;
  const drop = (reason: string): PatchResult => ({ patch, ok: false, reason, failure: 'resolve' });
  if (patch.op === 'set_flag') return applyPatch(view, patch);
  const who = view.resolve(patch.who, 'char');
  if (!who) return drop(`unknown character "${patch.who}"`);
  const itemOf = (ref: string) => view.resolve(ref, 'item');
  switch (patch.op) {
    case 'move': {
      const to = view.resolve(patch.to, 'loc');
      if (!to) return drop(`unknown location "${patch.to}"`);
      s.charLoc[who] = to;
      return { patch: { ...patch, who, to }, ok: true };
    }
    case 'take':
    case 'give': {
      const item = itemOf(patch.item);
      if (!item) return drop(`unknown item "${patch.item}"`);
      if (view.item(item).fixed) return drop(`${view.item(item).name} cannot be carried`);
      const to = patch.op === 'give' ? view.resolve(patch.to, 'char') : who;
      if (!to) return drop('unknown character');
      s.itemPlace[item] = { kind: 'char', id: to };
      return { patch: { ...patch, who, item }, ok: true };
    }
    case 'put': {
      const item = itemOf(patch.item);
      if (!item) return drop(`unknown item "${patch.item}"`);
      if (patch.into) {
        const c = itemOf(patch.into);
        if (!c || c === item || !view.item(c).container) return drop(`"${patch.into}" is not a container`);
        s.itemPlace[item] = { kind: 'item', id: c };
        return { patch: { ...patch, who, item, into: c }, ok: true };
      }
      s.itemPlace[item] = { kind: 'loc', id: s.charLoc[who]! };
      return { patch: { ...patch, who, item }, ok: true };
    }
    default: {
      const target = patch.target;
      const c = itemOf(target);
      if (c && view.item(c).container) {
        const f = (s.itemFlags[c] ??= {});
        if (patch.op === 'open') Object.assign(f, { closed: false, locked: false });
        else if (patch.op === 'close') f.closed = true;
        else if (patch.op === 'lock') Object.assign(f, { closed: true, locked: true });
        else f.locked = false;
        return { patch, ok: true };
      }
      const loc = view.resolve(target.replace(/\b(door|to|the|of)\b/gi, ' ').replace(/\s+/g, ' ').trim(), 'loc');
      const d = loc ? ledgerDoor(view, s.charLoc[who]!, loc) : undefined;
      if (!d) return drop(`cannot find "${target}"`);
      d.state = patch.op === 'open' ? 'open' : patch.op === 'lock' ? 'locked' : patch.op === 'close' ? 'closed' : d.state === 'locked' ? 'closed' : d.state;
      return { patch, ok: true };
    }
  }
}

/**
 * The state as the player perceives it, plus where everyone else is. The objective dump puts every hidden
 * thing (the letters in the cabinet, the key in a pocket) in front of the GM each turn; in sess3 the GM then
 * described them to the player. This view keeps continuity without that.
 */
export function describePerceived(view: WorldView): string {
  const p = view.player;
  const here = view.locationOf(p.id);
  const names = (ids: string[]) => ids.map((i) => view.item(i).name);
  const others = view.charsAt(here).filter((c) => c !== p.id).map((c) => view.char(c).name);
  const items = names(view.visibleItems(p.id));
  const exits = view.exits(here).map((e) => (e.via === 'door' ? `door to ${view.loc(e.to).name} (${e.state})` : `${e.via} to ${view.loc(e.to).name}`));
  const inv = names(view.inventory(p.id));
  const elsewhere = view.def.characters
    .filter((c) => !c.isPlayer && view.locationOf(c.id) !== here)
    .map((c) => `${c.name} — ${view.loc(view.locationOf(c.id)).name}`);
  return [
    `Time: ${view.state.time}`,
    `${p.name} is in ${view.loc(here).name}. With them: ${others.join(', ') || 'nobody'}. In view: ${items.join(', ') || 'nothing of note'}. Exits: ${exits.join(', ')}.`,
    `${p.name} carries: ${inv.join(', ') || 'nothing of note'}.`,
    elsewhere.length ? `Elsewhere, unseen by ${p.name}: ${elsewhere.join('; ')}.` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export class StateScribe {
  readonly view: WorldView;
  private pending?: Promise<{ usage: import('../llm/types.ts').Usage; costUsd: number; calls: number } | undefined>;
  readonly notes: string[] = [];

  constructor(
    private readonly scn: Scenario,
    private readonly ctx: EngineContext,
    private readonly mode: ScribeMode = 'rules',
  ) {
    const def = worldDefOf(scn);
    this.view = new WorldView(def, initialState(def));
  }

  /** Scripted director events are facts: their patches apply directly. */
  applyScripted(events: ScriptedEvent[]): void {
    for (const e of events) {
      for (const p of e.patches ?? []) {
        if (p.op === 'place') this.view.state.charLoc[p.who] = p.at;
        else if (p.op === 'time') this.view.state.time = p.value;
        else applyPatch(this.view, p as Patch);
      }
    }
  }

  /** The state block the GM reads before writing: everything (the GM card already knows every secret) or what the player perceives. */
  summary(view: 'objective' | 'perceived' = 'objective'): string {
    return view === 'perceived' ? describePerceived(this.view) : describeObjective(this.view);
  }

  /** Waits for the previous turn's update; its cost is counted in the meter of the turn that waits for it. */
  async settle(m: Meter): Promise<void> {
    const r = await this.pending;
    this.pending = undefined;
    if (r) m.add({ usage: r.usage, costUsd: r.costUsd }, r.calls);
  }

  /** Starts the update for a finished turn in the background. */
  update(input: string, passage: string): void {
    this.pending = this.run(input, passage);
  }

  private async run(input: string, passage: string): Promise<{ usage: import('../llm/types.ts').Usage; costUsd: number; calls: number } | undefined> {
    const v = this.view;
    const role = this.ctx.config.role('scribe');
    const ids = [
      `Characters: ${v.def.characters.map((c) => `${c.id} = ${c.name}${c.isPlayer ? ' (player)' : ''}`).join('; ')}`,
      `Locations: ${v.def.locations.map((l) => `${l.id} = ${l.name}`).join('; ')}`,
      `Items: ${v.def.items.map((i) => `${i.id} = ${i.name}`).join('; ')}`,
    ].join('\n');
    const prompt = this.ctx.prompts.render('scribe.state', { ids, state: this.summary(), input: input || '(none)', passage, effectDoc: EFFECT_DOC }).text;
    try {
      const r = await this.ctx.llm.chatJSON(
        role.spec,
        { noCache: true, sampleKey: this.ctx.variant, messages: [{ role: 'user', content: prompt }], params: role.params },
        ScribeZ,
        { role: 'scribe', tracer: this.ctx.tracer, variant: this.ctx.variant, fallbacks: role.fallbacks, schemaName: 'scribe' },
      );
      for (const e of r.data.effects ?? []) {
        const p = toPatch(e);
        if (!p) continue;
        const res = this.mode === 'ledger' ? applyLedger(v, p) : applyPatch(v, p);
        this.notes.push(`${res.ok ? 'applied' : `rejected (${res.reason})`}: ${JSON.stringify(p)}`);
      }
      return { usage: r.usage, costUsd: r.result.costUsd, calls: r.calls };
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
      this.notes.push(`scribe failed: ${(e as Error).message.slice(0, 200)}`);
      return undefined;
    }
  }
}
