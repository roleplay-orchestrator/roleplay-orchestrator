import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatStore, absorb, addPoint, dropThing, playerSettled, undropThing } from '../src/server/chats.ts';
import type { CanonRow } from '../src/engine/canon.ts';

type Msg = { role: 'user' | 'assistant'; text: string };
const greeting: Msg = { role: 'assistant', text: 'The bell over the shop door rang.' };
const turns = (n: number, tag = ''): Msg[] => Array.from({ length: n }, (_, i): Msg[] => [{ role: 'user', text: `${tag}I ask about thing ${i}.` }, { role: 'assistant', text: `${tag}She answers about thing ${i}.` }]).flat();
const row = (term: string): CanonRow => ({ term, status: 'absent', fact: `Nobody here knows a ${term}.`, keepOut: [], heard: [], source: 'auto', confidence: 'high', at: 'k' });

describe('chats of the compat server', () => {
  it('recognizes a chat while the frontend slides its window, with or without a pinned greeting', () => {
    const store = new ChatStore();
    const all = [greeting, ...turns(10)];
    const first = store.match(all.slice(0, 2), 'shop').chat;
    // RisuAI: the greeting stays, a window of the last six messages slides over the rest.
    for (let i = 4; i <= all.length; i += 2) expect(store.match([greeting, ...all.slice(Math.max(1, i - 6), i)], 'shop').chat.id).toBe(first.id);
    // SillyTavern: the greeting goes too.
    const st = new ChatStore();
    const id = st.match(all.slice(0, 2), 'shop').chat.id;
    for (let i = 4; i <= all.length; i += 2) expect(st.match(all.slice(Math.max(0, i - 6), i), 'shop').chat.id).toBe(id);
    // Another chat on the same greeting; while the first chat had only a few answers, a rewritten first line was
    // taken for a restart of it.
    const fresh = new ChatStore();
    const young = fresh.match([greeting, { role: 'user', text: 'My first line.' }], 'shop').chat;
    young.answers = 1;
    expect(fresh.match([greeting, { role: 'user', text: 'My first line, rewritten.' }], 'shop').chat.id).toBe(young.id);
    first.answers = 10;
    const other = store.match([greeting, { role: 'user', text: 'A different first line.' }], 'shop').chat;
    expect(other.id).not.toBe(first.id);
    expect(store.list()).toHaveLength(2);
    // An opening alone is not stored.
    store.match([{ role: 'assistant', text: 'Another card entirely.' }], 'x');
    expect(store.list()).toHaveLength(2);
  });

  it('keeps chats on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ro-chats-'));
    const a = new ChatStore(dir);
    const c = a.match([greeting, ...turns(2)], 'shop').chat;
    addPoint(c, 'the shop has no back door', 'chat');
    a.save(c);
    const b = new ChatStore(dir);
    const again = b.match([greeting, ...turns(3).slice(2)], 'shop').chat;
    expect(again.id).toBe(c.id);
    expect(again.points.map((p) => p.text)).toEqual(['the shop has no back door']);
    expect(b.remove(c.id)).toBe(true);
    expect(new ChatStore(dir).list()).toHaveLength(0);
  });

  it('takes in commands once, a point replaces a decision about the thing it names, a drop forgets it', () => {
    const store = new ChatStore();
    const msgs: Msg[] = [greeting, { role: 'user', text: '"Is the train late?" ((canon: trains run only in the capital)) ((canon-drop: kettle))' }];
    const m = store.match(msgs, 'shop');
    m.chat.canon = [row('train'), row('kettle'), row('phone')];
    absorb(m.chat, msgs, m.keys, m.fresh);
    expect(m.chat.canon.map((r) => r.term)).toEqual(['phone']);
    expect(m.chat.points.map((p) => p.text)).toEqual(['trains run only in the capital']);
    expect(m.chat.dropped).toEqual(['kettle']);
    expect(playerSettled(m.chat, 'train')).toBe(true);
    expect(playerSettled(m.chat, 'kettle')).toBe(true);
    expect(playerSettled(m.chat, 'phone')).toBe(false);
    // The same message again (a regenerated answer) changes nothing.
    const again = store.match(msgs, 'shop');
    expect(again.fresh.size).toBe(0);
    expect(absorb(again.chat, msgs, again.keys, again.fresh)).toBe(false);
    expect(addPoint(m.chat, 'Trains run only in the capital', 'admin')).toBe(false);
    expect(dropThing(m.chat, 'capital')).toBe(true);
    expect(m.chat.points).toEqual([]);
    expect(undropThing(m.chat, 'kettle')).toBe(true);
    expect(playerSettled(m.chat, 'kettle')).toBe(false);
  });

  it('adds what the player says aloud to the decided things', () => {
    const store = new ChatStore();
    const msgs: Msg[] = [greeting, { role: 'user', text: 'I hum. "My phone is dead."' }];
    const m = store.match(msgs, 'shop');
    m.chat.canon = [row('phone')];
    absorb(m.chat, msgs, m.keys, m.fresh);
    expect(m.chat.canon[0]!.heard).toEqual(['"My phone is dead."']);
  });
});

describe('file cache', () => {
  it('keeps entries across restarts and survives a torn last line', async () => {
    const { FileCache } = await import('../src/server/cache.ts');
    const { appendFileSync } = await import('node:fs');
    const f = join(mkdtempSync(join(tmpdir(), 'ro-cache-')), 'x.jsonl');
    const a = new FileCache<number[]>(f, 2);
    a.set('k1', [1]);
    a.set('k2', [2]);
    a.set('k3', [3]);
    expect([...a.keys()]).toEqual(['k2', 'k3']);
    appendFileSync(f, '["k4", [4');
    const b = new FileCache<number[]>(f, 2);
    expect(b.get('k3')).toEqual([3]);
    expect(b.has('k4')).toBe(false);
    expect(b.size).toBe(2);
  });
});
