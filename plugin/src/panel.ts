/// <reference lib="dom" />
/**
 * The plugin's settings page inside its own iframe (shown full screen by RisuAI): switches, the reply sizes, the current
 * chat's canon (each decision can be forgotten) and what the plugin did on the last turns.
 */
import type { Settings, TurnReport } from './pipeline.ts';

type All = Settings & { enabled: boolean };

export interface PanelDeps {
  settings: All;
  log(): TurnReport[];
  chat(): Promise<{ key: string; memory: Record<string, unknown> | undefined }>;
  save(next: Partial<All>): Promise<void>;
  forget(chatKey: string, term: string): Promise<void>;
  close(): void;
}

const esc = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const CSS = `
body{margin:0;background:#1b1b22;color:#e6e3dc;font:14px/1.45 system-ui,sans-serif}
.wrap{max-width:760px;margin:0 auto;padding:12px 14px 40px}
h2{font-size:17px;margin:4px 0 10px}h3{font-size:14px;margin:18px 0 6px;color:#c9b88a}
label{display:flex;gap:8px;align-items:center;margin:6px 0}
input[type=text]{width:100%;box-sizing:border-box;background:#111;color:#e6e3dc;border:1px solid #444;border-radius:6px;padding:6px}
button{background:#2c2c38;color:#e6e3dc;border:1px solid #555;border-radius:6px;padding:6px 12px;font-size:14px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.turn{border-top:1px solid #333;padding:6px 0;font-size:13px}.muted{color:#9a968d}.err{color:#e0896a}
.canon{display:flex;gap:8px;align-items:flex-start;border-top:1px solid #333;padding:6px 0;font-size:13px}.canon div{flex:1}
`;

export async function renderPanel(doc: Document, d: PanelDeps): Promise<void> {
  const s = d.settings;
  const chat = await d.chat();
  const canon = ((chat.memory?.canon as { term: string; status: string; fact: string; confidence?: string }[] | undefined) ?? []).filter((r) => r.status !== 'exists');
  const points = (chat.memory?.points as string[] | undefined) ?? [];
  const listeners = (chat.memory?.listeners as { name: string; hears?: string }[] | undefined) ?? [];
  const turns = d
    .log()
    .slice(0, 8)
    .map((r) => {
      const parts = [
        r.skipped ? `skipped: ${esc(r.skipped)}` : '',
        r.size ? `size <b>${esc(r.size)}</b>${r.why ? ` (${esc(r.why)})` : ''}` : '',
        r.cut.length ? `cut: «${r.cut.map(esc).join('» «')}»` : '',
        r.unseen.length ? `unseen: «${r.unseen.map(esc).join('» «')}»` : '',
        r.backfilled ? `earlier turns read: ${r.backfilled}` : '',
        r.canon.length ? `canon: ${r.canon.map(esc).join('; ')}` : '',
        r.listeners ? `listeners: ${esc(r.listeners)}` : '',
        r.notesAt !== 'none' ? `notes: ${r.notesAt === 'turn' ? 'after your message' : 'at the end'}` : '',
        `<span class="muted">${r.calls} call(s), ${(r.ms / 1000).toFixed(1)} s · ${esc(r.at.slice(11, 19))}</span>`,
        ...r.errors.map((e) => `<span class="err">${esc(e)}</span>`),
      ].filter(Boolean);
      return `<div class="turn">${parts.join('<br>')}</div>`;
    })
    .join('');
  doc.head.innerHTML = `<style>${CSS}</style>`;
  doc.body.innerHTML = `<div class="wrap">
  <div class="row" style="justify-content:space-between"><h2>Roleplay Orchestrator</h2><button id="close">Close</button></div>
  <label><input type="checkbox" id="enabled" ${s.enabled ? 'checked' : ''}> On</label>
  <label><input type="checkbox" id="heard" ${s.heard ? 'checked' : ''}> Cut what nobody could perceive (thoughts, hidden feelings)</label>
  <label><input type="checkbox" id="canon" ${s.canon ? 'checked' : ''}> First-contact canon (things named aloud that this world may not know)</label>
  <label><input type="checkbox" id="size" ${s.size ? 'checked' : ''}> Reply size decided each turn</label>
  <h3>Sizes</h3>
  <label>short <input type="text" id="short" value="${esc(s.sizes.short)}"></label>
  <label>medium <input type="text" id="medium" value="${esc(s.sizes.medium)}"></label>
  <label>long <input type="text" id="long" value="${esc(s.sizes.long)}"></label>
  <div class="row"><button id="save">Save</button><span id="saved" class="muted"></span></div>
  <h3>This chat</h3>
  <div class="muted">${esc(chat.key || 'no chat open')}</div>
  ${listeners.length ? `<div>Hear the player's thoughts: ${listeners.map((x) => `${esc(x.name)}${x.hears === 'all' ? ' (all)' : ''}`).join(', ')}</div>` : ''}
  ${points.length ? `<div>Your points: ${points.map(esc).join('; ')}</div>` : ''}
  ${canon.length ? canon.map((r, i) => `<div class="canon"><div><b>${esc(r.term)}</b> → ${esc(r.status)}${r.confidence === 'low' ? ' (unsure)' : ''} — ${esc(r.fact)}</div><button data-forget="${i}">Forget</button></div>`).join('') : '<div class="muted">No canon decisions yet (things that exist here need none).</div>'}
  <h3>Last turns</h3>
  ${turns || '<div class="muted">Nothing yet: send a message.</div>'}
</div>`;
  const $ = (id: string) => doc.getElementById(id) as HTMLInputElement;
  $('close').onclick = () => d.close();
  $('save').onclick = async () => {
    await d.save({ enabled: $('enabled').checked, heard: $('heard').checked, canon: $('canon').checked, size: $('size').checked, sizes: { short: $('short').value, medium: $('medium').value, long: $('long').value } });
    $('saved').textContent = 'saved';
  };
  for (const b of Array.from(doc.querySelectorAll<HTMLButtonElement>('button[data-forget]'))) {
    b.onclick = async () => {
      const r = canon[Number(b.dataset.forget)];
      if (!r) return;
      await d.forget(chat.key, r.term);
      await renderPanel(doc, d);
    };
  }
}
