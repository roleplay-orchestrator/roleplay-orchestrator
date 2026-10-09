/**
 * Programmatic perception (FR-K3, FR-K4, FR-K5): who perceives an event, through which
 * channel, and in which version. No model calls.
 */
import type { WorldView } from './world.ts';

export type EventKind = 'speech' | 'action' | 'hidden' | 'thought' | 'world';

export interface WEvent {
  id: string;
  turn: number;
  /** Character id, or null for world events. */
  actor: string | null;
  location: string;
  kind: EventKind;
  /** Canonical third-person text. For speech: the spoken words only. */
  text: string;
  /** Addressee (char id). */
  target?: string;
  whisper?: boolean;
  loud?: boolean;
  /** Audible side effect for those who can hear but not see ("a drawer slams shut"). */
  sound?: string;
  /** Set for scripted or arbiter-generated events. */
  origin?: 'player' | 'npc' | 'script' | 'arbiter' | 'system';
}

export type Channel = 'self' | 'sight' | 'hearing' | 'muffled' | 'sound';

export interface Perceived {
  eventId: string;
  turn: number;
  charId: string;
  channel: Channel;
  /** The event as this character experienced it. */
  text: string;
}

type Link = { via: 'same' | 'open' | 'door-open' | 'door-closed' | 'wall' | 'window' };

function linkBetween(view: WorldView, from: string, to: string): Link | undefined {
  if (from === to) return { via: 'same' };
  const ex = view.loc(from).exits.find((e) => e.to === to) ?? view.loc(to).exits.find((e) => e.to === from);
  if (!ex) return undefined;
  if (ex.via === 'open') return { via: 'open' };
  if (ex.via === 'wall') return { via: 'wall' };
  if (ex.via === 'window') return { via: 'window' };
  const d = view.door(from, to);
  return { via: d?.state === 'open' ? 'door-open' : 'door-closed' };
}

function name(view: WorldView, id: string | null | undefined): string {
  if (!id) return 'someone';
  return view.char(id).name;
}

function mentionsActor(view: WorldView, ev: WEvent): boolean {
  if (!ev.actor) return true;
  const n = view.char(ev.actor).name.toLowerCase();
  const first = n.split(/\s+/).pop()!;
  const t = ev.text.toLowerCase();
  return t.includes(n) || t.includes(first);
}

/** Renders the canonical description of an event (director view). */
export function canonicalText(view: WorldView, ev: WEvent): string {
  const who = name(view, ev.actor);
  switch (ev.kind) {
    case 'speech': {
      const to = ev.target ? ` to ${name(view, ev.target)}` : '';
      const how = ev.whisper ? ' (whispering)' : ev.loud ? ' (loudly)' : '';
      return `${who}${to}${how}: "${ev.text}"`;
    }
    case 'thought':
      return `${who} (thinking): ${ev.text}`;
    case 'hidden':
      return `${who} (secretly): ${ev.text}`;
    case 'world':
      return ev.text;
    default:
      return mentionsActor(view, ev) ? ev.text : `${who}: ${ev.text}`;
  }
}

/**
 * Computes perceptions of an event for every character in the world (including the actor).
 * Characters not listed perceive nothing.
 */
export function perceive(view: WorldView, ev: WEvent): Perceived[] {
  const out: Perceived[] = [];
  const locName = view.loc(ev.location).name;
  const push = (charId: string, channel: Channel, text: string) =>
    out.push({ eventId: ev.id, turn: ev.turn, charId, channel, text });

  for (const c of view.def.characters) {
    const cid = c.id;
    if (cid === ev.actor) {
      push(cid, 'self', `(you) ${canonicalText(view, ev)}`);
      continue;
    }
    const where = view.locationOf(cid);
    const link = linkBetween(view, where, ev.location);
    if (!link) continue;
    const who = name(view, ev.actor);
    switch (ev.kind) {
      case 'thought':
        break; // never perceived by others
      case 'hidden': {
        // Not seen by anyone; only its sound may carry.
        if (ev.sound) {
          if (link.via === 'same') push(cid, 'sound', `You hear ${ev.sound} nearby, but you don't see what caused it.`);
          else if (link.via === 'open' || link.via === 'door-open' || link.via === 'door-closed')
            push(cid, 'sound', `You hear ${ev.sound} from the ${locName}.`);
          else if (ev.loud && link.via === 'wall') push(cid, 'sound', `Through the wall you faintly hear ${ev.sound}.`);
        }
        break;
      }
      case 'speech': {
        if (link.via === 'same') {
          if (ev.whisper && ev.target !== cid) push(cid, 'sight', `${who} whispers something to ${name(view, ev.target)}; you can't make out the words.`);
          else push(cid, 'hearing', canonicalText(view, ev));
        } else if (link.via === 'open' || link.via === 'door-open') {
          if (!ev.whisper) push(cid, 'hearing', `From the ${locName}: ${canonicalText(view, ev)}`);
        } else if (link.via === 'door-closed') {
          if (!ev.whisper)
            push(
              cid,
              'muffled',
              ev.loud
                ? `A raised voice comes from behind the door to the ${locName}, but you can't make out the words.`
                : `You hear muffled voices from the ${locName}; you can't make out the words.`,
            );
        } else if (link.via === 'wall' && ev.loud) {
          push(cid, 'muffled', `Faint raised voices come through the wall from the ${locName}.`);
        }
        break;
      }
      case 'action':
      case 'world': {
        if (link.via === 'same') push(cid, 'sight', canonicalText(view, ev));
        else if (link.via === 'open' || link.via === 'door-open') push(cid, 'sight', `In the ${locName}: ${canonicalText(view, ev)}`);
        else if (link.via === 'window') push(cid, 'sight', `Through the window, in the ${locName}: ${canonicalText(view, ev)}`);
        else if (ev.sound && link.via === 'door-closed') push(cid, 'sound', `You hear ${ev.sound} from the ${locName}.`);
        else if (ev.sound && ev.loud && link.via === 'wall') push(cid, 'sound', `Through the wall you hear ${ev.sound}.`);
        break;
      }
    }
  }
  return out;
}

/** Perception of someone arriving into a location (after a move patch). */
export function perceiveArrival(view: WorldView, turn: number, eventId: string, who: string, from: string, to: string): Perceived[] {
  const out: Perceived[] = [];
  for (const cid of view.charsAt(to)) {
    if (cid === who) continue;
    out.push({ eventId, turn, charId: cid, channel: 'sight', text: `${name(view, who)} enters from the ${view.loc(from).name}.` });
  }
  return out;
}
