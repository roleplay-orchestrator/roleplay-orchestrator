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
import { LANG_NAMES, detectLang, resolveLang, translator, type Lang, type LangSetting, type T } from './i18n.ts';

export type Level = 'brief' | 'debug' | 'all';
export type All = Settings & { enabled: boolean; level: Level; traceTurns: number; lang?: LangSetting };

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

const LEVELS: Level[] = ['brief', 'debug', 'all'];

/** The language the panel shows now: the setting, or the browser's language for "auto". */
export function panelLang(setting: LangSetting | undefined): Lang {
  return resolveLang(setting, typeof navigator === 'undefined' ? undefined : navigator);
}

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
html[lang=ko] body{word-break:keep-all;overflow-wrap:anywhere}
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

function summaryLine(e: TraceEntry, t: T): string {
  const bits = [
    `<span class="muted">${esc(e.at.slice(11, 19))}</span>`,
    e.chatName ? esc(e.chatName) : '',
    e.turnNo ? `#${e.turnNo}` : '',
    e.skipped ? `<span class="muted">${e.skipped.startsWith('story threads') ? t('turns.storyBackground') : t('turns.skipped', { why: esc(e.skipped) })}</span>` : '',
    e.size ? `<span class="pill">${esc(sizeName(t, e.size))}</span>` : '',
    e.cut.length ? `<span class="pill">${t('turns.cut', { n: e.cut.length })}</span>` : '',
    e.canon.length ? `<span class="pill">${t('turns.canon', { n: e.canon.length })}</span>` : '',
    `<span class="muted">${t('turns.calls', { n: e.calls, s: (e.ms / 1000).toFixed(1) })}</span>`,
    e.errors.length ? `<span class="err">⚠ ${e.errors.length}</span>` : '',
  ];
  return bits.filter(Boolean).join(' · ');
}

const sizeName = (t: T, size: string) => (size === 'short' || size === 'medium' || size === 'long' ? t(`size.${size}`) : size);
const paceName = (t: T, pace: string) => (pace === 'slack' || pace === 'rising' || pace === 'peak' || pace === 'after' ? t(`pace.${pace}`) : pace);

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
  const lang = panelLang(s.lang);
  const t = translator(lang);
  doc.documentElement.lang = lang;
  doc.head.innerHTML = `<meta name="viewport" content="width=device-width,initial-scale=1"><style>${CSS}${themeCss(d.theme)}</style>`;
  const tabs = (['turns', 'chat', 'world', 'story', 'trace', 'settings'] as const).map((id) => [id, t(`tab.${id}`)]);
  doc.body.innerHTML = `<div class="top"><div class="head"><h1>Roleplay Orchestrator<span class="ver">${esc(d.version)}</span></h1><button id="close">${t('close')}</button></div>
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
    const level = LEVELS.find((l) => l === s.level) ?? LEVELS[0]!;
    body.innerHTML = `<div class="row"><label>${t('turns.detail')} <select id="level">${LEVELS.map((l) => `<option value="${l}" ${l === level ? 'selected' : ''}>${t(`level.${l}`)}</option>`).join('')}</select></label></div>
    <div class="muted small">${t(`level.${level}.hint`)}</div>
    ${entries.length ? entries.map((e, i) => `<details class="turn" data-id="${esc(e.id)}" ${i === 0 ? 'open' : ''}><summary>${summaryLine(e, t)}</summary><pre class="log">…</pre></details>`).join('') : `<p class="muted">${t('turns.empty')}</p>`}`;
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
      pre.textContent = spans.length ? renderTurn(spans, level) : `${t('turns.noTrace')}${e?.errors.length ? `\n${t('turns.errors')} ${e.errors.join('\n')}` : ''}`;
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
    body.innerHTML = `<div class="muted small">${esc(chat.name || t('chat.none'))}</div>
    <h3>${t('chat.lastTurn')}</h3>
    ${
      last
        ? `<div class="card"><div class="muted small">«${esc(last.excerpt)}${last.excerpt.length >= 160 ? '…' : ''}»</div>
      <label>${t('chat.replySize')} <select id="size">${sizeOption('', t('chat.asDesk', { size: last.size ? ` (${esc(sizeName(t, last.size))})` : '' }))}${sizeOption('short', t('size.short'))}${sizeOption('medium', t('size.medium'))}${sizeOption('long', t('size.long'))}</select></label>
      <div class="muted small">${last.why ? t('chat.desk', { why: esc(last.why) }) : ''}${t('chat.sizeWhen')}</div></div>`
        : `<div class="muted">${t('chat.noTurn')}</div>`
    }
    <h3>${t('chat.canon')}</h3>
    <div class="muted small">${t('chat.canonHint')}</div>
    ${
      canon.length
        ? canon
            .map(
              (r, i) => `<div class="item"><div><b>${esc(r.term)}</b>${last?.canon.includes(r.term) ? ` <span class="pill">${t('chat.pillLast')}</span>` : ''}${r.source === 'user' ? ` <span class="pill">${t('chat.pillYours')}</span>` : r.confidence === 'low' ? ` <span class="pill">${t('chat.pillUnsure')}</span>` : ''}
      <div class="row"><select data-status="${i}">${(['absent', 'rare', 'exists'] as const).map((st) => `<option value="${st}" ${st === r.status ? 'selected' : ''}>${t(`canon.${st}`)}</option>`).join('')}</select></div>
      <textarea data-fact="${i}" rows="2" style="height:auto">${esc(r.fact)}</textarea>
      <div class="row"><button data-save="${i}">${t('save')}</button><button data-forget="${i}">${t('chat.forget')}</button></div></div></div>`,
            )
            .join('')
        : `<div class="muted">${t('chat.noDecisions')}</div>`
    }
    <h3>${t('chat.points')}</h3>
    <div class="muted small">${t('chat.pointsHint')}</div>
    ${points.map((p, i) => `<div class="item"><div>${esc(p)}</div><button data-unpoint="${i}">✕</button></div>`).join('')}
    <div class="row"><input type="text" id="point" placeholder="${esc(t('chat.pointPlaceholder'))}"><button id="addpoint">${t('chat.add')}</button></div>
    <h3>${t('chat.notes')}</h3>
    <div class="muted small">${t('chat.notesHint')}</div>
    ${chat.comments.length ? chat.comments.map((c) => `<div class="item"><div>#${c.i} ${c.role === 'char' ? t('chat.noteAnswer') : t('chat.noteYou')}: ${esc(c.text)}<div class="muted small">${t('chat.noteOn', { text: esc(c.excerpt.slice(0, 90)) })}</div></div></div>`).join('') : `<div class="muted">${t('chat.noNotes')}</div>`}
    <h3>${t('chat.listeners')}</h3>
    ${listeners.length ? listeners.map((x) => `<div class="item"><div><b>${esc(x.name)}</b> — ${x.hears === 'all' ? t('chat.hearsAll') : t('chat.hearsAddressed')}${x.how ? `<div class="muted small">${esc(x.how)}</div>` : ''}</div></div>`).join('') : `<div class="muted">${t('chat.noListeners')}</div>`}`;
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
    body.innerHTML = `<div class="muted small">${esc(cur.name || t('world.none'))}</div>
    <p class="muted small">${t('world.about')}</p>
    <label>${t('world.who')} <input type="text" id="who" placeholder="${esc(t('world.whoPlaceholder'))}" value="${esc(w?.who ?? '')}"></label>
    <label>${t('world.language')} <input type="text" id="lang" value="${esc(w?.language ?? t('world.languageDefault'))}"></label>
    <label>${t('world.way')} <select id="mode"><option value="careful" ${w?.mode !== 'quick' ? 'selected' : ''}>${t('world.careful')}</option><option value="quick" ${w?.mode === 'quick' ? 'selected' : ''}>${t('world.quick')}</option></select></label>
    <div class="row"><button class="primary" id="write" ${cur.id ? '' : 'disabled'}>${w ? t('world.writeAgain') : t('world.write')}</button>${w?.text ? `<button id="wcopy">${t('copy')}</button><button id="wdl">${t('world.download')}</button>` : ''}</div>
    <div id="wstatus" class="muted small" style="margin:8px 0">${w ? t('world.status', { mode: w.mode === 'quick' ? t('world.modeQuick') : t('world.modeCareful'), date: esc(w.at.slice(0, 16).replace('T', ' ')), n: w.calls, read: w.read.toLocaleString(), total: w.total.toLocaleString(), rest: w.read < w.total ? t('world.statusRest') : '' }) : ''}</div>
    <div id="wtext" class="card" style="white-space:pre-wrap;${w ? '' : 'display:none'}">${w ? (w.text ? esc(w.text) : `<span class="muted">${t('world.empty')}</span>`) : ''}</div>`;
    const status = (t: string) => ($('wstatus').textContent = t);
    $('write').onclick = async () => {
      const btn = $<HTMLButtonElement>('write');
      btn.disabled = true;
      status(t('world.writing'));
      try {
        await d.world.write({ who: $('who').value, language: $('lang').value, mode: $<HTMLSelectElement>('mode').value as 'quick' | 'careful' }, (done, total) => status(t('world.reading', { done, total })));
        await renderPanel(doc, d);
      } catch (e) {
        status(t('world.failed', { error: e instanceof Error ? e.message : String(e) }));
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
        status(ok ? t('world.copied') : t('world.noCopy'));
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
    const thread = (th: Thread) => `<div class="item"><div>
      <div class="row"><span class="pill">${t(`story.${th.status}`)}</span><span class="muted small">${t('story.writtenAt', { n: th.at })}${th.status === 'live' && th.untouched ? t('story.untouched', { n: th.untouched }) : ''}</span></div>
      <input type="text" data-f="title" data-id="${esc(th.id)}" value="${esc(th.title)}">
      <textarea rows="2" style="height:auto" data-f="pressure" data-id="${esc(th.id)}" placeholder="${esc(t('story.pressurePlaceholder'))}">${esc(th.pressure)}</textarea>
      <textarea rows="4" style="height:auto" data-f="signs" data-id="${esc(th.id)}" placeholder="${esc(t('story.signsPlaceholder'))}">${esc(th.signs.join('\n'))}</textarea>
      <input type="text" data-f="question" data-id="${esc(th.id)}" value="${esc(th.question)}" placeholder="${esc(t('story.questionPlaceholder'))}">
      <div class="muted small">${t('story.nextSign', { sign: esc(th.signs[th.next] ?? '—') })}</div>
      <div class="row"><button data-act="save" data-id="${esc(th.id)}">${t('save')}</button>${th.status === 'live' ? `<button data-act="quiet" data-id="${esc(th.id)}">${t('story.toQuiet')}</button><button data-act="resolved" data-id="${esc(th.id)}">${t('story.toResolved')}</button>` : `<button data-act="live" data-id="${esc(th.id)}">${t('story.bringBack')}</button>`}<button data-act="delete" data-id="${esc(th.id)}">${t('story.delete')}</button></div>
    </div></div>`;
    body.innerHTML = `<div class="muted small">${esc(name || t('chat.none'))}</div>
    <p class="muted small">${t('story.about')}</p>
    <label>${t('story.threads')} <select id="smode"><option value="off" ${s.story === 'off' ? 'selected' : ''}>${t('story.off')}</option><option value="manual" ${s.story === 'manual' ? 'selected' : ''}>${t('story.manual')}</option><option value="auto" ${s.story === 'auto' ? 'selected' : ''}>${t('story.auto')}</option></select></label>
    <label>${t('story.writtenBy')} <select id="smodel"><option value="main" ${s.storyModel !== 'aux' ? 'selected' : ''}>${t('story.main')}</option><option value="aux" ${s.storyModel === 'aux' ? 'selected' : ''}>${t('story.aux')}</option></select></label>
    <div class="muted small">${t('story.rules', { min: STORY_RULES.minTurns, slack: STORY_RULES.slackTurns, cooldown: STORY_RULES.cooldown, quiet: STORY_RULES.quietAfter })}</div>
    <div class="row" style="margin-top:8px"><button class="primary" id="want" ${s.story === 'off' || !key ? 'disabled' : ''}>${story.wanted ? t('story.asked') : t('story.want')}</button></div>
    <div class="muted small" style="margin:8px 0">${t('story.pace', { pace: story.pace ? esc(paceName(t, story.pace)) : '—' })}${story.pace === 'slack' && story.slack > 1 ? t('story.paceRow', { n: story.slack }) : ''}${story.writing ? t('story.writingNow') : ''}</div>
    ${threads.length ? threads.map(thread).join('') : `<div class="muted">${t('story.none')}</div>`}`;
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
          const th = x.threads.find((y) => y.id === id);
          if (!th) return;
          if (act === 'delete') x.threads = x.threads.filter((y) => y.id !== id);
          else if (act === 'save') {
            Object.assign(th, { title: field(id, 'title').trim() || th.title, pressure: field(id, 'pressure').trim(), question: field(id, 'question').trim(), signs: field(id, 'signs').split('\n').map((l) => l.trim()).filter(Boolean) });
            th.next = Math.min(th.next, Math.max(0, th.signs.length - 1));
          } else Object.assign(th, { status: act, untouched: 0 });
        });
      };
    }
    return;
  }

  if (tab === 'trace') {
    const entries = await d.traces.index();
    const chat = await d.chat();
    const here = entries.filter((e) => e.chat === chat.key).length;
    body.innerHTML = `<p class="muted small">${t('trace.about', { n: s.traceTurns, where: d.traceHome === 'device' ? t('trace.device') : t('trace.save'), request: s.traceRequest ? t('trace.request') : '', kept: entries.length, here })}</p>
    <div class="row"><label>${t('trace.chats')} <select id="scope"><option value="chat">${t('trace.thisChat')}</option><option value="all">${t('trace.allChats')}</option></select></label>
    <label>${t('trace.turns')} <select id="last"><option value="1">${t('trace.lastOne')}</option><option value="5">${t('trace.last5')}</option><option value="0" selected>${t('trace.allKept')}</option></select></label></div>
    <div class="row"><button class="primary" id="dl">${t('trace.download')}</button><button id="show">${t('trace.show')}</button><button id="copy">${t('copy')}</button><button id="clear">${t('trace.clear')}</button></div>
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
      status(t('trace.downloaded', { n: r.turns, kb: (r.text.length / 1024).toFixed(0) }));
    };
    $('show').onclick = async () => {
      const r = await build();
      showText(r.text);
      status(t('trace.shown', { n: r.turns, kb: (r.text.length / 1024).toFixed(0) }));
    };
    $('copy').onclick = async () => {
      const r = await build();
      const ok = await copy(doc, showText(r.text));
      status(ok ? t('trace.copied', { n: r.turns, kb: (r.text.length / 1024).toFixed(0) }) : t('trace.noCopy'));
    };
    $('clear').onclick = async () => {
      if (!confirm(t('trace.confirmClear'))) return;
      await d.traces.clear();
      await renderPanel(doc, d);
    };
    return;
  }

  const langSetting: LangSetting = s.lang ?? 'auto';
  const langOption = (v: LangSetting, label: string) => `<option value="${v}" ${langSetting === v ? 'selected' : ''}>${esc(label)}</option>`;
  body.innerHTML = `<h3>${t('settings.language')}</h3>
  <label><select id="lang">${langOption('auto', t('settings.auto', { lang: LANG_NAMES[detectLang(typeof navigator === 'undefined' ? undefined : navigator)] }))}${(['en', 'ko', 'ru'] as const).map((l) => langOption(l, LANG_NAMES[l])).join('')}</select></label>
  <h3>${t('settings.mechanisms')}</h3>
  <label><input type="checkbox" id="enabled" ${s.enabled ? 'checked' : ''}> ${t('settings.on')}</label>
  <label><input type="checkbox" id="heard" ${s.heard ? 'checked' : ''}> ${t('settings.heard')}</label>
  <label style="margin-left:24px"><input type="checkbox" id="hearingNow" ${s.hearingNow ? 'checked' : ''}> ${t('settings.hearingNow')}</label>
  <label><input type="checkbox" id="canon" ${s.canon ? 'checked' : ''}> ${t('settings.canon')}</label>
  <label><input type="checkbox" id="size" ${s.size ? 'checked' : ''}> ${t('settings.size')}</label>
  <h3>${t('settings.sizes')}</h3>
  <div class="muted small">${t('settings.sizesHint')}</div>
  <label>${t('size.short')} <input type="text" id="short" value="${esc(s.sizes.short)}"></label>
  <label>${t('size.medium')} <input type="text" id="medium" value="${esc(s.sizes.medium)}"></label>
  <label>${t('size.long')} <input type="text" id="long" value="${esc(s.sizes.long)}"></label>
  <h3>${t('settings.trace')}</h3>
  <label>${t('settings.keep', { input: `<input type="number" id="traceTurns" min="1" max="500" value="${s.traceTurns}">` })}</label>
  <label><input type="checkbox" id="traceRequest" ${s.traceRequest ? 'checked' : ''}> ${t('settings.traceRequest')}</label>
  <div class="row"><button class="primary" id="save">${t('save')}</button><span id="saved" class="muted"></span></div>`;
  // The language applies at once: the page is drawn again in it.
  $<HTMLSelectElement>('lang').onchange = async () => {
    await d.save({ lang: $<HTMLSelectElement>('lang').value as LangSetting });
    await renderPanel(doc, d);
  };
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
    $('saved').textContent = t('settings.saved');
  };
}
