/**
 * Game runtime (stage 2, ADR-0009): plays a scenario world with a GM engine on top of the session store.
 * Every action works on the tree: a turn adds a player node and the GM's answer; a swipe adds another answer
 * to the same input; an edit adds another version of the player's input; undo and select only move the head.
 * Engines are cheap to build, so each call restores a fresh one from the path it continues.
 */
import { BaselineEngine } from '../engine/baseline.ts';
import { engineFactory, type EngineContext, type StepOutput } from '../engine/types.ts';
import type { Scenario } from '../bench/scenario.ts';
import { CanonLedger, type CanonRow } from '../engine/canon.ts';

type CanonMeta = { rows?: CanonRow[]; user?: string[]; drop?: string[] };
import type { SessionNode, SessionStore } from './store.ts';

export interface GameOptions {
  store: SessionStore;
  scenario: Scenario;
  ctx: EngineContext;
  /** Engine mode (a BaselineEngine one: gm, gm-sized, baseline-plan…). */
  mode: string;
}

export class Game {
  constructor(private readonly o: GameOptions) {}

  private engine(): BaselineEngine {
    const e = engineFactory(this.o.mode)(this.o.scenario, this.o.ctx);
    if (!(e instanceof BaselineEngine)) throw new Error(`mode ${this.o.mode} cannot play sessions yet (only the single-GM engines can)`);
    return e;
  }

  /** The current branch, opening first. */
  current(): SessionNode[] {
    const h = this.o.store.head();
    return h ? this.o.store.path(h.id) : [];
  }

  /** Starts the campaign (the card's first message) or returns where it stands. */
  async open(): Promise<SessionNode> {
    const h = this.o.store.head();
    if (h) return h;
    const out = await this.engine().start();
    const node = this.o.store.add({ parentId: null, role: 'opening', text: out.visible });
    this.o.store.setMeta('scenario', this.o.scenario.id);
    this.o.store.setMeta('mode', this.o.mode);
    this.o.store.setHead(node.id);
    return node;
  }

  /** The player's turn and the GM's answer. */
  async say(text: string): Promise<SessionNode> {
    const head = this.o.store.head() ?? (await this.open());
    if (head.role === 'player') throw new Error('the last input has no answer yet: swipe or undo first');
    return this.answer(head, text);
  }

  /** Another answer to the same input. */
  async swipe(): Promise<SessionNode> {
    const head = this.o.store.head();
    if (!head || head.role !== 'gm' || !head.parentId) throw new Error('nothing to swipe: the last message is not an answer');
    const input = this.o.store.get(head.parentId)!;
    return this.reply(input);
  }

  /** Changes the player's last input and answers it again (the old version stays in the tree). */
  async edit(text: string): Promise<SessionNode> {
    const head = this.o.store.head();
    const input = head?.role === 'gm' && head.parentId ? this.o.store.get(head.parentId) : head?.role === 'player' ? head : undefined;
    if (!input || !input.parentId) throw new Error('no player input to edit');
    return this.answer(this.o.store.get(input.parentId)!, text);
  }

  /** Steps back over the last exchange; nothing is deleted. */
  undo(): SessionNode {
    const head = this.o.store.head();
    if (!head || head.role === 'opening') throw new Error('nothing to undo');
    let to = this.o.store.get(head.parentId!)!;
    if (to.role === 'player') to = this.o.store.get(to.parentId!)!;
    this.o.store.setHead(to.id);
    return to;
  }

  /** Moves to any message of the tree (another branch, an older swipe). */
  select(id: string): SessionNode {
    this.o.store.setHead(id);
    return this.o.store.get(id)!;
  }

  /** First-contact canon on the current branch (M2): the settled things (latest decision per thing) and the player's own points. */
  canon(): { rows: CanonRow[]; user: string[] } {
    const ledger = new CanonLedger();
    const user: string[] = [];
    for (const n of this.current().filter((x) => x.role === 'player')) {
      const c = n.meta?.canon as CanonMeta | undefined;
      for (const r of c?.rows ?? []) ledger.set(r);
      for (const t of c?.drop ?? []) ledger.drop(t);
      user.push(...(c?.user ?? []));
    }
    return { rows: ledger.rows, user };
  }

  /** Adds the player's own canon point (as ((canon: …)) would) from the last turn of this branch on. */
  canonSet(text: string): void {
    this.editCanon((c) => ({ ...c, user: [...(c.user ?? []), text] }));
  }

  /** Forgets a settled thing from the last turn on; the next mention decides it again. */
  canonDrop(term: string): void {
    this.editCanon((c) => ({ ...c, drop: [...(c.drop ?? []), term] }));
  }

  private editCanon(f: (c: CanonMeta) => CanonMeta): void {
    const p = [...this.current()].reverse().find((n) => n.role === 'player');
    if (!p) throw new Error('no turn yet: play a turn first');
    this.o.store.setNodeMeta(p.id, { canon: f((p.meta?.canon as CanonMeta | undefined) ?? {}) });
  }

  /** The answers to the current input: [index of the current one, all of them]. */
  swipes(): { index: number; all: SessionNode[] } {
    const head = this.o.store.head();
    if (!head || head.role !== 'gm') return { index: 0, all: head ? [head] : [] };
    const all = this.o.store.siblings(head.id);
    return { index: all.findIndex((n) => n.id === head.id), all };
  }

  private async answer(parent: SessionNode, text: string): Promise<SessionNode> {
    const turn = `t${this.o.store.path(parent.id).filter((n) => n.role === 'player').length + 1}`;
    const input = this.o.store.add({ parentId: parent.id, role: 'player', text, turn });
    return this.reply(input);
  }

  private async reply(input: SessionNode): Promise<SessionNode> {
    const e = this.engine();
    e.restore(this.o.store.path(input.parentId!));
    e.presetCanon(input.meta?.canon as CanonMeta | undefined);
    const turn = input.turn ?? 't1';
    const script = this.o.scenario.steps.find((s) => s.id === turn)?.script;
    const out: StepOutput = await e.step({ id: turn, player: input.text, ...(script ? { script } : {}) });
    if (out.error) {
      this.o.store.setHead(input.id);
      throw new Error(out.error);
    }
    const node = this.o.store.add({
      parentId: input.id,
      role: 'gm',
      text: out.visible,
      ...(e.lastPlan ? { plan: e.lastPlan } : {}),
      turn,
      meta: { mode: this.o.mode, calls: out.calls, costUsd: out.costUsd, latencyMs: out.latencyMs, usage: out.usage },
    });
    // What the model received for the input (director notes included) is needed to rebuild the chat later.
    if (e.lastSent !== undefined && e.lastSent !== input.text && input.sent === undefined) this.o.store.setSent(input.id, e.lastSent);
    // Canon settled on this turn belongs to the player's node: swiping the answer keeps it, editing the turn re-decides.
    if (e.lastCanon && !input.meta?.canon) this.o.store.setNodeMeta(input.id, { canon: e.lastCanon });
    this.o.store.setHead(node.id);
    return node;
  }
}
