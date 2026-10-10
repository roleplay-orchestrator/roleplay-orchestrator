/**
 * Scenario world (bench YAML, World v0) → world definition of the rules engine (src/core/world.ts).
 */
import type { Scenario } from '../bench/scenario.ts';
import type { Place, Scope, WorldDef } from '../core/world.ts';

export function dropUndefined<T>(o: T): T {
  if (Array.isArray(o)) return o.map(dropUndefined) as T;
  if (o && typeof o === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = dropUndefined(v);
    return out as T;
  }
  return o;
}

export function worldDefOf(s: Scenario): WorldDef {
  const w = s.world;
  return dropUndefined({
    id: w.id,
    title: w.title,
    language: w.language,
    setting: w.setting,
    style: w.style,
    locations: w.locations.map((l) => ({
      id: l.id,
      name: l.name,
      description: l.description,
      exits: l.exits.map((e) => ({ to: e.to, via: e.via, door: e.door, keyItem: e.key })),
    })),
    characters: w.characters.map((c) => ({
      id: c.id,
      name: c.name,
      isPlayer: c.player,
      appearance: c.appearance,
      personality: c.personality,
      background: c.background,
      goals: c.goals,
      speech: c.speech,
      location: c.location,
    })),
    items: w.items.map((i) => {
      const [kind, id] = Object.entries(i.at as Record<string, string>)[0]!;
      const place: Place = { kind: kind as Place['kind'], id };
      return {
        id: i.id,
        name: i.name,
        description: i.description,
        place,
        container: i.container,
        closed: i.closed,
        locked: i.locked,
        unlocks: i.unlocks,
        fixed: i.fixed,
        concealed: i.concealed,
      };
    }),
    knowledge: w.knowledge.map((k) => ({ id: k.id, text: k.text, scope: (Array.isArray(k.scope) ? { chars: k.scope } : k.scope) as Scope })),
    start: { time: w.start.time, intro: w.start.intro },
  });
}
