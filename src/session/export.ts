/**
 * Exports a branch of a saved campaign: Markdown to read or share (plans as quotes, optional), and the
 * SillyTavern chat format (JSONL: a header line, then one message per line) to open it in a frontend.
 *
 *   npm run session -- export <campaign.sqlite> [--format md|st] [--plans] [--out file]
 */
import type { SessionNode, SessionStore } from './store.ts';

export function branchOf(store: SessionStore, head?: string): SessionNode[] {
  const h = head ? store.get(head) : store.head();
  if (!h) throw new Error('empty campaign');
  return store.path(h.id);
}

export function toMarkdown(nodes: SessionNode[], o: { title?: string; player?: string; plans?: boolean } = {}): string {
  const lines = [`# ${o.title ?? 'Campaign'}`, ''];
  for (const n of nodes) {
    if (n.role === 'player') lines.push(`**${o.player ?? 'Player'}** (${n.turn ?? ''}): ${n.text}`, '');
    else {
      if (o.plans && n.plan) lines.push(...n.plan.split('\n').map((l) => `> ${l}`), '');
      lines.push(n.text, '');
    }
  }
  return lines.join('\n');
}

/** SillyTavern chat JSONL: a header with the names, then {name, is_user, mes, send_date} per message. */
export function toSillyTavern(nodes: SessionNode[], o: { player: string; character: string }): string {
  const date = (iso: string) => new Date(iso).toISOString();
  const head = { user_name: o.player, character_name: o.character, create_date: date(nodes[0]?.createdAt ?? new Date().toISOString()), chat_metadata: {} };
  const msgs = nodes.map((n) => ({ name: n.role === 'player' ? o.player : o.character, is_user: n.role === 'player', is_system: false, send_date: date(n.createdAt), mes: n.text, extra: {} }));
  return [head, ...msgs].map((x) => JSON.stringify(x)).join('\n') + '\n';
}
