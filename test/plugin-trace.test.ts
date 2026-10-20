import { describe, expect, it } from 'vitest';
import { renderTurn } from '../plugin/src/panel.ts';
import { DEFAULT_SETTINGS, changesOf, processTurn, type Msg } from '../plugin/src/pipeline.ts';
import { TurnTrace } from '../plugin/src/trace.ts';
import { TraceStore, type KV } from '../plugin/src/traces.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import type { Span } from '../src/trace/trace.ts';

const prompts = PromptLibrary.load('prompts');

function kv(): KV & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return { data, get: async (k) => structuredClone(data.get(k)), set: async (k, v) => void data.set(k, structuredClone(v)), remove: async (k) => void data.delete(k) };
}

const story = (): Msg[] => [
  { role: 'system', content: 'RP CORE: write in third person.\n\nAniel is the Saintess of Crestia.\n\nLyra the angel reads every mind in the cathedral.' },
  { role: 'assistant', content: 'Aniel looked up. "Can I help you, traveller?"' },
  { role: 'user', content: '"Hello." I hope she is kind.' },
  { role: 'assistant', content: '"I am," she smiled.' },
  { role: 'user', content: '"Where is the train station?" I wonder if she can tell I am lost.' },
  { role: 'assistant', content: 'Narrator:' },
];

/** A turn with every kind of call: listeners, the desk, one earlier turn read, canon. */
async function tracedTurn() {
  const ask = async (prompt: string, kind: string) => {
    if (kind === 'listeners') return { text: JSON.stringify({ listeners: /reads every mind/.test(prompt) ? [{ name: 'Lyra', hears: 'all' }] : [] }), model: 'luna' };
    if (kind === 'canon') return JSON.stringify({ things: [{ term: 'train', status: 'absent', fact: 'No trains here.', confidence: 'high' }] });
    return JSON.stringify({ size: 'short', why: 'a question', spoke: true, private: ['I wonder if she can tell I am lost.', 'I hope she is kind.'].filter((x) => prompt.includes(x)), unseen: [], things: prompt.includes('train station') ? [{ term: 'train', said: true }] : [] });
  };
  const data = new Map<string, unknown>();
  const store = { get: async (k: string) => structuredClone(data.get(k)), set: async (k: string, v: unknown) => void data.set(k, structuredClone(v)) };
  const trace = new TurnTrace();
  const r = await processTurn(story(), { chatKey: 'c/1', chatName: 'Aniel · chat 1', turnNo: 2, playerText: story()[4]!.content }, { ask, store, prompts, trace }, DEFAULT_SETTINGS);
  return { r, spans: trace.spans() };
}

describe('the plugin trace', () => {
  it('records every call with what it was for, and every decision', async () => {
    const { r, spans } = await tracedTurn();
    const calls = spans.filter((s) => s.kind === 'llm');
    expect(calls.map((c) => c.name).sort()).toEqual(['canon', 'desk', 'desk:backfill', 'desk:listeners']);
    expect(calls).toHaveLength(r.report.calls);
    for (const c of calls) {
      expect(c.attrs.about).toEqual(expect.any(String));
      expect((c.attrs.messages as { content: string }[])[0]!.content.length).toBeGreaterThan(100);
      expect(c.attrs.content).toEqual(expect.any(String));
      expect(c.attrs.latencyMs).toEqual(expect.any(Number));
    }
    expect(calls.find((c) => c.name === 'desk:listeners')!.attrs.model).toBe('luna');
    expect(spans[0]!.name).toBe('turn');
    expect(spans.at(-1)!.name).toBe('turn.end');
    const out = spans.find((s) => s.name === 'request.out')!.attrs as { turn: number; changes: { i: number; added?: boolean }[] };
    expect(out.turn).toBe(4);
    expect(out.changes.map((c) => c.i)).toEqual([2, 4]);
  });

  it('a failed call keeps its error in the trace', async () => {
    const trace = new TurnTrace();
    await expect(trace.call('desk', 'this turn', 'prompt', async () => Promise.reject(new Error('429 rate limited')))).rejects.toThrow('429');
    expect(trace.spans()[0]).toMatchObject({ kind: 'llm', error: '429 rate limited' });
  });

  it('shows three levels: decisions, then each call and the request changes, then the full prompts', async () => {
    const { spans } = await tracedTurn();
    const brief = renderTurn(spans, 'brief');
    const debug = renderTurn(spans, 'debug');
    const all = renderTurn(spans, 'all');
    expect(brief).toMatch(/size short — a question/);
    expect(brief).toMatch(/train → absent/);
    expect(brief).toMatch(/Lyra — hears now; every thought/);
    expect(brief).not.toMatch(/desk:backfill/);
    expect(debug).toMatch(/calls  desk:backfill ← model .* an earlier turn \(request message #2\)/);
    expect(debug).toMatch(/calls  desk:listeners ← luna/);
    expect(debug).toMatch(/2 change\(s\) to the request/);
    expect(debug).toMatch(/\[Length of this reply: short/);
    expect(debug).not.toMatch(/Does anyone in this story perceive/);
    expect(all).toMatch(/Does anyone in this story perceive/);
    expect(all).toMatch(/the request as RisuAI gave it: 6 messages/);
    expect(brief.length).toBeLessThan(debug.length);
    expect(debug.length).toBeLessThan(all.length);
  });
});

describe('what the plugin changed in the request', () => {
  it('names changed messages and the one it added, even before a prefill', () => {
    const a: Msg[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'prefill' },
    ];
    expect(changesOf(a, a.map((m) => ({ ...m })))).toEqual([]);
    const b = [a[0]!, { role: 'user', content: 'u1 cut' }, { role: 'system', content: 'notes' }, a[2]!];
    expect(changesOf(a, b)).toEqual([
      { i: 1, role: 'user', before: 'u1', after: 'u1 cut' },
      { i: 2, role: 'system', after: 'notes', added: true },
    ]);
    expect(changesOf(a, [...a, { role: 'system', content: 'notes' }])).toEqual([{ i: 3, role: 'system', after: 'notes', added: true }]);
  });
});

describe('the trace store', () => {
  const entry = (id: string, chat = 'c/1') => ({ id, at: '2026-10-20T10:00:00.000Z', chat, turn: 1, cut: [], unseen: [], unmatched: [], backfilled: 0, listeners: '', canon: [], notesAt: 'turn' as const, calls: 1, ms: 10, errors: [] });
  const spans = (id: string): Span[] => [{ id: `${id}.1`, traceId: id, kind: 'note', name: 'turn', startedAt: 1, endedAt: 1, attrs: {}, events: [] }];

  it('keeps the last turns, newest first, and drops the spans of the rest', async () => {
    const store = kv();
    let cap = 2;
    const t = new TraceStore(store, () => cap);
    for (const id of ['a', 'b', 'c']) await t.add(entry(id), spans(id));
    expect((await t.index()).map((e) => e.id)).toEqual(['c', 'b']);
    expect(store.data.has('ro.trace.a')).toBe(false);
    expect(await t.spans('b')).toHaveLength(1);
    cap = 5;
    await t.add(entry('d', 'c/2'), spans('d'));
    expect((await t.index()).map((e) => e.id)).toEqual(['d', 'c', 'b']);
  });

  it('exports JSONL in the server trace format: a header, then each turn oldest first', async () => {
    const t = new TraceStore(kv(), () => 10);
    for (const [id, chat] of [['a', 'c/1'], ['b', 'c/2'], ['c', 'c/1']] as const) await t.add(entry(id, chat), spans(id));
    const all = await t.exportJsonl({}, { version: '0.2.0' });
    const lines = all.text.trim().split('\n').map((l) => JSON.parse(l) as Span);
    expect(lines[0]).toMatchObject({ kind: 'note', name: 'plugin.info', attrs: { version: '0.2.0' } });
    expect(lines.slice(1).map((s) => s.traceId)).toEqual(['a', 'b', 'c']);
    const one = await t.exportJsonl({ chatKey: 'c/1', last: 1 }, {});
    expect(one.turns).toBe(1);
    expect(one.text.trim().split('\n').slice(1).map((l) => (JSON.parse(l) as Span).traceId)).toEqual(['c']);
    await t.clear();
    expect(await t.index()).toEqual([]);
  });
});

describe("the player's notes", () => {
  it('are collected from the chat with the message they are on, and kept out of every request', async () => {
    const { collectComments, stripNotes, withoutComments } = await import('../plugin/src/comments.ts');
    const chat = [
      { role: 'char', data: 'Aniel smiled. {{comment::too sweet, she is shy at first}}' },
      { role: 'user', data: '{{// test the canon}}"Is there a train?" I ask.' },
      { role: 'char', data: 'No notes here {{char}}.' },
    ];
    expect(collectComments(chat)).toEqual([
      { i: 0, role: 'char', text: 'too sweet, she is shy at first', kind: 'comment', excerpt: 'Aniel smiled.' },
      { i: 1, role: 'user', text: 'test the canon', kind: 'slash', excerpt: '"Is there a train?" I ask.' },
    ]);
    expect(withoutComments(chat[1]!.data)).toBe('"Is there a train?" I ask.');
    const req = [{ role: 'user', content: '{{// test}}"Hi." {{getvar::x}}' }, { role: 'system', content: 'Keep {{this}} as is' }];
    const out = stripNotes(req);
    expect(out[0]!.content).toBe('"Hi." {{getvar::x}}');
    expect(out[1]).toBe(req[1]);
    expect(stripNotes(req.slice(1))).toEqual(req.slice(1));
  });

  it('go to the trace of the next turn once, and the turn is still found by the text without them', async () => {
    const data = new Map<string, unknown>();
    const store = { get: async (k: string) => structuredClone(data.get(k)), set: async (k: string, v: unknown) => void data.set(k, structuredClone(v)) };
    const ask = async (_p: string, kind: string) => (kind === 'listeners' ? '{"listeners":[]}' : JSON.stringify({ size: 'medium', why: 'x', spoke: true, private: [], unseen: [], things: [] }));
    const comments = [{ i: 0, role: 'char', text: 'too long', kind: 'comment' as const, excerpt: 'Aniel smiled.' }];
    const msgs: Msg[] = [{ role: 'system', content: 'card' }, { role: 'assistant', content: 'Aniel smiled.' }, { role: 'user', content: '"Hi."' }];
    const run = async () => {
      const trace = new TurnTrace();
      await processTurn(msgs, { chatKey: 'c/1', playerText: '"Hi."', comments }, { ask, store, prompts, trace }, DEFAULT_SETTINGS);
      return trace.spans().filter((s) => s.name === 'player.comment');
    };
    expect((await run()).map((s) => s.attrs.text)).toEqual(['too long']);
    expect(await run()).toEqual([]);
    const { renderTurn: render } = await import('../plugin/src/panel.ts');
    const t = new TurnTrace();
    t.note('player.comment', comments[0]!);
    expect(render(t.spans(), 'brief')).toMatch(/your note on message #0 \(the answer\): too long/);
  });

  it('a size chosen in the panel replaces the desk’s for that message', async () => {
    const { fnv } = await import('../plugin/src/pipeline.ts');
    const data = new Map<string, unknown>([['ro.chat.c/1', { sizes: { [fnv('"Hi."')]: 'long' } }]]);
    const store = { get: async (k: string) => structuredClone(data.get(k)), set: async (k: string, v: unknown) => void data.set(k, structuredClone(v)) };
    const ask = async (_p: string, kind: string) => (kind === 'listeners' ? '{"listeners":[]}' : JSON.stringify({ size: 'short', why: 'a greeting', spoke: true, private: [], unseen: [], things: [] }));
    const msgs: Msg[] = [{ role: 'system', content: 'card' }, { role: 'assistant', content: 'Aniel smiled.' }, { role: 'user', content: '"Hi."' }];
    const r = await processTurn(msgs, { chatKey: 'c/1', playerText: '"Hi."' }, { ask, store, prompts }, DEFAULT_SETTINGS);
    expect(r.messages[2]!.content).toContain('[Length of this reply: long');
    expect(r.report).toMatchObject({ size: 'long', why: 'yours (the desk said short)' });
    expect((data.get('ro.chat.c/1') as { last: { size: string; key: string } }).last).toMatchObject({ size: 'short', key: fnv('"Hi."') });
  });
});
