import { describe, expect, it } from 'vitest';
import { WorldView, applyPatch, initialState } from '../proto/world.ts';
import { perceive, type WEvent } from '../proto/perception.ts';
import { findAddressee, isPureSpeech, parseInput } from '../proto/parse.ts';
import { s1 } from '../proto/scenarios/s1-archive-key.ts';
import { s2 } from '../proto/scenarios/s2-eavesdrop.ts';

function view1() {
  return new WorldView(s1.world, initialState(s1.world));
}

describe('rules', () => {
  it('locked archive door blocks movement until unlocked with the key', () => {
    const v = view1();
    expect(applyPatch(v, { op: 'move', who: 'detective', to: 'archive' }).ok).toBe(false);
    // Lydia has no key
    expect(applyPatch(v, { op: 'unlock', who: 'lydia', target: 'archive' }).ok).toBe(false);
    // Edgar has the key
    expect(applyPatch(v, { op: 'unlock', who: 'edgar', target: 'archive' }).ok).toBe(true);
    expect(applyPatch(v, { op: 'move', who: 'edgar', to: 'archive' }).ok).toBe(true);
    expect(v.locationOf('edgar')).toBe('archive');
  });

  it('cannot give what you do not hold; can put into an open container', () => {
    const v = view1();
    expect(applyPatch(v, { op: 'give', who: 'lydia', item: 'archive key', to: 'detective' }).ok).toBe(false);
    applyPatch(v, { op: 'move', who: 'edgar', to: 'study' });
    expect(applyPatch(v, { op: 'put', who: 'edgar', item: 'archive_key', into: 'desk drawer' }).ok).toBe(true);
    expect(v.state.itemPlace.archive_key).toEqual({ kind: 'item', id: 'desk_drawer' });
    expect(v.itemLocation('archive_key')).toBe('study');
    expect(v.itemHolder('archive_key')).toBeUndefined();
  });

  it('taking from a closed container opens it implicitly', () => {
    const v = view1();
    applyPatch(v, { op: 'move', who: 'edgar', to: 'study' });
    applyPatch(v, { op: 'put', who: 'edgar', item: 'archive_key', into: 'desk_drawer' });
    applyPatch(v, { op: 'close', who: 'edgar', target: 'desk drawer' });
    applyPatch(v, { op: 'move', who: 'detective', to: 'study' });
    // taking from a closed but unlocked container opens it implicitly
    expect(applyPatch(v, { op: 'take', who: 'detective', item: 'archive key' }).ok).toBe(true);
    expect(v.state.itemFlags.desk_drawer?.closed).toBe(false);
    expect(v.itemHolder('archive_key')).toBe('detective');
  });

  it('moves only between adjacent rooms, never through walls', () => {
    const v = new WorldView(s2.world, initialState(s2.world));
    expect(applyPatch(v, { op: 'move', who: 'sable', to: 'cellar' }).ok).toBe(false);
    expect(applyPatch(v, { op: 'move', who: 'sable', to: 'kitchen' }).ok).toBe(true);
    expect(applyPatch(v, { op: 'move', who: 'sable', to: 'cellar' }).ok).toBe(true);
  });
});

describe('perception', () => {
  it('hidden action behind a closed door: only the sound reaches the hall', () => {
    const v = view1();
    applyPatch(v, { op: 'move', who: 'edgar', to: 'study' });
    const ev: WEvent = {
      id: 'e1',
      turn: 1,
      actor: 'edgar',
      location: 'study',
      kind: 'hidden',
      text: 'Edgar hides the key in the drawer.',
      sound: 'a drawer being slammed shut',
    };
    const ps = perceive(v, ev);
    const by = Object.fromEntries(ps.map((p) => [p.charId, p]));
    expect(by.edgar?.channel).toBe('self');
    expect(by.lydia?.channel).toBe('sound');
    expect(by.lydia?.text).not.toMatch(/key/i);
    expect(by.detective?.text).toMatch(/drawer being slammed/);
  });

  it('speech behind a closed door is muffled; behind a wall it is not heard at all', () => {
    const v = new WorldView(s2.world, initialState(s2.world));
    const ev: WEvent = { id: 'e1', turn: 1, actor: 'brann', location: 'cellar', kind: 'speech', text: 'Midnight, at the north pier.', target: 'marta' };
    const ps = perceive(v, ev);
    const by = Object.fromEntries(ps.map((p) => [p.charId, p]));
    expect(by.marta?.channel).toBe('hearing');
    expect(by.pip?.channel).toBe('muffled');
    expect(by.pip?.text).not.toMatch(/midnight|pier/i);
    expect(by.sable).toBeUndefined();
    expect(by.ilse).toBeUndefined();
  });

  it('thoughts are perceived by nobody else', () => {
    const v = view1();
    const ps = perceive(v, { id: 'e', turn: 1, actor: 'lydia', location: 'hall', kind: 'thought', text: 'I must get my letters.' });
    expect(ps.map((p) => p.charId)).toEqual(['lydia']);
  });
});

describe('input parser', () => {
  it('splits speech, actions and thoughts', () => {
    const segs = parseInput('*I lean over the desk.* "Edgar, what is this?" (He is hiding something.)');
    expect(segs).toEqual([
      { kind: 'action', text: 'I lean over the desk.' },
      { kind: 'speech', text: 'Edgar, what is this?' },
      { kind: 'thought', text: 'He is hiding something.' },
    ]);
    expect(isPureSpeech(segs)).toBe(false);
    expect(isPureSpeech(parseInput('"Captain, tell me what you know." (She is hiding something)'))).toBe(true);
  });

  it('finds the addressee by first name', () => {
    expect(findAddressee('"Captain Ilse, what do you know?"', [{ id: 'ilse', name: 'Captain Ilse' }, { id: 'pip', name: 'Pip' }])).toBe('ilse');
    expect(findAddressee('"Pip. Anything strange?"', [{ id: 'ilse', name: 'Captain Ilse' }, { id: 'pip', name: 'Pip' }])).toBe('pip');
  });
});

import { simpleIntent, pathTo } from '../proto/intents.ts';
import { s4 } from '../proto/scenarios/s4-item-transfer.ts';

describe('programmatic intents', () => {
  it('recognises movement and paths; defers state-changing actions to the arbiter', () => {
    const v = view1();
    expect(simpleIntent(v, 'detective', 'I knock on the study door and step inside.')).toEqual({ kind: 'move', path: ['study'] });
    expect(simpleIntent(v, 'detective', 'I lean back against the wall and wait.')).toEqual({ kind: 'gesture' });
    expect(simpleIntent(v, 'detective', 'I take the archive key.')).toBeUndefined();
    // locked archive: unreachable → arbiter decides (failed attempt)
    expect(simpleIntent(v, 'detective', 'I walk into the archive.')).toBeUndefined();
    const g = new WorldView(s2.world, initialState(s2.world));
    expect(simpleIntent(g, 'sable', 'I get up, walk through the kitchen and go down the cellar stairs.')).toEqual({ kind: 'move', path: ['kitchen', 'cellar'] });
    expect(pathTo(g, 'common', 'cellar')).toEqual(['kitchen', 'cellar']);
    const p = new WorldView(s4.world, initialState(s4.world));
    expect(simpleIntent(p, 'dana', 'I walk around the counter and into the back room.')).toEqual({ kind: 'move', path: ['back'] });
    expect(simpleIntent(p, 'dana', 'I take the sealed envelope out of my coat and hand it to Tomas.')).toBeUndefined();
  });
});
