/// <reference lib="dom" />
/**
 * The plugin's page inside its own iframe (shown full screen by RisuAI; docs/plugin.md, "Панель"). Tabs:
 *   - Turns: what the plugin did on each recent turn, at the level of detail chosen (the server's live log presets);
 *   - This chat: who hears the player's thoughts, the player's points, the canon (each decision can be forgotten);
 *   - Trace: export of the recorded turns as a file or as text;
 *   - Settings.
 */
import { PrettyLog, parseShow } from '../../src/trace/pretty.ts';
import type { CanonRow } from '../../src/engine/canon.ts';
import type { PlayerComment } from './comments.ts';
import type { ChatMemory, Settings, Size } from './pipeline.ts';
import { STORY_RULES, type StoryMemory, type Thread } from './story.ts';
import type { Primer, PrimerOptions } from './world.ts';
import type { TraceEntry, TraceStore } from './traces.ts';

export type Level = 'brief' | 'debug' | 'all';
export type All = Settings & { enabled: boolean; level: Level; traceTurns: number };

export interface ChatView {
  key: string;
  name: string;
  comments: PlayerComment[];
  memory: Partial<ChatMemory> | undefined;
}

/** A world guide kept for a character (pluginStorage `ro.world.<character>`). */
export type WorldSaved = Primer & { who: string; language: string; at: string };

export interface PanelDeps {
  version: string;
  /** RisuAI's colour scheme (getColorScheme), so the page looks like the app around it. */
  theme?: Record<string, unknown>;
  settings: All;
  traces: TraceStore;
  /** Where the traces live: "device" (local plugin storage) or "save" (synced with the RisuAI save). */
  traceHome: 'device' | 'save';
  chat(): Promise<ChatView>;
  save(next: Partial<All>): Promise<void>;
  /** Changes a chat's memory (canon, points, sizes) and stores it. */
  editChat(chatKey: string, change: (m: ChatMemory) => void): Promise<void>;
  /** The world as a local knows it, for the character open now (world.ts). */
  world: {
    current(): Promise<{ id: string; name: string; saved?: WorldSaved }>;
    write(o: Omit<PrimerOptions, 'progress'>, progress: (done: number, total: number) => void): Promise<WorldSaved>;
  };
  /** Story threads of the chat open now (story.ts). */
  story: {
    load(): Promise<{ key: string; name: string; story: StoryMemory }>;
    edit(chatKey: string, change: (s: StoryMemory) => void): Promise<void>;
  };
  /** The first line of an export: version, settings, the chats' memory. */
  exportHeader(chatKey?: string): Promise<Record<string, unknown>>;
  close(): void;
}

const LEVELS: { id: Level; label: string; hint: string }[] = [
  { id: 'brief', label: 'Summary', hint: 'what was decided: size, cut, canon, who hears thoughts, errors' },
  { id: 'debug', label: 'Calls', hint: '+ every model call (what it was for, how long) and what changed in the request' },
  { id: 'all', label: 'Everything', hint: '+ the full prompts, the raw answers and the whole request as RisuAI gave it' },
];

const esc = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const CSS = `
:root{--bg:#16161c;--card:#1f1f28;--input:#111116;--line:#33333f;--text:#e8e5de;--muted:#9a968d;--accent:#c9b88a;--err:#e0896a;--button:#2c2c38}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,sans-serif;-webkit-text-size-adjust:100%}
.top{position:sticky;top:0;z-index:2;background:var(--bg);border-bottom:1px solid var(--line);padding:10px 12px 0}
.head{display:flex;justify-content:space-between;align-items:center;gap:8px}
.head h1{font-size:16px;margin:0;font-weight:600}.head .ver{color:var(--muted);font-size:12px;margin-left:6px;font-weight:400}
.tabs{display:flex;gap:2px;margin-top:8px;overflow-x:auto;scrollbar-width:none}.tabs::-webkit-scrollbar{display:none}
.tabs button{border:0;border-bottom:2px solid transparent;border-radius:0;background:none;padding:9px 12px;color:var(--muted);white-space:nowrap;min-height:40px}
.tabs button.on{color:var(--text);border-bottom-color:var(--accent)}
.wrap{max-width:820px;margin:0 auto;padding:12px 12px 64px}
h3{font-size:12px;margin:22px 0 6px;color:var(--accent);text-transform:uppercase;letter-spacing:.06em}
p{margin:6px 0 10px}
label{display:flex;gap:8px;align-items:center;margin:9px 0;flex-wrap:wrap}
input[type=checkbox]{width:18px;height:18px;accent-color:var(--accent);flex:none;margin:2px 0 0}
label:has(> input[type=checkbox]){flex-wrap:nowrap;align-items:flex-start}
input[type=text],input[type=number],select,textarea{background:var(--input);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:8px;font-size:15px;max-width:100%}
input[type=text]{width:100%}input[type=number]{width:84px}select{min-height:38px}
textarea{width:100%;height:55vh;font:11px/1.35 ui-monospace,monospace}
button{background:var(--button);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:8px 14px;font-size:14px;min-height:38px}
button.primary{border-color:var(--accent);color:var(--accent)}button:disabled{opacity:.5}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.muted{color:var(--muted)}.err{color:var(--err)}.small{font-size:13px}
code{background:var(--input);border-radius:4px;padding:0 4px;font-size:13px}
details.turn{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:8px 0}
details.turn>summary{cursor:pointer;padding:9px 11px;list-style:none;font-size:14px}
details.turn>summary::-webkit-details-marker{display:none}
details.turn[open]>summary{border-bottom:1px solid var(--line)}
pre.log{margin:0;padding:8px 10px;white-space:pre-wrap;word-break:break-word;font:12px/1.45 ui-monospace,monospace;max-height:70vh;overflow:auto}
.pill{display:inline-block;border:1px solid var(--line);border-radius:10px;padding:0 7px;margin-right:4px;font-size:12px}
.item{display:flex;gap:8px;align-items:flex-start;border-top:1px solid var(--line);padding:9px 0}.item>div{flex:1;min-width:0}
.item textarea{height:auto;margin:6px 0;font:14px/1.45 system-ui,sans-serif}.item input[type=text]{margin:6px 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:9px 11px}
`;

let tab = 'turns';

function summaryLine(e: TraceEntry): string {
  const bits = [
    `<span class="muted">${esc(e.at.slice(11, 19))}</span>`,
    e.chatName ? esc(e.chatName) : '',
    e.turnNo ? `#${e.turnNo}` : '',
    e.skipped ? `<span class="muted">${e.skipped.startsWith('story threads') ? 'story threads, written in the background' : `skipped: ${esc(e.skipped)}`}</span>` : '',
    e.size ? `<span class="pill">${esc(e.size)}</span>` : '',
    e.cut.length ? `<span class="pill">cut ${e.cut.length}</span>` : '',
    e.canon.length ? `<span class="pill">canon ${e.canon.length}</span>` : '',
    `<span class="muted">${e.calls} call(s), ${(e.ms / 1000).toFixed(1)} s</span>`,
    e.errors.length ? `<span class="err">⚠ ${e.errors.length}</span>` : '',
  ];
  return bits.filter(Boolean).join(' · ');
}

/** The spans of a turn as the server's live log would print them at this level. */
export function renderTurn(spans: unknown[], level: Level): string {
  let text = '';
  const log = new PrettyLog((t) => (text += t), { show: parseShow(level), width: level === 'brief' ? 160 : 400 });
  for (const s of spans) log.replay(s as Parameters<PrettyLog['replay']>[0]);
  // A phone screen: the turn's time is in its summary, and the terminal's deep indent wastes the width.
  return text
    .replace(/^\n+/, '')
    .replace(/^\d\d:\d\d:\d\d /gm, '')
    .replace(/^ {16}/gm, '   ');
}

export function download(doc: Document, name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = doc.createElement('a');
  a.href = url;
  a.download = name;
  doc.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function copy(doc: Document, area: HTMLTextAreaElement): Promise<boolean> {
  area.focus();
  area.select();
  try {
    if (doc.execCommand('copy')) return true;
  } catch {
    // Older API refused; try the clipboard below.
  }
  try {
    await navigator.clipboard.writeText(area.value);
    return true;
  } catch {
    return false;
  }
}

/** RisuAI's colours as the page's variables; anything but a plain colour value is ignored. */
export function themeCss(t: Record<string, unknown> | undefined): string {
  if (!t) return '';
  const ok = (v: unknown) => typeof v === 'string' && /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([\d\s.,%/-]+\)|[a-z]{3,20})$/i.test(v.trim());
  const map: [string, string][] = [
    ['bgcolor', '--bg'],
    ['darkbg', '--card'],
    ['darkbg', '--input'],
    ['borderc', '--line'],
    ['textcolor', '--text'],
    ['textcolor2', '--muted'],
    ['draculared', '--err'],
    ['darkbutton', '--button'],
  ];
  const vars = map.filter(([k]) => ok(t[k])).map(([k, v]) => `${v}:${String(t[k]).trim()}`);
  return vars.length ? `:root{${vars.join(';')}}` : '';
}

export async function renderPanel(doc: Document, d: PanelDeps): Promise<void> {
  const s = d.settings;
  doc.head.innerHTML = `<meta name="viewport" content="width=device-width,initial-scale=1"><style>${CSS}${themeCss(d.theme)}</style>`;
  const tabs = [
    ['turns', 'Turns'],
    ['chat', 'This chat'],
    ['world', 'World'],
    ['story', 'Story'],
    ['trace', 'Trace'],
    ['settings', 'Settings'],
  ];
  doc.body.innerHTML = `<div class="top"><div class="head"><h1>Roleplay Orchestrator<span class="ver">${esc(d.version)}</span></h1><button id="close">Close</button></div>
  <div class="tabs">${tabs.map(([id, name]) => `<button data-tab="${id}" class="${tab === id ? 'on' : ''}">${name}</button>`).join('')}</div></div>
  <div class="wrap" id="body"></div>`;
  const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => doc.getElementById(id) as T;
  $('close').onclick = () => d.close();
  for (const b of Array.from(doc.querySelectorAll<HTMLButtonElement>('button[data-tab]'))) {
    b.onclick = () => {
      tab = b.dataset.tab!;
      void renderPanel(doc, d);
    };
  }
  const body = $<HTMLDivElement>('body');

  if (tab === 'turns') {
    const entries = await d.traces.index();
    const level = LEVELS.find((l) => l.id === s.level) ?? LEVELS[0]!;
    body.innerHTML = `<div class="row"><label>Detail <select id="level">${LEVELS.map((l) => `<option value="${l.id}" ${l.id === level.id ? 'selected' : ''}>${l.label}</option>`).join('')}</select></label></div>
    <div class="muted small">${esc(level.hint)}</div>
    ${entries.length ? entries.map((e, i) => `<details class="turn" data-id="${esc(e.id)}" ${i === 0 ? 'open' : ''}><summary>${summaryLine(e)}</summary><pre class="log">…</pre></details>`).join('') : '<p class="muted">Nothing yet: send a message in a chat.</p>'}`;
    $<HTMLSelectElement>('level').onchange = async () => {
      await d.save({ level: $<HTMLSelectElement>('level').value as Level });
      await renderPanel(doc, d);
    };
    const fill = async (el: HTMLDetailsElement) => {
      const pre = el.querySelector('pre')!;
      if (pre.dataset.done) return;
      pre.dataset.done = '1';
      const spans = await d.traces.spans(el.dataset.id!);
      const e = entries.find((x) => x.id === el.dataset.id);
      pre.textContent = spans.length ? renderTurn(spans, level.id) : `No trace kept for this turn.${e?.errors.length ? `\nErrors: ${e.errors.join('\n')}` : ''}`;
    };
    for (const el of Array.from(doc.querySelectorAll<HTMLDetailsElement>('details.turn'))) {
      el.addEventListener('toggle', () => el.open && void fill(el));
      if (el.open) void fill(el);
    }
    return;
  }

  if (tab === 'chat') {
    const chat = await d.chat();
    const m = chat.memory ?? {};
    const canon = (m.canon ?? []) as CanonRow[];
    const points = m.points ?? [];
    const listeners = m.listeners ?? [];
    const last = m.last;
    const mine = last ? m.sizes?.[last.key] : undefined;
    const edit = async (change: (x: ChatMemory) => void) => {
      await d.editChat(chat.key, change);
      await renderPanel(doc, d);
    };
    const sizeOption = (v: string, label: string) => `<option value="${v}" ${(mine ?? '') === v ? 'selected' : ''}>${label}</option>`;
    body.innerHTML = `<div class="muted small">${esc(chat.name || 'no chat open')}</div>
    <h3>Last turn</h3>
    ${
      last
        ? `<div class="card"><div class="muted small">«${esc(last.excerpt)}${last.excerpt.length >= 160 ? '…' : ''}»</div>
      <label>Reply size <select id="size">${sizeOption('', `as the desk decided${last.size ? ` (${last.size})` : ''}`)}${sizeOption('short', 'short')}${sizeOption('medium', 'medium')}${sizeOption('long', 'long')}</select></label>
      <div class="muted small">${last.why ? `Desk: ${esc(last.why)}. ` : ''}Takes effect when you swipe or regenerate the answer to this message.</div></div>`
        : '<div class="muted">No turn in this chat yet.</div>'
    }
    <h3>Canon</h3>
    <div class="muted small">What this world makes of things the player named or showed. Change a decision and it becomes yours; forget one and it is never decided again in this chat.</div>
    ${
      canon.length
        ? canon
            .map(
              (r, i) => `<div class="item"><div><b>${esc(r.term)}</b>${last?.canon.includes(r.term) ? ' <span class="pill">last turn</span>' : ''}${r.source === 'user' ? ' <span class="pill">yours</span>' : r.confidence === 'low' ? ' <span class="pill">unsure</span>' : ''}
      <div class="row"><select data-status="${i}">${(['absent', 'rare', 'exists'] as const).map((st) => `<option ${st === r.status ? 'selected' : ''}>${st}</option>`).join('')}</select></div>
      <textarea data-fact="${i}" rows="2" style="height:auto">${esc(r.fact)}</textarea>
      <div class="row"><button data-save="${i}">Save</button><button data-forget="${i}">Forget</button></div></div></div>`,
            )
            .join('')
        : '<div class="muted">No decisions yet.</div>'
    }
    <h3>Your points</h3>
    <div class="muted small">Facts of this story the GM must keep to, and that canon decisions follow.</div>
    ${points.map((p, i) => `<div class="item"><div>${esc(p)}</div><button data-unpoint="${i}">✕</button></div>`).join('')}
    <div class="row"><input type="text" id="point" placeholder="e.g. Nobody here has heard of magic"><button id="addpoint">Add</button></div>
    <h3>Your notes</h3>
    <div class="muted small">Write <code>{{comment::…}}</code> anywhere in a message, yours or the answer (edit it): it shows in the chat, no model reads it, and the trace keeps it next to the turn.</div>
    ${chat.comments.length ? chat.comments.map((c) => `<div class="item"><div>#${c.i} ${c.role === 'char' ? 'answer' : 'you'}: ${esc(c.text)}<div class="muted small">on «${esc(c.excerpt.slice(0, 90))}…»</div></div></div>`).join('') : '<div class="muted">None in this chat.</div>'}
    <h3>Hear the player's thoughts</h3>
    ${listeners.length ? listeners.map((x) => `<div class="item"><div><b>${esc(x.name)}</b> — ${x.hears === 'all' ? 'every thought' : 'thoughts addressed to them'}${x.how ? `<div class="muted small">${esc(x.how)}</div>` : ''}</div></div>`).join('') : '<div class="muted">Nobody (read from the setup).</div>'}`;
    if (last) {
      $<HTMLSelectElement>('size').onchange = () =>
        edit((x) => {
          const v = $<HTMLSelectElement>('size').value as Size | '';
          if (v) x.sizes[last.key] = v;
          else delete x.sizes[last.key];
        });
    }
    const each = (attr: string, f: (i: number, el: HTMLElement) => void) => {
      for (const el of Array.from(doc.querySelectorAll<HTMLElement>(`[data-${attr}]`))) f(Number(el.dataset[attr]), el);
    };
    each('save', (i, el) => {
      el.onclick = () => {
        const term = canon[i]!.term;
        const status = doc.querySelector<HTMLSelectElement>(`[data-status="${i}"]`)!.value as CanonRow['status'];
        const fact = doc.querySelector<HTMLTextAreaElement>(`[data-fact="${i}"]`)!.value.trim();
        return edit((x) => {
          const r = x.canon.find((y) => y.term === term);
          if (r) Object.assign(r, { status, fact: fact || r.fact, source: 'user', confidence: 'high' });
        });
      };
    });
    each('forget', (i, el) => {
      el.onclick = () => {
        const term = canon[i]!.term;
        return edit((x) => {
          x.canon = x.canon.filter((y) => y.term !== term);
          if (!x.dropped.includes(term)) x.dropped.push(term);
        });
      };
    });
    each('unpoint', (i, el) => {
      el.onclick = () => edit((x) => void x.points.splice(i, 1));
    });
    $('addpoint').onclick = () => {
      const v = $('point').value.trim();
      if (v) return edit((x) => void (x.points.includes(v) || x.points.push(v)));
    };
    return;
  }

  if (tab === 'world') {
    const cur = await d.world.current();
    const w = cur.saved;
    body.innerHTML = `<div class="muted small">${esc(cur.name || 'no character open')}</div>
    <p class="muted small">What a person of this world knows, written from the card and its lorebook with the secrets left out, so you can play someone from here without reading the setup. Only you see it: it is never sent to the GM. Careful reads the lorebook part by part and keeps only common knowledge (several calls); quick is one call over the whole setup.</p>
    <label>Who you play <input type="text" id="who" placeholder="an ordinary local (or e.g. a young noble of the capital)" value="${esc(w?.who ?? '')}"></label>
    <label>Language <input type="text" id="lang" value="${esc(w?.language ?? 'English')}"></label>
    <label>Way <select id="mode"><option value="careful" ${w?.mode !== 'quick' ? 'selected' : ''}>careful (part by part)</option><option value="quick" ${w?.mode === 'quick' ? 'selected' : ''}>quick (one call)</option></select></label>
    <div class="row"><button class="primary" id="write" ${cur.id ? '' : 'disabled'}>${w ? 'Write again' : 'Write'}</button>${w?.text ? '<button id="wcopy">Copy</button><button id="wdl">Download .txt</button>' : ''}</div>
    <div id="wstatus" class="muted small" style="margin:8px 0">${w ? `${w.mode}, ${esc(w.at.slice(0, 16).replace('T', ' '))} · ${w.calls} call(s) · read ${w.read.toLocaleString()} of ${w.total.toLocaleString()} characters${w.read < w.total ? ' (the rest was left out)' : ''}` : ''}</div>
    <div id="wtext" class="card" style="white-space:pre-wrap;${w ? '' : 'display:none'}">${w ? (w.text ? esc(w.text) : '<span class="muted">This setup says almost nothing that ordinary people here would know: it is mostly instructions for the GM, or secrets.</span>') : ''}</div>`;
    const status = (t: string) => ($('wstatus').textContent = t);
    $('write').onclick = async () => {
      const btn = $<HTMLButtonElement>('write');
      btn.disabled = true;
      status('writing…');
      try {
        await d.world.write({ who: $('who').value, language: $('lang').value, mode: $<HTMLSelectElement>('mode').value as 'quick' | 'careful' }, (done, total) => status(`reading the setup: part ${done} of ${total}…`));
        await renderPanel(doc, d);
      } catch (e) {
        status(`failed: ${e instanceof Error ? e.message : String(e)}`);
        btn.disabled = false;
      }
    };
    if (w?.text) {
      $('wcopy').onclick = async () => {
        const area = doc.createElement('textarea');
        area.value = w.text;
        doc.body.appendChild(area);
        const ok = await copy(doc, area);
        area.remove();
        status(ok ? 'copied' : 'This RisuAI does not let plugins copy: select the text and copy it by hand.');
      };
      $('wdl').onclick = () => download(doc, `world-${(cur.name || 'character').replace(/[^\p{L}\p{N}]+/gu, '-')}.txt`, w.text);
    }
    return;
  }

  if (tab === 'story') {
    const { key, name, story } = await d.story.load();
    const order = { live: 0, quiet: 1, resolved: 2 } as const;
    const threads = [...story.threads].sort((a, b) => order[a.status] - order[b.status]);
    const edit = async (change: (x: StoryMemory) => void) => {
      await d.story.edit(key, change);
      await renderPanel(doc, d);
    };
    const thread = (t: Thread) => `<div class="item"><div>
      <div class="row"><span class="pill">${t.status}</span><span class="muted small">written at turn ${t.at}${t.status === 'live' && t.untouched ? ` · untouched ${t.untouched} turn(s)` : ''}</span></div>
      <input type="text" data-f="title" data-id="${esc(t.id)}" value="${esc(t.title)}">
      <textarea rows="2" style="height:auto" data-f="pressure" data-id="${esc(t.id)}" placeholder="who presses, what they want">${esc(t.pressure)}</textarea>
      <textarea rows="4" style="height:auto" data-f="signs" data-id="${esc(t.id)}" placeholder="signs, one per line">${esc(t.signs.join('\n'))}</textarea>
      <input type="text" data-f="question" data-id="${esc(t.id)}" value="${esc(t.question)}" placeholder="the open question">
      <div class="muted small">Next sign: ${esc(t.signs[t.next] ?? '—')}</div>
      <div class="row"><button data-act="save" data-id="${esc(t.id)}">Save</button>${t.status === 'live' ? `<button data-act="quiet" data-id="${esc(t.id)}">Quiet</button><button data-act="resolved" data-id="${esc(t.id)}">Resolved</button>` : `<button data-act="live" data-id="${esc(t.id)}">Bring back</button>`}<button data-act="delete" data-id="${esc(t.id)}">Delete</button></div>
    </div></div>`;
    body.innerHTML = `<div class="muted small">${esc(name || 'no chat open')}</div>
    <p class="muted small">Experimental (docs/research/storylines.md). Threads are pressures of this world grown from the story so far — who pushes, what they want, signs they may show up as, an open question. The GM gets the live ones as "possible, never scheduled": your choices come first. The main model writes them in the background, so no reply waits.</p>
    <label>Threads <select id="smode"><option value="off" ${s.story === 'off' ? 'selected' : ''}>off</option><option value="manual" ${s.story === 'manual' ? 'selected' : ''}>only when I ask</option><option value="auto" ${s.story === 'auto' ? 'selected' : ''}>also on their own when the story stalls</option></select></label>
    <label>Written by <select id="smodel"><option value="main" ${s.storyModel !== 'aux' ? 'selected' : ''}>the main model</option><option value="aux" ${s.storyModel === 'aux' ? 'selected' : ''}>the auxiliary model</option></select></label>
    <div class="muted small">On their own: when no thread is live, after turn ${STORY_RULES.minTurns}, when the scene has gone slack ${STORY_RULES.slackTurns} turns in a row, at most every ${STORY_RULES.cooldown} turns. A thread nobody touches for ${STORY_RULES.quietAfter} turns goes quiet.</div>
    <div class="row" style="margin-top:8px"><button class="primary" id="want" ${s.story === 'off' || !key ? 'disabled' : ''}>${story.wanted ? 'Asked: after your next message' : 'Write threads after my next message'}</button></div>
    <div class="muted small" style="margin:8px 0">Pace of the scene: ${story.pace ?? '—'}${story.pace === 'slack' && story.slack > 1 ? ` (${story.slack} turns in a row)` : ''}${story.writing ? ' · writing now…' : ''}</div>
    ${threads.length ? threads.map(thread).join('') : '<div class="muted">No threads yet.</div>'}`;
    $<HTMLSelectElement>('smode').onchange = async () => {
      await d.save({ story: $<HTMLSelectElement>('smode').value as All['story'] });
      await renderPanel(doc, d);
    };
    $<HTMLSelectElement>('smodel').onchange = () => d.save({ storyModel: $<HTMLSelectElement>('smodel').value as All['storyModel'] });
    $('want').onclick = () => edit((x) => void (x.wanted = true));
    const field = (id: string, f: string) => doc.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-f="${f}"][data-id="${id}"]`)!.value;
    for (const b of Array.from(doc.querySelectorAll<HTMLButtonElement>('button[data-act]'))) {
      b.onclick = () => {
        const id = b.dataset.id!;
        const act = b.dataset.act!;
        return edit((x) => {
          const t = x.threads.find((y) => y.id === id);
          if (!t) return;
          if (act === 'delete') x.threads = x.threads.filter((y) => y.id !== id);
          else if (act === 'save') {
            Object.assign(t, { title: field(id, 'title').trim() || t.title, pressure: field(id, 'pressure').trim(), question: field(id, 'question').trim(), signs: field(id, 'signs').split('\n').map((l) => l.trim()).filter(Boolean) });
            t.next = Math.min(t.next, Math.max(0, t.signs.length - 1));
          } else Object.assign(t, { status: act, untouched: 0 });
        });
      };
    }
    return;
  }

  if (tab === 'trace') {
    const entries = await d.traces.index();
    const chat = await d.chat();
    const here = entries.filter((e) => e.chat === chat.key).length;
    body.innerHTML = `<p class="muted small">The plugin keeps the trace of the last ${s.traceTurns} turns ${d.traceHome === 'device' ? 'on this device (not in the save)' : 'in the RisuAI save'}: every call to the auxiliary model with its prompt and answer, every decision${s.traceRequest ? ', and the request as RisuAI gave it' : ''}. Kept now: ${entries.length} turn(s), ${here} in this chat.</p>
    <div class="row"><label>Chats <select id="scope"><option value="chat">this chat</option><option value="all">all chats</option></select></label>
    <label>Turns <select id="last"><option value="1">the last one</option><option value="5">last 5</option><option value="0" selected>all kept</option></select></label></div>
    <div class="row"><button class="primary" id="dl">Download .jsonl</button><button id="show">Show as text</button><button id="copy">Copy</button><button id="clear">Clear traces</button></div>
    <div id="status" class="muted small" style="margin:8px 0"></div><div id="text"></div>`;
    const build = async () => {
      const scope = $<HTMLSelectElement>('scope').value;
      const key = scope === 'chat' ? chat.key : undefined;
      return d.traces.exportJsonl({ ...(key ? { chatKey: key } : {}), last: Number($<HTMLSelectElement>('last').value) || undefined }, await d.exportHeader(key));
    };
    const status = (t: string) => ($('status').textContent = t);
    const showText = (text: string) => {
      $('text').innerHTML = '<textarea id="area" readonly></textarea>';
      const area = $<HTMLTextAreaElement>('area');
      area.value = text;
      return area;
    };
    $('dl').onclick = async () => {
      const r = await build();
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
      download(doc, `ro-trace-${stamp}.jsonl`, r.text);
      status(`${r.turns} turn(s), ${(r.text.length / 1024).toFixed(0)} KB. If no file appeared, use "Show as text" and copy it.`);
    };
    $('show').onclick = async () => {
      const r = await build();
      showText(r.text);
      status(`${r.turns} turn(s), ${(r.text.length / 1024).toFixed(0)} KB.`);
    };
    $('copy').onclick = async () => {
      const r = await build();
      const ok = await copy(doc, showText(r.text));
      status(ok ? `Copied: ${r.turns} turn(s), ${(r.text.length / 1024).toFixed(0)} KB.` : 'This RisuAI does not let plugins copy: the text is selected below, copy it by hand.');
    };
    $('clear').onclick = async () => {
      if (!confirm('Delete every kept trace?')) return;
      await d.traces.clear();
      await renderPanel(doc, d);
    };
    return;
  }

  body.innerHTML = `<h3>Mechanisms</h3>
  <label><input type="checkbox" id="enabled" ${s.enabled ? 'checked' : ''}> On</label>
  <label><input type="checkbox" id="heard" ${s.heard ? 'checked' : ''}> Cut what nobody could perceive (thoughts, hidden feelings)</label>
  <label style="margin-left:24px"><input type="checkbox" id="hearingNow" ${s.hearingNow ? 'checked' : ''}> Who hears thoughts is decided each turn (asleep, away, a spell)</label>
  <label><input type="checkbox" id="canon" ${s.canon ? 'checked' : ''}> First-contact canon (things named aloud that this world may not know)</label>
  <label><input type="checkbox" id="size" ${s.size ? 'checked' : ''}> Reply size decided each turn</label>
  <h3>Sizes</h3>
  <label>short <input type="text" id="short" value="${esc(s.sizes.short)}"></label>
  <label>medium <input type="text" id="medium" value="${esc(s.sizes.medium)}"></label>
  <label>long <input type="text" id="long" value="${esc(s.sizes.long)}"></label>
  <h3>Trace</h3>
  <label>Keep the last <input type="number" id="traceTurns" min="1" max="500" value="${s.traceTurns}"> turns</label>
  <label><input type="checkbox" id="traceRequest" ${s.traceRequest ? 'checked' : ''}> Keep the whole request in the trace (long; shows what the model was sent)</label>
  <div class="row"><button class="primary" id="save">Save</button><span id="saved" class="muted"></span></div>`;
  $('save').onclick = async () => {
    await d.save({
      enabled: $('enabled').checked,
      heard: $('heard').checked,
      hearingNow: $('hearingNow').checked,
      canon: $('canon').checked,
      size: $('size').checked,
      sizes: { short: $('short').value, medium: $('medium').value, long: $('long').value },
      traceTurns: Math.min(500, Math.max(1, Number($('traceTurns').value) || 30)),
      traceRequest: $('traceRequest').checked,
    });
    $('saved').textContent = 'saved';
  };
}
