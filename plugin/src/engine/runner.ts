/** Decides when to sync: soon after a change here, at once after a change elsewhere, and now and then in any case. */
import { type Engine, ServerWentBackError } from './engine';
import { type FlintServer, ServerError, SignedOutError } from './server';
import { MAX_BATCH_OPS } from '../../../shared/limits';
import type { Question } from './types';

export type State = 'starting' | 'synced' | 'syncing' | 'offline' | 'waiting' | 'error' | 'stopped' | 'paused';
export interface Status { state: State; message: string; at: number }

const AFTER_CHANGE = 700;
const POLL = 10_000;
const POLL_WHILE_LIVE = 60_000;
const HEARTBEAT = 25_000;

export class Runner {
  status: Status = { state: 'starting', message: '', at: 0 };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = Infinity;
  private running: Promise<void> | null = null;
  private wanted = false;
  private retry = 0;
  private closed = false;
  private asleep = false;
  private last = 0;
  private socket: WebSocket | null = null;
  private live = false;
  private liveRetry = 0;
  private liveTimer: ReturnType<typeof setTimeout> | undefined;
  private askedAbout = '';
  private readonly toldOf = new Set<string>();

  constructor(readonly engine: Engine, private readonly server: FlintServer, private readonly on: { status: (s: Status) => void; question: (q: Question) => void; damage: () => void }) {}

  start(): void { this.soon(0); }

  /** Something changed in the vault. */
  changed(): void {
    this.engine.hurry = this.running !== null;
    if (this.running) this.wanted = true; else this.soon(this.retry || AFTER_CHANGE);
  }
  /** Asked for by the person, or the network is back. */
  now(): void { this.retry = 0; if (this.running) this.wanted = true; else this.soon(0); if (!this.live) { this.liveRetry = 0; this.connect(); } }

  /** Phones stop apps that are not on screen, so the connection is given up in time. */
  sleep(asleep: boolean): void {
    if (this.asleep === asleep) return;
    // What was just written still goes out before the phone stops the app.
    if (asleep && this.due - Date.now() <= AFTER_CHANGE) { clearTimeout(this.timer); this.due = Infinity; void this.run(); }
    this.asleep = asleep;
    if (asleep) this.disconnect(); else this.now();
  }
  async stop(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.disconnect();
    await this.running;
  }
  async answer(remove: boolean): Promise<void> {
    await this.running;
    await this.engine.answer(remove);
    this.askedAbout = '';
    this.soon(0);
  }

  /** Deletes items in Flint's Trash for good, a few at a time. Syncing waits meanwhile. */
  async purge(ids: string[], progress: (ids: string[], done: number) => void): Promise<void> {
    await this.alone(async () => {
      for (let i = 0; i < ids.length; i += MAX_BATCH_OPS) { const some = ids.slice(i, i + MAX_BATCH_OPS); await this.server.purge(some); progress(some, i + some.length); }
    });
  }

  /** Repairs damaged items the way the person decided. Syncing waits meanwhile. */
  async repair(choices: { id: string; how: 'mine' | 'remove' }[]): Promise<void> {
    await this.alone(async () => { for (const c of choices) await this.engine.repair(c.id, c.how); });
  }

  private async alone(what: () => Promise<void>): Promise<void> {
    while (this.running) await this.running;
    const work = what();
    const over = work.then(() => {}, () => {}).then(() => { this.running = null; this.soon(0); });
    this.running = over;
    await work.finally(() => over);
  }

  private soon(ms: number): void {
    if (this.closed) return;
    const at = Date.now() + ms;
    // Typing goes on for a while, so a change does not push the time back.
    if (this.due <= at) return;
    clearTimeout(this.timer);
    this.due = at;
    this.timer = setTimeout(() => { this.due = Infinity; void this.run(); }, ms);
  }
  private set(state: State, message = ''): void {
    this.status = { state, message, at: state === 'synced' ? Date.now() : this.status.at };
    this.on.status(this.status);
  }

  private run(): Promise<void> {
    this.running ??= (async () => {
      await null;
      this.wanted = false;
      this.last = Date.now();
      this.set('syncing');
      let next = this.live ? POLL_WHILE_LIVE : POLL;
      try {
        await this.engine.sync();
        this.retry = 0;
        const q = this.engine.question;
        if (q) {
          this.set('waiting', q.side === 'server' ? `${q.count} files are gone from this device` : `${q.count} files were deleted on another device`);
          const about = `${q.side}:${q.count}:${q.examples.join()}`;
          if (about !== this.askedAbout) { this.askedAbout = about; this.on.question(q); }
        } else {
          this.set('synced');
          // Asked once. After that, the settings still offer the choice.
          const open = [...this.engine.damage.values()].filter((d) => d.ask && !this.toldOf.has(d.id));
          for (const d of open) this.toldOf.add(d.id);
          if (open.length) this.on.damage();
        }
        if (!this.live && !this.liveTimer) this.connect();
        next = Math.min(next, this.engine.again);
      } catch (err) {
        this.fail(err);
        next = this.retry;
      } finally {
        this.running = null;
      }
      if (this.status.state === 'stopped' || this.asleep) return;
      this.soon(this.wanted && !this.retry ? AFTER_CHANGE : next);
    })();
    return this.running;
  }

  private fail(err: unknown): void {
    if (err instanceof SignedOutError || err instanceof ServerWentBackError) {
      this.disconnect();
      this.set('stopped', err.message);
      return;
    }
    this.retry = Math.min(60_000, Math.max(3000, this.retry * 2));
    if (err instanceof ServerError && err.offline) { this.retry = Math.min(this.retry, 10_000); this.set('offline', 'Changes are sent when the server can be reached.'); return; }
    // Cloudflare itself says so when there is nothing at an address.
    if (err instanceof ServerError && err.status === 404) { this.set('error', 'There is no Flint server at this address any more'); return; }
    if (!(err instanceof ServerError)) console.error('Flint Sync', err);
    this.set('error', err instanceof Error ? err.message : String(err));
  }

  private connect(): void {
    clearTimeout(this.liveTimer);
    this.liveTimer = undefined;
    if (this.closed || this.asleep || this.socket || !this.server.account.token) return;
    let ws: WebSocket;
    try { ws = this.server.live(); } catch { return; }
    this.socket = ws;
    let answered = true;
    const lost = () => {
      clearInterval(beat);
      if (this.socket !== ws) return;
      const was = this.live;
      this.socket = null;
      this.live = false;
      if (this.closed || this.asleep) return;
      this.liveRetry = Math.min(30_000, Math.max(1000, this.liveRetry * 2));
      this.liveTimer = setTimeout(() => this.connect(), this.liveRetry * (0.5 + Math.random() / 2));
      if (was) this.soon(0); // finds out why
    };
    // A dead connection can look open for minutes, so silence counts as lost.
    const beat = setInterval(() => {
      if (!answered) { ws.close(); lost(); return; }
      answered = false;
      if (ws.readyState === 1) ws.send('ping');
    }, HEARTBEAT);
    ws.onopen = () => { if (this.socket !== ws) return; this.live = true; this.liveRetry = 0; if (Date.now() - this.last > 1000) this.soon(0); };
    ws.onmessage = (e) => {
      answered = true;
      if (this.socket !== ws || e.data === 'pong') return;
      if (e.data === 'bye') { ws.close(); lost(); return; }
      if (Number(e.data) > this.engine.newest) { this.engine.hurry = this.running !== null; if (this.running) this.wanted = true; else this.soon(this.retry); }
    };
    ws.onclose = lost;
  }
  private disconnect(): void {
    const ws = this.socket;
    this.socket = null;
    this.live = false;
    clearTimeout(this.liveTimer);
    this.liveTimer = undefined;
    ws?.close();
  }
}
