/**
 * Programmatic intent recognition for simple player actions — replaces the arbiter call
 * when the action is only movement or a gesture without state effects.
 */
import type { WorldView } from './world.ts';

const MOVE_VERBS =
  /\b(go|goes|going|went|walk|walks|walking|stroll|step|steps|stepping|enter|enters|entering|head|heads|heading|move|moves|return|returns|climb|climbs|descend|descends|run|runs|slip|slips|cross|crosses|come|comes|hurry|hurries|rush|rushes|wander|wanders|proceed|proceeds|duck|ducks|make my way|makes? (?:his|her|their) way|follow|follows)\b/i;

/** Verbs that change world state or may reveal hidden things — those need the arbiter. */
const STATE_VERBS =
  /\b(take|takes|took|grab|grabs|pick|picks|give|gives|gave|hand|hands|pass|passes|put|puts|place|places|drop|drops|hide|hides|hid|open|opens|close|closes|shut|shuts|lock|locks|unlock|unlocks|search|searches|rummage|rummages|steal|steals|pocket|pockets|slide|slides|toss|tosses|throw|throws|break|breaks|force|forces|pry|pries|dig|digs|bury|buries|read|reads|examine|examines|inspect|inspects|check|checks|look (?:in|inside|under|behind|through)|pull|pulls|push|pushes|light|lights|attack|attacks|hit|hits|stab|stabs|shoot|shoots|kill|kills|tie|ties|untie|unties|use|uses|drink|drinks|eat|eats|buy|buys|sell|sells|pay|pays)\b/i;

export function mentionsItem(view: WorldView, text: string): boolean {
  const lower = text.toLowerCase();
  return view.def.items.some((i) => {
    const name = i.name.toLowerCase();
    if (lower.includes(name)) return true;
    // significant head noun of the item name ("envelope" in "sealed envelope")
    const words = name.split(/\s+/).filter((w) => w.length > 3 && !['with', 'from', 'marked', 'bundle'].includes(w));
    const head = words[words.length - 1];
    return head ? new RegExp(`\\b${head}s?\\b`).test(lower) : false;
  });
}

/** Locations mentioned in the text, in order of appearance (by name or id). */
export function mentionedLocations(view: WorldView, text: string): string[] {
  const lower = text.toLowerCase();
  const hits: { id: string; pos: number }[] = [];
  for (const l of view.def.locations) {
    const names = [l.name.toLowerCase(), l.id.toLowerCase()];
    // also the last word of multi-word names ("cellar" for "the cellar", "kitchen" for "farmhouse kitchen")
    const parts = l.name.toLowerCase().split(/\s+/);
    if (parts.length > 1) names.push(parts[parts.length - 1]!);
    let best = -1;
    for (const n of names) {
      const m = new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).exec(lower);
      if (m && (best < 0 || m.index < best)) best = m.index;
    }
    if (best >= 0) hits.push({ id: l.id, pos: best });
  }
  return hits.sort((a, b) => a.pos - b.pos).map((h) => h.id);
}

/** Shortest passable path (BFS) — locked doors and walls block. */
export function pathTo(view: WorldView, from: string, to: string): string[] | undefined {
  if (from === to) return [];
  const prev = new Map<string, string>();
  const queue = [from];
  const seen = new Set([from]);
  while (queue.length) {
    const cur = queue.shift()!;
    for (const e of view.loc(cur).exits) {
      if (e.via === 'wall' || e.via === 'window') continue;
      if (e.via === 'door' && view.door(cur, e.to)?.state === 'locked') continue;
      if (seen.has(e.to)) continue;
      seen.add(e.to);
      prev.set(e.to, cur);
      if (e.to === to) {
        const path = [to];
        let p = cur;
        while (p !== from) {
          path.unshift(p);
          p = prev.get(p)!;
        }
        return path;
      }
      queue.push(e.to);
    }
  }
  return undefined;
}

export interface SimpleIntent {
  kind: 'move' | 'gesture';
  /** For moves: the rooms to walk through, in order. */
  path?: string[];
}

/**
 * Classifies one action segment. Returns undefined when the action may change state
 * or reveal hidden things (the arbiter must decide).
 */
export function simpleIntent(view: WorldView, who: string, text: string): SimpleIntent | undefined {
  if (STATE_VERBS.test(text) || mentionsItem(view, text)) return undefined;
  const here = view.locationOf(who);
  if (MOVE_VERBS.test(text)) {
    const targets = mentionedLocations(view, text).filter((l) => l !== here);
    // "knock on the study door and step inside" → the room behind the mentioned door
    const target = targets[targets.length - 1];
    if (target) {
      const path = pathTo(view, here, target);
      if (path) return { kind: 'move', path };
      return undefined; // blocked or unreachable: let the arbiter turn it into a failed attempt
    }
  }
  return { kind: 'gesture' };
}
