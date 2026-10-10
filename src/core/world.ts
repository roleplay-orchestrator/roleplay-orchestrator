/**
 * World model (moved from the prototype): locations graph, characters, items, scoped knowledge,
 * and typed patches validated by rules ("LLM proposes — program decides").
 */

export type Scope = 'all' | 'director' | { chars: string[] };

export interface Exit {
  to: string;
  /** How the two locations are connected. */
  via: 'open' | 'door' | 'wall' | 'window';
  /** Initial door state (doors only). */
  door?: 'open' | 'closed' | 'locked';
  /** Id of the item that locks/unlocks this door. */
  keyItem?: string;
}

export interface LocationDef {
  id: string;
  name: string;
  description: string;
  exits: Exit[];
}

export interface CharacterDef {
  id: string;
  name: string;
  isPlayer?: boolean;
  /** What others see. */
  appearance: string;
  /** Voice and personality (known to the character itself; also used by baseline). */
  personality: string;
  /** Background the character knows about itself. */
  background?: string;
  goals?: string[];
  /** Short speech examples. */
  speech?: string;
  location: string;
}

export interface ItemDef {
  id: string;
  name: string;
  description: string;
  /** Initial place. */
  place: Place;
  /** Items that are containers (desk drawer, satchel). */
  container?: boolean;
  /** Container is closed (contents not visible). */
  closed?: boolean;
  locked?: boolean;
  /** Item that unlocks this container or door. */
  unlocks?: string[];
  /** Fixed in place (cannot be taken). */
  fixed?: boolean;
  /** Concealed: not visible to someone just looking around. */
  concealed?: boolean;
}

export type Place = { kind: 'loc'; id: string } | { kind: 'char'; id: string } | { kind: 'item'; id: string };

export interface KnowledgeDef {
  id: string;
  text: string;
  scope: Scope;
}

export interface WorldDef {
  id: string;
  title: string;
  setting: string;
  style: string;
  language: string;
  locations: LocationDef[];
  characters: CharacterDef[];
  items: ItemDef[];
  knowledge: KnowledgeDef[];
  start: { time: string; intro: string };
}

// ---------------------------------------------------------------- state

export interface DoorState {
  a: string;
  b: string;
  state: 'open' | 'closed' | 'locked';
  keyItem?: string;
}

export interface WorldState {
  turn: number;
  time: string;
  charLoc: Record<string, string>;
  itemPlace: Record<string, Place>;
  itemFlags: Record<string, { closed?: boolean; locked?: boolean }>;
  doors: DoorState[];
  flags: Record<string, string | number | boolean>;
}

export function doorKey(a: string, b: string): string {
  return [a, b].sort().join('|');
}

export function initialState(world: WorldDef): WorldState {
  const doors: DoorState[] = [];
  const seen = new Set<string>();
  for (const loc of world.locations) {
    for (const ex of loc.exits) {
      if (ex.via !== 'door') continue;
      const k = doorKey(loc.id, ex.to);
      if (seen.has(k)) continue;
      seen.add(k);
      doors.push({ a: loc.id, b: ex.to, state: ex.door ?? 'closed', keyItem: ex.keyItem });
    }
  }
  return {
    turn: 0,
    time: world.start.time,
    charLoc: Object.fromEntries(world.characters.map((c) => [c.id, c.location])),
    itemPlace: Object.fromEntries(world.items.map((i) => [i.id, i.place])),
    itemFlags: Object.fromEntries(world.items.map((i) => [i.id, { closed: i.closed, locked: i.locked }])),
    doors,
    flags: {},
  };
}

export function cloneState(s: WorldState): WorldState {
  return structuredClone(s);
}

// ---------------------------------------------------------------- queries

export class WorldView {
  readonly locById: Map<string, LocationDef>;
  readonly charById: Map<string, CharacterDef>;
  readonly itemById: Map<string, ItemDef>;
  constructor(
    readonly def: WorldDef,
    public state: WorldState,
  ) {
    this.locById = new Map(def.locations.map((l) => [l.id, l]));
    this.charById = new Map(def.characters.map((c) => [c.id, c]));
    this.itemById = new Map(def.items.map((i) => [i.id, i]));
  }

  get player(): CharacterDef {
    const p = this.def.characters.find((c) => c.isPlayer);
    if (!p) throw new Error('World has no player character');
    return p;
  }

  loc(id: string): LocationDef {
    const l = this.locById.get(id);
    if (!l) throw new Error(`Unknown location ${id}`);
    return l;
  }
  char(id: string): CharacterDef {
    const c = this.charById.get(id);
    if (!c) throw new Error(`Unknown character ${id}`);
    return c;
  }
  item(id: string): ItemDef {
    const i = this.itemById.get(id);
    if (!i) throw new Error(`Unknown item ${id}`);
    return i;
  }

  locationOf(charId: string): string {
    return this.state.charLoc[charId]!;
  }

  charsAt(locId: string): string[] {
    return Object.entries(this.state.charLoc)
      .filter(([, l]) => l === locId)
      .map(([c]) => c);
  }

  door(a: string, b: string): DoorState | undefined {
    return this.state.doors.find((d) => doorKey(d.a, d.b) === doorKey(a, b));
  }

  /** Exits of a location with live door state. */
  exits(locId: string): (Exit & { state?: DoorState['state'] })[] {
    return this.loc(locId).exits.map((e) => (e.via === 'door' ? { ...e, state: this.door(locId, e.to)?.state } : e));
  }

  /** Top-level location of an item (walking containers and holders). */
  itemLocation(itemId: string, depth = 0): string | undefined {
    if (depth > 10) return undefined;
    const p = this.state.itemPlace[itemId];
    if (!p) return undefined;
    if (p.kind === 'loc') return p.id;
    if (p.kind === 'char') return this.state.charLoc[p.id];
    return this.itemLocation(p.id, depth + 1);
  }

  /** Who holds an item (directly or inside a held container). */
  itemHolder(itemId: string, depth = 0): string | undefined {
    if (depth > 10) return undefined;
    const p = this.state.itemPlace[itemId];
    if (!p) return undefined;
    if (p.kind === 'char') return p.id;
    if (p.kind === 'item') return this.itemHolder(p.id, depth + 1);
    return undefined;
  }

  itemsIn(place: Place): string[] {
    return Object.entries(this.state.itemPlace)
      .filter(([, p]) => p.kind === place.kind && p.id === place.id)
      .map(([i]) => i);
  }

  /** Items a character can see when looking around (not concealed, not in closed containers, not in others' pockets). */
  visibleItems(charId: string): string[] {
    const loc = this.locationOf(charId);
    const out: string[] = [];
    const walk = (place: Place) => {
      for (const id of this.itemsIn(place)) {
        const it = this.item(id);
        if (it.concealed) continue;
        out.push(id);
        if (it.container && !this.state.itemFlags[id]?.closed) walk({ kind: 'item', id });
      }
    };
    walk({ kind: 'loc', id: loc });
    return out;
  }

  inventory(charId: string): string[] {
    const out: string[] = [];
    const walk = (place: Place) => {
      for (const id of this.itemsIn(place)) {
        out.push(id);
        if (this.item(id).container) walk({ kind: 'item', id });
      }
    };
    walk({ kind: 'char', id: charId });
    return out;
  }

  /** Characters in scope of a knowledge entry. */
  canKnow(charId: string, scope: Scope): boolean {
    if (scope === 'all') return true;
    if (scope === 'director') return false;
    return scope.chars.includes(charId);
  }

  knowledgeFor(charId: string): string[] {
    return this.def.knowledge.filter((k) => this.canKnow(charId, k.scope)).map((k) => k.text);
  }

  /** Resolve a free-form reference (id, name, or partial name) to an entity id. */
  resolve(ref: string | undefined | null, kind: 'char' | 'item' | 'loc'): string | undefined {
    if (!ref) return undefined;
    const norm = ref.trim().toLowerCase();
    const pool: { id: string; name: string }[] =
      kind === 'char' ? this.def.characters : kind === 'item' ? this.def.items : this.def.locations;
    const exact = pool.find((e) => e.id.toLowerCase() === norm || e.name.toLowerCase() === norm);
    if (exact) return exact.id;
    const partial = pool.filter(
      (e) =>
        e.name.toLowerCase().includes(norm) ||
        norm.includes(e.name.toLowerCase()) ||
        e.name.toLowerCase().split(/\s+/).some((w) => w.length > 2 && norm.split(/\s+/).includes(w)),
    );
    return partial.length === 1 ? partial[0]!.id : undefined;
  }
}

// ---------------------------------------------------------------- patches

export type Patch =
  | { op: 'move'; who: string; to: string }
  | { op: 'take'; who: string; item: string }
  | { op: 'give'; who: string; item: string; to: string }
  | { op: 'put'; who: string; item: string; into?: string; at?: string }
  | { op: 'open'; who: string; target: string }
  | { op: 'close'; who: string; target: string }
  | { op: 'lock'; who: string; target: string }
  | { op: 'unlock'; who: string; target: string }
  | { op: 'set_flag'; key: string; value: string | number | boolean };

export interface PatchResult {
  patch: Patch;
  ok: boolean;
  reason?: string;
  /**
   * 'rule' — an in-world failure witnesses can perceive ("the door is locked");
   * 'resolve' — the proposal referenced something that does not exist (dropped silently, traced).
   */
  failure?: 'rule' | 'resolve';
}

/** A target of open/close/lock/unlock: a door (to a location) or a container item. */
function resolveTarget(
  view: WorldView,
  who: string,
  target: string,
): { kind: 'door'; door: DoorState } | { kind: 'item'; id: string } | undefined {
  const here = view.locationOf(who);
  const norm = target.trim().toLowerCase();
  const cleaned = target.replace(/\b(door|to|the|of)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  // 1. Exact location id/name → the door between here and there.
  const exactLoc = view.def.locations.find((l) => l.id.toLowerCase() === norm || l.name.toLowerCase() === norm || l.name.toLowerCase() === cleaned.toLowerCase() || l.id.toLowerCase() === cleaned.toLowerCase());
  if (exactLoc) {
    if (exactLoc.id === here) {
      // "close the study door" said from inside the study: the room's only door.
      const doors = view.state.doors.filter((d) => d.a === here || d.b === here);
      if (doors.length === 1) return { kind: 'door', door: doors[0]! };
    }
    const d = view.door(here, exactLoc.id);
    if (d) return { kind: 'door', door: d };
  }
  // 2. Containers present here (exact, then partial match).
  const containersHere = view.def.items.filter((i) => i.container && view.itemLocation(i.id) === here);
  const exactItem = containersHere.find((i) => i.id.toLowerCase() === norm || i.name.toLowerCase() === norm);
  if (exactItem) return { kind: 'item', id: exactItem.id };
  const partial = containersHere.filter((i) => i.name.toLowerCase().includes(norm) || norm.includes(i.name.toLowerCase()));
  if (partial.length === 1) return { kind: 'item', id: partial[0]!.id };
  // 3. Partial location match → door.
  const locId = view.resolve(cleaned, 'loc');
  if (locId) {
    const d = view.door(here, locId);
    if (d) return { kind: 'door', door: d };
  }
  return undefined;
}

function holdsKey(view: WorldView, who: string, unlockTarget: { kind: 'door'; door: DoorState } | { kind: 'item'; id: string }): boolean {
  const inv = view.inventory(who);
  if (unlockTarget.kind === 'door') {
    const key = unlockTarget.door.keyItem;
    return !!key && inv.includes(key);
  }
  return inv.some((i) => view.item(i).unlocks?.includes(unlockTarget.id));
}

/**
 * Validates a patch against the rules and applies it to the state in place if valid.
 * Never throws for rule violations — returns { ok:false, reason } so callers can
 * turn the action into a failure (conflict policy "convert to failure").
 */
export function applyPatch(view: WorldView, patch: Patch): PatchResult {
  const s = view.state;
  const fail = (reason: string): PatchResult => ({ patch, ok: false, reason, failure: 'rule' });
  const unresolved = (reason: string): PatchResult => ({ patch, ok: false, reason, failure: 'resolve' });
  try {
    switch (patch.op) {
      case 'move': {
        const who = view.resolve(patch.who, 'char');
        const to = view.resolve(patch.to, 'loc');
        if (!who) return unresolved(`unknown character "${patch.who}"`);
        if (!to) return unresolved(`unknown location "${patch.to}"`);
        const from = s.charLoc[who]!;
        if (from === to) return { patch, ok: true, reason: 'already there' };
        const exit = view.loc(from).exits.find((e) => e.to === to);
        if (!exit) return fail(`${view.char(who).name} cannot reach ${view.loc(to).name} directly from ${view.loc(from).name}`);
        if (exit.via === 'wall' || exit.via === 'window') return fail(`no passage between ${view.loc(from).name} and ${view.loc(to).name}`);
        if (exit.via === 'door') {
          const d = view.door(from, to)!;
          if (d.state === 'locked') return fail(`the door to ${view.loc(to).name} is locked`);
          if (d.state === 'closed') d.state = 'closed'; // passing through a closed door is fine; it stays closed
        }
        s.charLoc[who] = to;
        return { patch: { ...patch, who, to }, ok: true };
      }
      case 'take': {
        const who = view.resolve(patch.who, 'char');
        const item = view.resolve(patch.item, 'item');
        if (!who) return unresolved(`unknown character "${patch.who}"`);
        if (!item) return unresolved(`unknown item "${patch.item}"`);
        const def = view.item(item);
        if (def.fixed) return fail(`${def.name} cannot be taken`);
        if (view.itemHolder(item) === who) return { patch, ok: true, reason: 'already held' };
        if (view.itemLocation(item) !== s.charLoc[who]) return fail(`${def.name} is not here`);
        const holder = view.itemHolder(item);
        if (holder && holder !== who) return fail(`${def.name} is held by ${view.char(holder).name}`);
        const p = s.itemPlace[item]!;
        if (p.kind === 'item') {
          const f = s.itemFlags[p.id];
          if (f?.locked) return fail(`${view.item(p.id).name} is locked`);
          // Implicit precondition: taking from a closed (unlocked) container opens it first.
          if (f?.closed) f.closed = false;
        }
        s.itemPlace[item] = { kind: 'char', id: who };
        return { patch: { ...patch, who, item }, ok: true };
      }
      case 'give': {
        const who = view.resolve(patch.who, 'char');
        const to = view.resolve(patch.to, 'char');
        const item = view.resolve(patch.item, 'item');
        if (!who || !to) return unresolved(`unknown character`);
        if (!item) return unresolved(`unknown item "${patch.item}"`);
        if (view.itemHolder(item) !== who) return fail(`${view.char(who).name} does not have ${view.item(item).name}`);
        if (s.charLoc[to] !== s.charLoc[who]) return fail(`${view.char(to).name} is not here`);
        s.itemPlace[item] = { kind: 'char', id: to };
        return { patch: { ...patch, who, to, item }, ok: true };
      }
      case 'put': {
        const who = view.resolve(patch.who, 'char');
        const item = view.resolve(patch.item, 'item');
        if (!who) return unresolved(`unknown character "${patch.who}"`);
        if (!item) return unresolved(`unknown item "${patch.item}"`);
        if (view.itemHolder(item) !== who) return fail(`${view.char(who).name} does not have ${view.item(item).name}`);
        if (patch.into) {
          const c = view.resolve(patch.into, 'item');
          if (!c || !view.item(c).container) return unresolved(`"${patch.into}" is not a container`);
          if (view.itemLocation(c) !== s.charLoc[who]) return fail(`${view.item(c).name} is not here`);
          if (s.itemFlags[c]?.locked) return fail(`${view.item(c).name} is locked`);
          s.itemPlace[item] = { kind: 'item', id: c };
          if (s.itemFlags[c]) s.itemFlags[c]!.closed = false;
          return { patch: { ...patch, who, item, into: c }, ok: true };
        }
        s.itemPlace[item] = { kind: 'loc', id: s.charLoc[who]! };
        return { patch: { ...patch, who, item }, ok: true };
      }
      case 'open':
      case 'close':
      case 'lock':
      case 'unlock': {
        const who = view.resolve(patch.who, 'char');
        if (!who) return unresolved(`unknown character "${patch.who}"`);
        const t = resolveTarget(view, who, patch.target);
        if (!t) return unresolved(`cannot find "${patch.target}" here`);
        if (t.kind === 'door') {
          const d = t.door;
          if (patch.op === 'open') {
            if (d.state === 'locked') return fail('the door is locked');
            d.state = 'open';
          } else if (patch.op === 'close') {
            if (d.state === 'locked') return { patch, ok: true, reason: 'already locked' };
            d.state = 'closed';
          } else if (patch.op === 'lock') {
            if (!holdsKey(view, who, t)) return fail('no key for this door');
            d.state = 'locked';
          } else {
            if (d.state !== 'locked') return { patch, ok: true, reason: 'not locked' };
            if (!holdsKey(view, who, t)) return fail('no key for this door');
            d.state = 'closed';
          }
          return { patch, ok: true };
        }
        const f = (s.itemFlags[t.id] ??= {});
        const name = view.item(t.id).name;
        if (!view.item(t.id).container) return fail(`${name} cannot be ${patch.op}ed`);
        if (patch.op === 'open') {
          if (f.locked) return fail(`${name} is locked`);
          f.closed = false;
        } else if (patch.op === 'close') f.closed = true;
        else if (patch.op === 'lock') {
          if (!holdsKey(view, who, t)) return fail(`no key for ${name}`);
          f.locked = true;
          f.closed = true;
        } else {
          if (!f.locked) return { patch, ok: true, reason: 'not locked' };
          if (!holdsKey(view, who, t)) return fail(`no key for ${name}`);
          f.locked = false;
        }
        return { patch, ok: true };
      }
      case 'set_flag': {
        s.flags[patch.key] = patch.value;
        return { patch, ok: true };
      }
    }
  } catch (e) {
    return unresolved(`invalid patch: ${(e as Error).message}`);
  }
  return unresolved('unknown op');
}

// ---------------------------------------------------------------- text renderings (state slices for prompts)

export function describeScene(view: WorldView, charId: string): string {
  const loc = view.loc(view.locationOf(charId));
  const others = view
    .charsAt(loc.id)
    .filter((c) => c !== charId)
    .map((c) => `- ${view.char(c).name}: ${view.char(c).appearance}`);
  const items = view.visibleItems(charId).filter((i) => view.itemHolder(i) === undefined);
  const exits = view.exits(loc.id).map((e) => {
    const to = view.loc(e.to).name;
    if (e.via === 'door') return `- a door to ${to} (${e.state})`;
    if (e.via === 'open') return `- an open passage to ${to}`;
    if (e.via === 'window') return `- a window looking into ${to}`;
    return `- a wall separates this room from ${to}`;
  });
  const lines = [
    `Location: ${loc.name}. ${loc.description}`,
    others.length ? `Also here:\n${others.join('\n')}` : 'Nobody else is here.',
    items.length ? `You can see: ${items.map((i) => view.item(i).name).join(', ')}.` : '',
    `Exits:\n${exits.join('\n')}`,
  ];
  const inv = view.inventory(charId);
  lines.push(inv.length ? `You carry: ${inv.map((i) => view.item(i).name).join(', ')}.` : 'You carry nothing of note.');
  return lines.filter(Boolean).join('\n');
}

/** Objective state dump for the arbiter (the arbiter is a GM role and may see everything). */
export function describeObjective(view: WorldView): string {
  const lines: string[] = [`Time: ${view.state.time}`];
  for (const loc of view.def.locations) {
    const chars = view.charsAt(loc.id).map((c) => view.char(c).name);
    const items = view.itemsIn({ kind: 'loc', id: loc.id }).map((i) => itemTree(view, i));
    const exits = view.exits(loc.id).map((e) =>
      e.via === 'door' ? `door→${view.loc(e.to).name}(${e.state})` : `${e.via}→${view.loc(e.to).name}`,
    );
    lines.push(
      `[${loc.name}] people: ${chars.join(', ') || 'none'}; items: ${items.join(', ') || 'none'}; exits: ${exits.join(', ')}`,
    );
  }
  for (const c of view.def.characters) {
    const inv = view.itemsIn({ kind: 'char', id: c.id }).map((i) => itemTree(view, i));
    if (inv.length) lines.push(`${c.name} carries: ${inv.join(', ')}`);
  }
  return lines.join('\n');
}

function itemTree(view: WorldView, id: string): string {
  const it = view.item(id);
  const f = view.state.itemFlags[id];
  const flags = [f?.locked ? 'locked' : f?.closed ? 'closed' : '', it.concealed ? 'concealed' : ''].filter(Boolean);
  const inner = it.container ? view.itemsIn({ kind: 'item', id }).map((i) => itemTree(view, i)) : [];
  return `${it.name} [id:${id}]${flags.length ? ` (${flags.join(', ')})` : ''}${inner.length ? ` containing {${inner.join(', ')}}` : ''}`;
}
