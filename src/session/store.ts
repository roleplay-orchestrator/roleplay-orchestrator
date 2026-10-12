/**
 * Session store (stage 2, ADR-0003, ADR-0009): one SQLite file per campaign. Messages form a tree — every
 * node points to its parent — so branches, swipes (siblings answering the same input) and edits (a sibling
 * with the changed text) are cheap and nothing is ever overwritten. The game master's private plan and the
 * cost of each answer are kept next to it. `heads` remembers where each named branch currently ends.
 */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export type NodeRole = 'opening' | 'player' | 'gm';

export interface SessionNode {
  id: string;
  parentId: string | null;
  role: NodeRole;
  /** What the reader sees (the player's input, or the GM's passage without the plan). */
  text: string;
  /** What the model received for a player turn (input plus director notes), when it differs from `text`. */
  sent?: string;
  /** The GM's private plan, if it wrote one. */
  plan?: string;
  /** Turn id ("t3"); the opening has none. */
  turn?: string;
  meta?: Record<string, unknown>;
  createdAt: string;
}

interface Row {
  id: string;
  parent_id: string | null;
  role: NodeRole;
  text: string;
  sent: string | null;
  plan: string | null;
  turn: string | null;
  meta: string | null;
  created_at: string;
}

const toNode = (r: Row): SessionNode => ({
  id: r.id,
  parentId: r.parent_id,
  role: r.role,
  text: r.text,
  ...(r.sent !== null ? { sent: r.sent } : {}),
  ...(r.plan !== null ? { plan: r.plan } : {}),
  ...(r.turn !== null ? { turn: r.turn } : {}),
  ...(r.meta !== null ? { meta: JSON.parse(r.meta) as Record<string, unknown> } : {}),
  createdAt: r.created_at,
});

export class SessionStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        parent_id TEXT REFERENCES nodes(id),
        role TEXT NOT NULL CHECK (role IN ('opening', 'player', 'gm')),
        text TEXT NOT NULL,
        sent TEXT,
        plan TEXT,
        turn TEXT,
        meta TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS nodes_parent ON nodes(parent_id);
      CREATE TABLE IF NOT EXISTS heads (name TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id));
    `);
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | undefined {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  add(n: Omit<SessionNode, 'id' | 'createdAt'> & { id?: string }): SessionNode {
    const node: SessionNode = { ...n, id: n.id ?? randomUUID(), createdAt: new Date().toISOString() };
    if (node.parentId && !this.get(node.parentId)) throw new Error(`unknown parent ${node.parentId}`);
    this.db
      .prepare('INSERT INTO nodes (id, parent_id, role, text, sent, plan, turn, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(node.id, node.parentId, node.role, node.text, node.sent ?? null, node.plan ?? null, node.turn ?? null, node.meta ? JSON.stringify(node.meta) : null, node.createdAt);
    return node;
  }

  /** Merges keys into a node's meta (canon decisions are kept on the player's node, so a GM swipe keeps them). */
  setNodeMeta(id: string, meta: Record<string, unknown>): void {
    const row = this.db.prepare('SELECT meta FROM nodes WHERE id = ?').get(id) as { meta: string | null } | undefined;
    const merged = { ...(row?.meta ? (JSON.parse(row.meta) as Record<string, unknown>) : {}), ...meta };
    this.db.prepare('UPDATE nodes SET meta = ? WHERE id = ?').run(JSON.stringify(merged), id);
  }

  /** Records what the model received for a player input (set once, after the first answer). */
  setSent(id: string, sent: string): void {
    this.db.prepare('UPDATE nodes SET sent = ? WHERE id = ?').run(sent, id);
  }

  get(id: string): SessionNode | undefined {
    const r = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Row | undefined;
    return r ? toNode(r) : undefined;
  }

  children(id: string | null): SessionNode[] {
    const rows = (id === null ? this.db.prepare('SELECT * FROM nodes WHERE parent_id IS NULL ORDER BY created_at, rowid').all() : this.db.prepare('SELECT * FROM nodes WHERE parent_id = ? ORDER BY created_at, rowid').all(id)) as unknown as Row[];
    return rows.map(toNode);
  }

  /** The other answers to the same input (swipes) or other versions of the same message (edits), in order. */
  siblings(id: string): SessionNode[] {
    const n = this.get(id);
    if (!n) return [];
    return this.children(n.parentId).filter((x) => x.role === n.role);
  }

  /** Root → node. */
  path(id: string): SessionNode[] {
    const out: SessionNode[] = [];
    let cur = this.get(id);
    while (cur) {
      out.push(cur);
      cur = cur.parentId ? this.get(cur.parentId) : undefined;
    }
    return out.reverse();
  }

  /** Nodes without children: the ends of all branches. */
  leaves(): SessionNode[] {
    const rows = this.db.prepare('SELECT * FROM nodes n WHERE NOT EXISTS (SELECT 1 FROM nodes c WHERE c.parent_id = n.id) ORDER BY created_at, rowid').all() as unknown as Row[];
    return rows.map(toNode);
  }

  head(name = 'main'): SessionNode | undefined {
    const r = this.db.prepare('SELECT node_id FROM heads WHERE name = ?').get(name) as { node_id: string } | undefined;
    return r ? this.get(r.node_id) : undefined;
  }

  setHead(id: string, name = 'main'): void {
    if (!this.get(id)) throw new Error(`unknown node ${id}`);
    this.db.prepare('INSERT INTO heads (name, node_id) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET node_id = excluded.node_id').run(name, id);
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM nodes').get() as { c: number }).c;
  }
}
