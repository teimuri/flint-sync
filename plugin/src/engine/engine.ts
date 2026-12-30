/**
 * Keeps a vault folder and a Flint server the same.
 *
 * Three things are compared for every note, file and folder: the disk, the server, and what the two last had in common.
 * What differs from the last on one side only is carried to the other side. If both sides differ, the newer text wins.
 *
 * Rules that protect the vault:
 *  - Nothing is written to the disk before all of it has arrived, been decrypted and been checked. What fails stays as it is here.
 *  - A version that loses, and a file that is removed, goes to the recovery folder first.
 *  - Only a file that was here before can count as deleted, and only when the disk itself confirms that it is gone.
 *  - Removing many files at once needs an answer from the person.
 *
 * It works in passes. A pass looks at everything, does what it can, and is repeated until there is nothing left to do.
 * So whatever interrupts it, the next pass starts from what is really there.
 */
import type { ItemOp, ItemRow } from '../../../shared/api';
import { MAX_BATCH_OPS, MAX_FILE_BYTES, MAX_ITEM_CHARS, TARGET_BATCH_CHARS } from '../../../shared/limits';
import { toBase64Url, utf8 } from '../../../src/lib/bytes';
import { decryptItem, encryptItem } from '../../../src/lib/crypto';
import { download, upload } from './files';
import { type Placed, baseOf, depth, dirOf, editedAt, fileName, isHidden, isSafeName, join, keyOf, kindOf, mimeFor, nameOf, numbered, parentsOf, pathsOf } from './paths';
import { ServerError, SignedOutError } from './server';
import { type Base, ChangedError, type Disk, type Damage, type Kind, type Meta, type Question, type Remote, type Server, type Stat, type StateChange, type Trashed, type Store } from './types';

type Bytes = Uint8Array<ArrayBuffer>;

/** The server is not the one this device knew: it lost data or went back in time. Nothing may be decided from it. */
export class ServerWentBackError extends Error {
  constructor() { super('The server has older data than this device has already seen, so syncing stopped. Nothing on this device was changed.'); }
}
/** Data from the server that did not pass its check. */
class DamagedError extends Error {}
/** It could not even be decrypted, so nobody can read it any more. Unlike a form that only a newer version knows. */
class BrokenError extends DamagedError {}

/**
 * Put in front of an entry that cannot be decrypted, with the revision that was lost. Every other device then hears of it,
 * and the one that still has exactly this revision puts it back. For a file with damaged parts, `broken` in its entry does the same.
 */
const MARK = /^damaged:(\d+):/;
/** Another device gets this long to repair something by itself before the person is asked. */
const REPAIR_WAIT = 60_000;
/** A file that is known to be damaged on the server is not downloaded all the time. */
const TRY_AGAIN = 60 * 60_000;

export interface EngineOptions {
  disk: Disk;
  server: Server;
  store: Store;
  key: CryptoKey;
  /** How long an odd state on the server may be a change that is still arriving. */
  settle?: number;
  /** How often one file (not note) may be uploaded again. Each version is stored whole. */
  fileInterval?: number;
  /** How often an ordinary update from another device leaves a copy in the recovery folder. */
  keepInterval?: number;
  /** How long other devices have to repair something before the person is asked. */
  repairWait?: number;
  now?: () => number;
  onProgress?: (what: string) => void;
}

/** A file counts as gone in numbers when at least this many, or this share of all files, disappear together. */
const MANY = 20;
const SOME = 5;
const SHARE = 0.25;
/** Clocks of file systems are coarse, so a file changed this recently is read again next time. */
const FRESH = 2000;
/** Stands for "an older version than the one on the server". */
const OLDER = 'older';

export async function hashOf(data: Bytes): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}
const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const sameBytes = (a: Bytes, b: Bytes) => a.length === b.length && a.every((v, i) => v === b[i]);
/** Known to have damaged or missing parts on the server. */
const isBroken = (r: Remote): boolean => r.meta.kind === 'file' && !!r.meta.broken && r.meta.broken === r.meta.blob;
const contentOf = (r: Remote): string => (r.meta.kind === 'note' ? (r.hash ?? '') : r.meta.kind === 'file' ? `blob:${r.meta.blob ?? r.id}` : '');

interface Local { at: Stat; hash: string; changed: boolean; skip: boolean }
interface Fresh { stat: Stat; kind: Kind }
/** `foreign`: what is sent cannot be read, so it must not replace the readable version kept here. */
interface Op { op: ItemOp; done: (rev: number) => void; foreign?: boolean }

export class Engine {
  private readonly remotes = new Map<string, Remote>();
  private readonly bases = new Map<string, Base>();
  private cursor = 0;
  private loaded = false;
  private readonly renames: [string, string][] = [];
  private readonly firstSeen = new Map<string, number>();
  private readonly uploaded = new Map<string, number>();
  private readonly kept = new Map<string, number>();
  private readonly approved = new Set<string>();
  private asked: string[] = [];
  /** Could not be written this time, so not to be tried over and over. */
  private readonly failed = new Set<string>();
  private changes = { remotes: new Set<string>(), bases: new Set<string>() };
  /** What could not be synced, and why. */
  readonly problems = new Map<string, string>();
  /** Files whose newest version is sent a little later, because they were sent only just now. */
  readonly waiting = new Set<string>();
  /** What is damaged on the server and could not be repaired without help, by item. */
  readonly damage = new Map<string, Damage>();
  /** Files whose damage the other devices have not been told about yet. */
  private readonly found = new Set<string>();
  private readonly tried = new Map<string, number>();
  /** Set while many removals wait for an answer. */
  question: Question | null = null;
  /** When to look again although nothing happened, in milliseconds from now. */
  again = Infinity;
  /** Set from outside when something new happened, so a long transfer makes way for it. */
  hurry = false;

  private readonly now: () => number;
  private readonly settle: number;
  private readonly fileInterval: number;
  private readonly keepInterval: number;
  private readonly repairWait: number;

  constructor(private readonly o: EngineOptions) {
    this.now = o.now ?? Date.now;
    this.settle = o.settle ?? 4000;
    this.fileInterval = o.fileInterval ?? 60_000;
    this.keepInterval = o.keepInterval ?? 10 * 60_000;
    this.repairWait = o.repairWait ?? REPAIR_WAIT;
  }

  /** Tells the engine that a file or folder was renamed. Without it, a renamed file is still recognized by its content. */
  renamed(from: string, to: string): void { this.renames.push([from, to]); }

  get newest(): number { return this.cursor; }
  get count(): number { return [...this.bases.values()].filter((b) => b.kind !== 'folder').length; }

  /** What is in Flint's Trash, as far as this device knows. */
  trashed(): Trashed[] { return [...this.remotes.values()].filter((r) => r.trashedAt !== null).map((r) => ({ id: r.id, kind: r.meta.kind, size: r.meta.kind === 'file' ? (r.meta.size ?? 0) : 0 })); }
  /** The checksums of files, with the time and size they belong to. */
  fingerprints(): Map<string, { hash: string; mtime: number; size: number }> {
    return new Map([...this.bases.values()].filter((b) => b.kind === 'file' && b.path && !b.writing).map((b) => [b.path, { hash: b.hash, mtime: b.mtime, size: b.size }]));
  }
  /** The person has agreed to delete this file here, so it is not asked about again when it is gone. */
  expect(path: string, yes: boolean): void {
    for (const b of this.bases.values()) if (b.kind !== 'folder' && b.path === path) { if (yes) this.approved.add(b.id); else this.approved.delete(b.id); }
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    const state = await this.o.store.load();
    this.cursor = state.cursor;
    for (const r of state.remotes) this.remotes.set(r.id, r);
    for (const b of state.bases) this.bases.set(b.id, b);
    this.loaded = true;
  }

  /** For the question before the first sync: how many notes and files the server has. */
  async look(): Promise<number> {
    await this.load();
    await this.pull();
    return [...this.remotes.values()].filter((r) => r.trashedAt === null && r.meta.kind !== 'folder').length;
  }

  /** The answer to `question`: carry the removals out, or bring the files back. */
  async answer(remove: boolean): Promise<void> {
    if (!this.question) return;
    if (remove) for (const id of this.asked) this.approved.add(id);
    // Without a common past, a file that is on one side only is a new file, and goes to the other side.
    else for (const id of this.asked) this.forget(id);
    this.asked = [];
    this.question = null;
    await this.flush();
  }

  /** Makes both sides the same. Resolves early when there is a question. */
  async sync(): Promise<void> {
    await this.load();
    this.again = Infinity;
    this.problems.clear();
    this.damage.clear();
    this.failed.clear();
    this.question = null;
    this.hurry = true;
    let restless = 0;
    for (let i = 0; i < 200; i++) {
      if (this.hurry) { this.hurry = false; await this.pull(); }
      let busy: boolean;
      try {
        busy = await this.mend() || await this.pass() || this.found.size > 0;
      } catch (err) {
        if (!(err instanceof ChangedError)) throw err;
        // Something is changing all the time, or the list of files is not up to date yet. Later it will be.
        if (err instanceof Waiting || ++restless > 10) { this.later(3000); return; }
        busy = true;
      } finally {
        await this.flush();
      }
      if (!busy || this.question) { if (this.failed.size) this.later(60_000); return; }
    }
    this.later(5000);
  }

  private later(ms: number): void { this.again = Math.min(this.again, Math.max(ms, 0)); }
  private problem(path: string, why: string): void { this.problems.set(path, why); }

  /* ---- Memory ---- */

  private put(base: Base): void { this.bases.set(base.id, base); this.changes.bases.add(base.id); }
  private forget(id: string): void { if (this.bases.delete(id)) this.changes.bases.add(id); }
  private know(remote: Remote): void { this.remotes.set(remote.id, remote); this.changes.remotes.add(remote.id); }

  private async flush(more: StateChange = {}): Promise<void> {
    const { remotes, bases } = this.changes;
    if (!remotes.size && !bases.size && more.cursor === undefined && !more.sealed) return;
    this.changes = { remotes: new Set(), bases: new Set() };
    try {
      await this.o.store.commit({
        ...more,
        remotes: [...remotes].flatMap((id) => this.remotes.get(id) ?? []), goneRemotes: [...remotes].filter((id) => !this.remotes.has(id)),
        bases: [...bases].flatMap((id) => this.bases.get(id) ?? []), goneBases: [...bases].filter((id) => !this.bases.has(id)),
      });
    } catch (err) {
      for (const id of remotes) this.changes.remotes.add(id);
      for (const id of bases) this.changes.bases.add(id);
      throw err;
    }
  }

  /* ---- Server ---- */

  /** Decrypts an item and checks that it makes sense. Encryption already proves that it is what a device of this vault once wrote. */
  private async open(row: { id: string; data: string }): Promise<{ meta: Meta; body: string }> {
    let value: Record<string, unknown>;
    try { value = await decryptItem<Record<string, unknown>>(this.o.key, row.id, row.data); } catch { throw new BrokenError('It is damaged on the server.'); }
    const { body, ...meta } = value as Meta & { body?: unknown };
    const ok = value && typeof meta.name === 'string' && (meta.folder === null || typeof meta.folder === 'string')
      && (meta.kind === 'folder' || (meta.kind === 'note' && typeof body === 'string')
        || (meta.kind === 'file' && typeof meta.key === 'string' && Number.isSafeInteger(meta.size) && Number.isSafeInteger(meta.chunks)));
    if (!ok) throw new DamagedError('It is not in a form this version can read.');
    return { meta: meta as Meta, body: (body as string | undefined) ?? '' };
  }

  /** What cannot be decrypted is fetched once more, in case it was only damaged on its way here. */
  private async openTwice(row: { id: string; rev: number; data: string }): Promise<{ meta: Meta; body: string }> {
    try { return await this.open(row); } catch (err) {
      if (!(err instanceof BrokenError) || MARK.test(row.data)) throw err;
      const again = (await this.o.server.changes(row.rev - 1)).items.find((i) => i.id === row.id && i.rev === row.rev);
      if (!again || again.data === row.data) throw err;
      row.data = again.data;
      return this.open(row);
    }
  }

  private async pull(): Promise<void> {
    for (let more = true; more;) {
      const page = await this.o.server.changes(this.cursor);
      const sealed: StateChange['sealed'] = [];
      for (const row of page.items) {
        if (row.id === 'config') continue;
        const have = this.remotes.get(row.id);
        if (have && have.rev >= row.rev) continue;
        // Gone for good, but it never could be read here. The copy on this device becomes a new file.
        if (row.deleted && have?.meta.damaged) this.forget(row.id);
        if (row.deleted) { this.remotes.delete(row.id); this.changes.remotes.add(row.id); continue; }
        try {
          const { meta, body } = await this.openTwice(row);
          this.know({ id: row.id, rev: row.rev, trashedAt: row.trashedAt, meta, hash: meta.kind === 'note' ? await hashOf(utf8(body)) : (meta.hash ?? null) });
        } catch (err) {
          if (!(err instanceof DamagedError)) throw err;
          // Remembered as damaged, so that it neither counts as deleted nor as new. The file here stays as it is.
          const base = this.bases.get(row.id);
          const kind = have?.meta.kind ?? base?.kind ?? 'file';
          const mark = MARK.exec(row.data);
          this.know({ id: row.id, rev: row.rev, trashedAt: base ? (have?.trashedAt ?? null) : row.trashedAt, hash: null, meta: { ...(have?.meta ?? { name: row.id, folder: null }), kind, damaged: err.message, lost: err instanceof BrokenError ? (mark ? Number(mark[1]) : 0) : undefined } });
          // The last version that could be read stays in the memory of this device. It may be the one to repair it with.
          if (err instanceof BrokenError) continue;
        }
        sealed.push({ id: row.id, rev: row.rev, data: row.data });
      }
      this.cursor = Math.max(this.cursor, page.cursor);
      // The items and the place in the list are stored together, so nothing can be skipped.
      await this.flush({ cursor: this.cursor, sealed });
      more = page.more;
    }
  }

  /** The item exactly as it is on the server. */
  private async sealedOf(r: Remote): Promise<string> {
    const kept = await this.o.store.sealed(r.id);
    if (kept?.rev === r.rev) return kept.data;
    return (await this.rowOf(r)).data;
  }
  private async rowOf(r: Remote): Promise<ItemRow> {
    const page = await this.o.server.changes(r.rev - 1);
    const row = page.items.find((i) => i.id === r.id && i.rev === r.rev);
    if (!row) { await this.pull(); throw new ChangedError(r.meta.name); }
    return row;
  }

  private async noteOf(r: Remote): Promise<Bytes> {
    const { body } = await this.open({ id: r.id, data: await this.sealedOf(r) });
    const data = utf8(body);
    if (await hashOf(data) !== r.hash) throw new DamagedError('Its text does not match its checksum.');
    return data;
  }

  /** Fetches a file whole and checks it before anything is done with it. */
  private async fileOf(r: Remote): Promise<{ data: Bytes; hash: string }> {
    const get = async (): Promise<{ data: Bytes; hash: string }> => {
      let data: Bytes;
      try {
        data = await download(this.o.server, r.meta);
      } catch (err) {
        if (err instanceof SignedOutError || (err instanceof ServerError && err.status !== 404)) throw err;
        throw new BrokenError(err instanceof ServerError ? 'Parts of it are missing on the server.' : 'It is damaged on the server.');
      }
      const hash = await hashOf(data);
      if (data.length !== r.meta.size || (r.meta.hash && r.meta.hash !== hash)) throw new BrokenError('It is incomplete on the server.');
      return { data, hash };
    };
    const { data, hash } = await get().catch((err: unknown) => { if (err instanceof BrokenError) return get(); throw err; }).catch((err: unknown) => {
      if (err instanceof BrokenError) { this.tried.set(r.id, this.now()); if (!isBroken(r)) this.found.add(r.id); }
      throw err;
    });
    if (r.hash !== hash) this.know({ ...r, hash });
    return { data, hash };
  }

  /** Sends operations in groups. What belongs together is saved together or not at all. */
  private async push(groups: Op[][]): Promise<void> {
    let batch: Op[] = [];
    let size = 0;
    let conflict = false;
    const send = async () => {
      if (!batch.length) return;
      const now = batch;
      batch = [];
      size = 0;
      const results = await this.o.server.save(now.map((b) => b.op));
      const sealed: StateChange['sealed'] = [];
      const revs: number[] = [];
      for (const [i, result] of results.entries()) {
        const { op, done, foreign } = now[i]!;
        if (result.ok) {
          done(result.rev);
          revs.push(result.rev);
          if (!foreign) sealed.push({ id: op.id, rev: result.rev, data: op.data });
          continue;
        }
        conflict = true;
        // Flint keeps a trace of every item for good. A lost or older one means that the server lost data.
        if (op.base > 0 && (!result.current || result.current.rev < op.base)) throw new ServerWentBackError();
      }
      // Revisions are consecutive, so if ours follow directly there is nothing else to fetch.
      revs.sort((a, b) => a - b);
      if (revs.length === results.length && revs[0] === this.cursor + 1 && revs.at(-1) === this.cursor + revs.length) this.cursor = revs.at(-1)!;
      await this.flush({ cursor: this.cursor, sealed });
    };
    for (const group of groups) {
      const chars = group.reduce((n, g) => n + g.op.data.length, 0);
      if (batch.length && (batch.length + group.length > MAX_BATCH_OPS || size + chars > TARGET_BATCH_CHARS)) await send();
      batch.push(...group);
      size += chars;
    }
    await send();
    if (conflict) await this.pull();
  }

  /** An operation that stores `meta` (and the text of a note) as the next version of an item. */
  private async store(id: string, old: Remote | null, meta: Meta, body: Bytes | null, hash: string, after: () => void): Promise<Op | null> {
    const data = await encryptItem(this.o.key, id, body ? { ...meta, body: fromExact(body) } : meta);
    if (data.length > MAX_ITEM_CHARS) return null;
    return {
      op: { id, base: old?.rev ?? 0, data, trashedAt: null, blob: meta.kind === 'file' ? (meta.blob ?? null) : null },
      done: (rev) => { this.know({ id, rev, trashedAt: null, meta, hash }); after(); },
    };
  }

  private async trash(r: Remote, after: () => void = () => {}): Promise<Op> {
    const trashedAt = this.now();
    return {
      op: { id: r.id, base: r.rev, data: await this.sealedOf(r), trashedAt, blob: r.meta.blob ?? null },
      done: (rev) => { this.know({ ...r, rev, trashedAt }); after(); },
    };
  }

  /** A new place for an item, everything else as it is. */
  private async place(r: Remote, name: string, folder: string | null, after: () => void = () => {}): Promise<Op> {
    const meta: Meta = { ...r.meta, name, folder, edited: Math.max(this.now(), editedAt(r) + 1) };
    const op = await this.store(r.id, r, meta, r.meta.kind === 'note' ? await this.noteOf(r) : null, r.hash ?? '', after);
    if (!op) throw new DamagedError('It is too large to change.');
    if (r.hash === null) { const { done } = op; op.done = (rev) => { done(rev); this.know({ ...this.remotes.get(r.id)!, hash: null }); }; }
    return op;
  }

  /* ---- Disk ---- */

  private async readLocal(path: string): Promise<{ data: Bytes; hash: string; mtime: number; size: number }> {
    // The time is taken before reading. If the file changes in between, the time no longer fits and it is read again.
    const stat = await this.o.disk.stat(path);
    if (!stat || stat.folder) throw new ChangedError(path);
    const data = await this.o.disk.read(path);
    return { data, hash: await hashOf(data), mtime: this.timeOf(stat), size: stat.size };
  }
  private timeOf(stat: Stat): number { return Math.abs(this.now() - stat.mtime) < FRESH ? -1 : stat.mtime; }

  /** Writes a version that has passed its checks, then makes sure that it is what the disk has. */
  private async write(base: Base, path: string, data: Bytes, hash: string, expected: Bytes | null, meta: Meta): Promise<void> {
    this.put({ ...base, path, writing: hash });
    await this.flush();
    const mtime = Math.min((base.kind === 'note' ? meta.modified : meta.created) ?? this.now(), this.now());
    try {
      await this.o.disk.write(path, data, expected, { mtime, ctime: meta.created ?? mtime });
    } catch (err) {
      if (!expected) {
        // Nothing was there before, so what is there now is only a piece of ours.
        if (!(err instanceof ChangedError) && await this.o.disk.stat(path)) {
          const piece = await this.o.disk.read(path).catch(() => null);
          if (piece && sameBytes(piece, data.slice(0, piece.length))) await this.o.disk.remove(path, piece).catch(() => {});
        }
        this.forget(base.id);
      } else if (err instanceof ChangedError) this.put({ ...base, content: OLDER });
      this.failed.add(base.id);
      if (err instanceof ChangedError) this.failed.delete(base.id);
      throw err;
    }
    const now = await this.readLocal(path);
    const cut = now.data.length < data.length && sameBytes(now.data, data.slice(0, now.data.length));
    if (now.hash === hash) this.put({ ...base, path, hash, mtime: now.mtime, size: now.size, writing: undefined });
    // The disk did not take all of it. `writing` stays, so the next pass writes it anew.
    else if (cut) throw new ChangedError(path);
    // Someone typed right after it was written. That is a change like any other.
    else this.put({ ...base, path, hash, mtime: -1, size: now.size, writing: undefined });
  }

  /** Copies a version to the recovery folder. If that fails, the version is not touched. */
  private async keep(path: string, data: Bytes): Promise<void> {
    await this.o.disk.keep(path, data);
    this.kept.set(keyOf(path), this.now());
  }

  /** A free name next to where the file is now. */
  private async aside(stat: Stat, kind: Kind, taken: (key: string) => boolean): Promise<void> {
    const dir = dirOf(stat.path);
    const name = nameOf(stat.path, kind);
    for (let n = 1; ; n++) {
      const path = join(dir, fileName({ kind, name: numbered(name, kind, n) }));
      if (taken(keyOf(path)) || await this.o.disk.stat(path)) continue;
      return this.move(stat.path, path);
    }
  }
  private async move(from: string, to: string): Promise<void> {
    await this.o.disk.rename(from, to);
    this.follow(from, to);
  }

  /** After a rename on the disk, by whomever: remembers where everything is now. What it means is decided later. */
  private follow(from: string, to: string): void {
    const [a, b] = [keyOf(from), keyOf(to)];
    const inside = (path: string, key: string) => keyOf(path) === key || keyOf(path).startsWith(`${key}/`);
    const moved = [...this.bases.values()].filter((base) => inside(base.path, a));
    // Obsidian also reports every file in a renamed folder. Those have already been followed.
    if (!moved.length) return;
    // Whatever was at the new place has gone.
    for (const base of [...this.bases.values()]) if (a !== b && inside(base.path, b) && !inside(base.path, a)) this.put({ ...base, path: '' });
    for (const base of moved) this.put({ ...base, path: to + base.path.slice(from.length) });
  }

  /* ---- Repair ---- */

  /**
   * Repairs what this device has exactly, and tells the other devices about the rest. True if it did something.
   * "Exactly" is never a guess: the same revision of an entry, or a file with the same checksum.
   */
  private async mend(): Promise<boolean> {
    const groups: Op[][] = [];
    let did = false;
    // If nothing at all can be read, it is not the entries that are wrong.
    const readable = [...this.remotes.values()].some((r) => !r.meta.damaged);
    for (const r of [...this.remotes.values()]) {
      const lost = r.meta.damaged ? r.meta.lost as number | undefined : undefined;
      if (r.trashedAt === null && lost !== undefined && readable) {
        const kept = await this.o.store.sealed(r.id);
        if (lost && kept?.rev === lost) {
          const { meta, body } = await this.open(kept);
          const hash = meta.kind === 'note' ? await hashOf(utf8(body)) : (meta.hash ?? null);
          groups.push([{ op: { id: r.id, base: r.rev, data: kept.data, trashedAt: null, blob: meta.blob ?? null }, done: (rev) => this.know({ id: r.id, rev, trashedAt: null, meta, hash }) }]);
        } else if (!lost) {
          const row = await this.rowOf(r);
          const data = `damaged:${r.rev}:${row.data}`;
          if (data.length <= MAX_ITEM_CHARS) groups.push([{ op: { id: r.id, base: r.rev, data, trashedAt: row.trashedAt, blob: row.blob }, foreign: true, done: (rev) => this.know({ ...r, rev, meta: { ...r.meta, lost: r.rev } }) }]);
        }
      } else if (r.trashedAt === null && this.found.has(r.id)) {
        const op = await this.store(r.id, r, { ...r.meta, broken: r.meta.blob }, null, r.hash ?? '', () => {});
        if (op) groups.push([{ op: op.op, done: (rev) => this.know({ ...r, rev, meta: { ...r.meta, broken: r.meta.blob } }) }]);
      } else if (r.trashedAt === null && isBroken(r)) {
        const b = this.bases.get(r.id);
        if (!b?.path || b.writing || b.content !== contentOf(r) || b.hash === OLDER || b.hash !== (r.meta.hash ?? b.hash)) continue;
        const now = await this.o.disk.stat(b.path);
        if (!now || now.folder || now.size !== b.size || (await this.readLocal(b.path)).hash !== b.hash) continue;
        // Counts as changed here, so it is uploaded anew. The damaged one goes to Flint's Trash.
        this.put({ ...b, hash: OLDER, mtime: -1 });
        did = true;
      }
    }
    this.found.clear();
    if (groups.length) await this.push(groups);
    return did || groups.length > 0;
  }

  /** Remembers that the person may have to decide. Other devices get a while to repair it first. */
  private harmed(r: Remote, path: string, stat: Stat | undefined): void {
    this.damage.set(r.id, { id: r.id, path, kind: r.meta.kind, unknown: !!r.meta.damaged && !this.bases.has(r.id) && r.meta.name === r.id, mine: stat ? stat.mtime : null, ask: !this.unsettled(`damaged:${r.id}`, this.repairWait) });
  }

  /** The person's decision about something in `damage`: use the copy on this device, or give it up. */
  async repair(id: string, how: 'mine' | 'remove'): Promise<void> {
    const [r, d] = [this.remotes.get(id), this.damage.get(id)];
    // It may have been repaired since the question was asked.
    if (!r || !d || r.trashedAt !== null || !(r.meta.damaged || isBroken(r))) return;
    if ((how === 'mine') !== (d.mine !== null)) return;
    const { damaged, lost: _lost, broken: _broken, ...meta } = r.meta;
    const b = this.bases.get(id);
    if (how === 'remove') {
      const trashedAt = this.now();
      if (damaged) {
        const row = await this.rowOf(r);
        await this.push([[{ op: { id, base: r.rev, data: row.data, trashedAt, blob: row.blob }, foreign: true, done: (rev) => { this.know({ ...r, rev, trashedAt }); this.forget(id); } }]]);
      } else {
        // A device that has a copy after all sees `givenUp` and does not delete it.
        const next = { ...r.meta, givenUp: true } as Meta;
        const op = await this.store(id, r, next, null, r.hash ?? '', () => {});
        await this.push([[{ op: { ...op!.op, trashedAt }, done: (rev) => { this.know({ ...r, rev, trashedAt, meta: next }); this.forget(id); } }]]);
      }
    } else if (!damaged) {
      // The same as a change made here just now. The damaged file goes to Flint's Trash.
      const base: Base = b ?? { id, kind: 'file', path: d.path, name: nameOf(d.path, 'file'), folder: meta.folder, hash: OLDER, content: '', mtime: -1, size: 0 };
      this.put({ ...base, hash: OLDER, content: contentOf(r), mtime: -1, writing: undefined });
    } else if (b) {
      const now = b.kind === 'note' ? await this.readLocal(b.path) : null;
      if (now && !isText(now.data)) throw new Error('It is not plain text, although its name ends in .md.');
      const next = { ...meta, kind: b.kind, name: b.name, folder: b.folder, edited: Math.max(this.now(), editedAt(r) + 1), ...(now ? { modified: Math.min(d.mine ?? this.now(), this.now()) } : {}) } as Meta;
      const op = await this.store(id, r, next, now?.data ?? null, now?.hash ?? '', () => {
        if (now) this.put({ ...b, hash: now.hash, content: now.hash, mtime: now.mtime, size: now.size, writing: undefined });
      });
      if (!op) throw new Error('This note is too large to sync. Split it into smaller notes.');
      if (b.kind === 'file') { const { done } = op; op.done = (rev) => { done(rev); this.know({ ...this.remotes.get(id)!, hash: meta.hash ?? null }); }; }
      await this.push([[op]]);
    }
    this.firstSeen.delete(`damaged:${id}`);
    this.damage.delete(id);
    await this.flush();
  }

  /* ---- One pass ---- */

  /** Returns true if it did something, so that another look is needed. */
  private async pass(): Promise<boolean> {
    const { disk } = this.o;
    const list = await disk.list();
    for (const [from, to] of this.renames.splice(0)) this.follow(from, to);

    const onDisk = new Map<string, Stat>();
    for (const s of list) {
      if (isHidden(s.path)) continue;
      if (!s.path.split('/').every(isSafeName)) { this.problem(s.path, 'Its name has characters that cannot be synced.'); continue; }
      if (onDisk.has(keyOf(s.path))) { this.problem(s.path, 'Another file here has the same name except for capitals.'); continue; }
      onDisk.set(keyOf(s.path), s);
    }

    /* What the server has. */
    const live = new Map<string, Placed>();
    const damaged = new Set<string>();
    for (const r of this.remotes.values()) {
      if (r.trashedAt !== null) continue;
      if (r.meta.damaged) {
        damaged.add(r.id);
        const path = this.bases.get(r.id)?.path;
        const stat = path ? onDisk.get(keyOf(path)) : undefined;
        this.problem(path || `Item ${r.id}`, `${String(r.meta.damaged)}${stat ? ' The copy on this device was left as it is.' : ''}`);
        if (r.meta.lost !== undefined) this.harmed(r, path || `Item ${r.id}`, stat);
      }
      live.set(r.id, { id: r.id, kind: r.meta.kind, name: r.meta.name, folder: r.meta.folder });
    }
    const parents = parentsOf(live);
    /** Left alone in this pass: neither changed, nor taken for new or deleted. */
    const held = new Set<string>(damaged);
    for (const r of live.values()) {
      if (r.folder !== null && damaged.has(r.folder)) held.add(r.id);
      if (!isSafeName(fileName(r)) && !damaged.has(r.id)) { held.add(r.id); this.problem(r.name, 'Its name cannot be used for a file on this device.'); }
      // Deleting a folder on the website can arrive in parts. What is in it would move to the top level for a moment.
      if (r.folder !== null && parents.get(r.id) !== r.folder && this.bases.has(r.id) && this.unsettled(`parent:${r.id}:${r.folder}`)) held.add(r.id);
    }
    const under = (id: string): boolean => { for (let p: string | null | undefined = id; p; p = parents.get(p)) if (held.has(p)) return true; return false; };
    for (const r of live.values()) if (parents.get(r.id) && under(parents.get(r.id)!)) held.add(r.id);

    if (await this.untangle(live, parents, held)) return true;

    /* Where everything we know is on the disk. */
    const free = new Map(onDisk);
    const at = new Map<string, Stat>();
    const missing: Base[] = [];
    for (const b of this.bases.values()) {
      const s = b.path ? free.get(keyOf(b.path)) : undefined;
      if (s && s.folder === (b.kind === 'folder')) { at.set(b.id, s); free.delete(keyOf(b.path)); } else missing.push(b);
    }
    await this.recognize(missing, free, at);

    const folderAt = new Map<string, string>();
    for (const [id, s] of at) if (s.folder) folderAt.set(keyOf(s.path), id);

    /* Has it changed here? */
    const local = new Map<string, Local>();
    for (const [id, s] of at) {
      const b = this.bases.get(id)!;
      const state: Local = { at: s, hash: b.hash, changed: false, skip: held.has(id) };
      local.set(id, state);
      if (b.kind === 'folder' || state.skip) continue;
      if (!b.writing && b.mtime === s.mtime && b.size === s.size) continue;
      if (s.size > MAX_FILE_BYTES) { state.skip = true; this.problem(s.path, 'It is larger than 100 MB.'); continue; }
      let now;
      try { now = await this.readLocal(s.path); } catch (err) {
        if (err instanceof ChangedError) throw err;
        state.skip = true;
        this.problem(s.path, 'It could not be read.');
        continue;
      }
      if (b.writing) {
        if (now.hash !== b.writing && now.hash !== b.hash) {
          // The app was closed in the middle of writing. What is there may be cut off, so it is kept aside and written anew.
          await this.keep(s.path, now.data);
          this.put({ ...b, path: s.path, hash: now.hash, content: OLDER, mtime: now.mtime, size: now.size, writing: undefined });
          return true;
        }
        this.put({ ...b, path: s.path, hash: now.hash, content: now.hash === b.writing ? b.content : OLDER, mtime: now.mtime, size: now.size, writing: undefined });
        return true;
      }
      if (now.hash === b.hash) { if (now.mtime !== b.mtime || now.size !== b.size) this.put({ ...b, mtime: now.mtime, size: now.size }); continue; }
      if (b.kind === 'note' && !isText(now.data)) { state.skip = true; this.problem(s.path, 'It is not plain text, although its name ends in .md.'); continue; }
      state.hash = now.hash;
      state.changed = true;
    }

    /* Decide, item by item. Whatever changes the picture is written down, and the next pass sees the new picture. */
    let redo = false;
    const placed = new Map<string, Placed>();
    const mine = new Set<string>();
    const moves: Base[] = [];
    const updates: Base[] = [];
    const removals: Base[] = [];
    const goneFolders: Base[] = [];
    const toTrash: Base[] = [];
    const lostFolders: Base[] = [];
    const unbased = new Map<string, Remote>();
    const paths = pathsOf(live, parents);
    for (const r of live.values()) if (!this.bases.has(r.id) && !held.has(r.id)) unbased.set(`${r.kind}:${keyOf(paths.get(r.id)!)}`, this.remotes.get(r.id)!);
    const freshFolder = (path: string) => `new:${keyOf(path)}`;
    const parentAt = (path: string): string | null => { const dir = dirOf(path); return dir ? (folderAt.get(keyOf(dir)) ?? freshFolder(dir)) : null; };

    for (const b of [...this.bases.values()]) {
      const r = live.has(b.id) ? this.remotes.get(b.id)! : undefined;
      const here = local.get(b.id);
      if (held.has(b.id) || here?.skip) continue;
      if (!r) {
        if (!here) { this.forget(b.id); redo = true; continue; }
        // Another device gave it up because it was damaged. This one still has a copy, which goes back to the server.
        if (this.remotes.get(b.id)?.meta.givenUp) { this.forget(b.id); redo = true; continue; }
        const heir = unbased.get(`${b.kind}:${keyOf(here.at.path)}`);
        if (b.kind === 'folder') {
          if (heir) { this.forget(b.id); this.put({ ...b, id: heir.id, name: heir.meta.name, folder: parents.get(heir.id)! }); redo = true; } else goneFolders.push(b);
        } else if (here.changed) {
          // Edited here and deleted elsewhere: the edit is worth more. It goes back to the server as a new file.
          this.forget(b.id); redo = true;
        } else if (heir) {
          // Another version of it has taken its place.
          this.forget(b.id); this.put({ ...b, id: heir.id, path: here.at.path, name: heir.meta.name, folder: parents.get(heir.id)!, content: OLDER }); redo = true;
        } else removals.push(b);
        continue;
      }
      const theirs = b.kind !== 'folder' && contentOf(r) !== b.content;
      if (!here) {
        // Never written completely, or changed elsewhere since: it comes back. Otherwise it was deleted here.
        if (b.writing || theirs) { this.forget(b.id); redo = true; } else if (b.kind === 'folder') lostFolders.push(b); else toTrash.push(b);
        continue;
      }
      if (here.changed && theirs) { await this.decide(b, here, r); redo = true; continue; }

      const parent = parents.get(b.id)!;
      const name = nameOf(here.at.path, b.kind);
      const folder = parentAt(here.at.path);
      const movedHere = name !== b.name || folder !== b.folder;
      const movedThere = r.meta.name.normalize('NFC') !== b.name || parent !== b.folder;
      if (movedThere && r.meta.name.normalize('NFC') === name && parent === folder) { this.put({ ...b, name, folder }); redo = true; continue; }
      if (movedHere && !movedThere) { placed.set(b.id, { id: b.id, kind: b.kind, name, folder }); mine.add(b.id); } else {
        placed.set(b.id, { id: b.id, kind: b.kind, name: r.meta.name, folder: parent });
        if (movedThere) moves.push(b);
      }
      if (theirs) updates.push(b);
    }
    if (redo) return true;

    /* New on this device. */
    const fresh = new Map<string, Fresh>();
    for (const [key, s] of free) {
      const kind = kindOf(s.path, s.folder);
      const pair = unbased.get(`${kind}:${key}`);
      if (pair) { if (await this.join(pair, s, parents.get(pair.id)!)) redo = true; else held.add(pair.id); continue; }
      if (!s.folder && s.size > MAX_FILE_BYTES) { this.problem(s.path, 'It is larger than 100 MB.'); continue; }
      fresh.set(freshFolder(s.path), { stat: s, kind });
    }
    if (redo) return true;
    for (const [id, f] of fresh) {
      placed.set(id, { id, kind: f.kind, name: nameOf(f.stat.path, f.kind), folder: parentAt(f.stat.path) });
      mine.add(id);
    }
    /* New on the server. */
    for (const r of unbased.values()) if (!held.has(r.id)) placed.set(r.id, { id: r.id, kind: r.meta.kind, name: r.meta.name, folder: parents.get(r.id)! });
    for (const r of live.values()) if (held.has(r.id) && !placed.has(r.id)) placed.set(r.id, { ...r, folder: parents.get(r.id)! });

    /* A folder is only gone if nothing is left that belongs in it. */
    const gone = new Set([...goneFolders, ...lostFolders].map((b) => b.id));
    for (const p of placed.values()) if (p.folder && gone.has(p.folder)) { this.forget(p.folder); gone.delete(p.folder); redo = true; }
    if (redo) return true;

    /* Folders moved into each other on two devices: ours goes to the top level, which breaks the circle. */
    const places = parentsOf(placed);
    for (const id of mine) {
      const p = placed.get(id)!;
      if (p.kind !== 'folder' || p.folder === null || places.get(id) !== null || !placed.has(p.folder)) continue;
      const s = local.get(id)!.at;
      if (!dirOf(s.path)) continue;
      const top = baseOf(s.path);
      if (onDisk.has(keyOf(top))) await this.aside(s, 'folder', (k) => onDisk.has(k)); else await this.move(s.path, top);
      return true;
    }

    /* Two things that want the same place: the one that is only here gets another name. */
    const targets = pathsOf(placed, places);
    const holder = new Map<string, string>();
    const taken = (key: string) => holder.has(key) || onDisk.has(key);
    for (const p of placed.values()) if (!mine.has(p.id)) holder.set(keyOf(targets.get(p.id)!), p.id);
    for (const id of mine) {
      const key = keyOf(targets.get(id)!);
      if (holder.has(key)) { await this.aside(fresh.get(id)?.stat ?? local.get(id)!.at, placed.get(id)!.kind, taken); return true; }
      holder.set(key, id);
    }

    /* Deleted here: the disk itself has the last word. */
    for (const b of [...toTrash, ...lostFolders]) {
      if (b.path && !onDisk.has(keyOf(b.path)) && (await disk.stat(b.path))?.folder === (b.kind === 'folder')) throw new Waiting();
    }
    if (this.tooMany('server', toTrash) || this.tooMany('device', removals)) return false;

    /* Server to disk. */
    let did = false;
    for (const b of removals) {
      const { path } = local.get(b.id)!.at;
      if (!await this.attempt(path, async () => {
        const now = await this.readLocal(path);
        if (now.hash !== b.hash) throw new ChangedError(path);
        await this.keep(path, now.data);
        await disk.remove(path, now.data);
      })) continue;
      this.forget(b.id);
      onDisk.delete(keyOf(path));
      did = true;
    }

    const byDepth = (a: Placed, b: Placed) => depth(targets.get(a.id)!) - depth(targets.get(b.id)!);
    const incoming = [...placed.values()].filter((p) => !mine.has(p.id) && !held.has(p.id));
    const moving = new Set(moves.map((b) => b.id));
    const dirNow = (id: string | null): string | null => (id === null ? '' : (this.bases.get(id)?.path || null));
    /** Moves whatever is in the way aside. It is on its own way to somewhere else. */
    const makeRoom = async (path: string, id: string): Promise<boolean> => {
      const other = onDisk.get(keyOf(path));
      if (!other || (this.bases.get(id)?.path && keyOf(this.bases.get(id)!.path) === keyOf(path))) return false;
      await this.aside(other, kindOf(other.path, other.folder), taken);
      return true;
    };
    for (const p of incoming.filter((i) => i.kind === 'folder').sort(byDepth)) {
      const known = this.bases.get(p.id);
      if (known && !moving.has(p.id)) continue;
      const dir = dirNow(p.folder);
      if (dir === null) continue;
      const path = join(dir, p.name);
      if (await makeRoom(path, p.id)) return true;
      if (known) {
        if (!await this.attempt(path, async () => { await this.move(known.path, path); })) continue;
        this.put({ ...this.bases.get(p.id)!, name: p.name.normalize('NFC'), folder: p.folder });
        return true;
      }
      if (!await this.attempt(path, () => disk.mkdir(path))) continue;
      this.put({ id: p.id, kind: 'folder', path, name: p.name.normalize('NFC'), folder: p.folder, hash: '', content: '', mtime: 0, size: 0 });
      onDisk.set(keyOf(path), { path, folder: true, mtime: 0, size: 0 });
      did = true;
    }
    for (const b of moves) {
      if (b.kind === 'folder') continue;
      const p = placed.get(b.id)!;
      const dir = dirNow(p.folder);
      if (dir === null) continue;
      const path = join(dir, fileName(p));
      const from = this.bases.get(b.id)!.path;
      if (await makeRoom(path, b.id)) return true;
      if (path !== from && !await this.attempt(path, () => this.move(from, path))) continue;
      const stat = onDisk.get(keyOf(from));
      onDisk.delete(keyOf(from));
      if (stat) onDisk.set(keyOf(path), { ...stat, path });
      this.put({ ...this.bases.get(b.id)!, name: p.name.normalize('NFC'), folder: p.folder });
      did = true;
    }

    /* Texts first. Files can be large, so they make way when something new happens. */
    const arrivals = [...updates.map((b) => b.id), ...incoming.filter((p) => p.kind !== 'folder' && !this.bases.has(p.id)).map((p) => p.id)];
    for (const kind of ['note', 'file'] as const) {
      for (const id of arrivals) {
        const r = this.remotes.get(id)!;
        if (r.meta.kind !== kind) continue;
        if (this.failed.has(id)) continue;
        if (kind === 'file' && did && this.hurry) return true;
        const old = this.bases.get(id);
        const dir = dirNow(placed.get(id)!.folder);
        if (!old && dir === null) continue;
        const path = old?.path || join(dir!, fileName(r.meta));
        if (!old && await makeRoom(path, id)) return true;
        const harmed = () => this.harmed(this.remotes.get(id)!, path, old ? onDisk.get(keyOf(path)) : undefined);
        if (isBroken(r) && this.now() - (this.tried.get(id) ?? -Infinity) < TRY_AGAIN) {
          this.problem(path, `It is damaged on the server.${old ? ' The copy on this device was left as it is.' : ''}`);
          harmed();
          continue;
        }
        this.o.onProgress?.(r.meta.name);
        if (!await this.attempt(path, async () => {
          const { data, hash } = kind === 'note' ? { data: await this.noteOf(r), hash: r.hash! } : await this.fileOf(r);
          const next: Base = { ...(old ?? { id, kind, path, mtime: -1, size: 0, hash: '' }), name: old?.name ?? r.meta.name.normalize('NFC'), folder: old ? old.folder : placed.get(id)!.folder, content: contentOf(r) };
          if (!old) { await this.write(next, path, data, hash, null, r.meta); return; }
          const before = await this.readLocal(path);
          if (before.hash !== old.hash) throw new ChangedError(path);
          if (before.hash === hash) { this.put({ ...next, mtime: before.mtime, size: before.size }); return; }
          if (this.now() - (this.kept.get(keyOf(path)) ?? -Infinity) >= this.keepInterval) await this.keep(path, before.data);
          await this.write(next, path, data, hash, before.data, r.meta);
        })) { if (this.found.has(id) || isBroken(r)) harmed(); else this.failed.add(id); continue; }
        did = true;
      }
    }
    for (const b of goneFolders.sort((x, y) => depth(y.path) - depth(x.path))) {
      const prefix = `${keyOf(b.path)}/`;
      if ([...onDisk.keys()].some((k) => k.startsWith(prefix))) continue;
      try { await disk.rmdir(b.path); } catch { /* has something hidden in it: it stays, as a new folder */ }
      onDisk.delete(keyOf(b.path));
      this.forget(b.id);
      did = true;
    }
    if (did) return true;

    return this.send(placed, mine, fresh, local, toTrash, lostFolders, targets, byDepth);
  }

  /** Disk to server. */
  private async send(placed: Map<string, Placed>, mine: Set<string>, fresh: Map<string, Fresh>, local: Map<string, Local>, toTrash: Base[], lostFolders: Base[], targets: Map<string, string>, byDepth: (a: Placed, b: Placed) => number): Promise<boolean> {
    const ids = new Map<string, string>();
    for (const id of fresh.keys()) ids.set(id, crypto.randomUUID());
    const idOf = (id: string | null) => (id === null ? null : (ids.get(id) ?? id));
    const edited = (time: number, r: Remote | null) => Math.max(Math.min(time, this.now()), r ? editedAt(r) + 1 : 1);
    let did = false;
    const queue: Op[][] = [];
    this.waiting.clear();

    for (const p of [...mine].map((id) => placed.get(id)!).filter((p) => p.kind === 'folder').sort(byDepth)) {
      const old = this.remotes.get(p.id) ?? null;
      const id = idOf(p.id)!;
      const folder = idOf(p.folder);
      const path = fresh.get(p.id)?.stat.path ?? local.get(p.id)!.at.path;
      const after = () => this.put({ id, kind: 'folder', path, name: p.name, folder, hash: '', content: '', mtime: 0, size: 0 });
      const op = await this.store(id, old, { ...(old?.meta ?? { kind: 'folder' }), name: p.name, folder, edited: edited(this.now(), old) } as Meta, null, '', after);
      if (op) queue.push([op]);
    }

    /* Text and files, one by one, so that a vault of any size fits in memory. */
    let queued = queue.reduce((n, g) => n + g[0]!.op.data.length, 0);
    const release = async (all: boolean) => {
      if (!queue.length || (!all && queue.length < MAX_BATCH_OPS && queued < TARGET_BATCH_CHARS)) return;
      did = true;
      await this.push(queue.splice(0));
      queued = 0;
    };
    const work = [...new Set([...mine, ...[...local].filter(([id, l]) => l.changed && !l.skip && placed.has(id)).map(([id]) => id)])].map((id) => placed.get(id)!);
    for (const kind of ['note', 'file'] as const) {
      for (const p of work) {
        if (p.kind !== kind) continue;
        if (kind === 'file' && did && this.hurry) { await release(true); return true; }
        const isNew = fresh.has(p.id);
        const here = local.get(p.id);
        const stat = fresh.get(p.id)?.stat ?? here!.at;
        const old = isNew ? null : this.remotes.get(p.id)!;
        const changed = isNew || here!.changed;
        const folder = idOf(p.folder);
        const id = idOf(p.id)!;
        if (kind === 'file' && changed) {
          // Another program may still be writing it.
          const quiet = this.now() - stat.mtime;
          const pause = Math.max(quiet >= 0 ? FRESH - quiet : 0, (this.uploaded.get(keyOf(stat.path)) ?? -Infinity) + this.fileInterval - this.now());
          if (pause > 0) { this.later(pause); this.waiting.add(stat.path); if (isNew || !mine.has(p.id)) continue; }
        }
        this.o.onProgress?.(p.name);
        const ok = await this.attempt(stat.path, async () => {
          const now = await this.readLocal(stat.path);
          if (!isNew && now.hash !== here!.hash) throw new ChangedError(stat.path);
          const base = (content: string, own = id): Base => ({ id: own, kind, path: stat.path, name: p.name.normalize('NFC'), folder, hash: now.hash, content, mtime: now.mtime, size: now.size });
          const place = { name: p.name, folder };
          let group: Op[] | null;
          if (kind === 'note') {
            if (!isText(now.data)) throw new DamagedError('It is not plain text, although its name ends in .md.');
            const time = changed ? stat.mtime : this.now();
            const meta: Meta = { created: Math.min(stat.mtime, this.now()), ...old?.meta, kind, ...place, modified: changed ? Math.min(stat.mtime, this.now()) : old!.meta.modified, edited: edited(time, old) };
            const op = await this.store(id, old, meta, now.data, now.hash, () => this.put(base(now.hash)));
            if (!op) throw new DamagedError('This note is too large to sync. Split it into smaller notes.');
            group = [op];
          } else if (!changed || (here && this.pausing(stat))) {
            const op = await this.place(old!, p.name, folder, () => { const b = this.bases.get(id); if (b) this.put({ ...b, path: stat.path, name: p.name.normalize('NFC'), folder }); });
            group = [op];
          } else {
            // A stored file never changes. Its new version is a new item, and the old one goes to Flint's Trash.
            const stored = await upload(this.o.server, now.data);
            const next = isNew ? id : crypto.randomUUID();
            const meta: Meta = { kind, ...place, mime: mimeFor(p.name), created: Math.min(stat.mtime, this.now()), edited: edited(stat.mtime, old), ...stored, hash: now.hash, ...(old ? { replaces: old.id } : {}) };
            const op = await this.store(next, null, meta, null, now.hash, () => { if (old) this.forget(old.id); this.put(base(`blob:${stored.blob ?? next}`, next)); });
            group = [op!, ...(old ? [await this.trash(old)] : [])];
            this.uploaded.set(keyOf(stat.path), this.now());
          }
          queue.push(group);
          queued += group.reduce((n, g) => n + g.op.data.length, 0);
        });
        if (ok) await release(false);
      }
    }
    for (const b of [...toTrash, ...lostFolders.sort((x, y) => depth(targets.get(y.id) ?? y.path) - depth(targets.get(x.id) ?? x.path))]) {
      queue.push([await this.trash(this.remotes.get(b.id)!, () => { this.forget(b.id); this.approved.delete(b.id); })]);
      queued += queue.at(-1)![0]!.op.data.length;
      await release(false);
    }
    await release(true);
    return did;
  }

  private pausing(stat: Stat): boolean {
    return this.now() - stat.mtime < FRESH || this.now() - (this.uploaded.get(keyOf(stat.path)) ?? -Infinity) < this.fileInterval;
  }

  /** Runs one step. A problem with one file must not stop the others. */
  private async attempt(path: string, work: () => Promise<void>): Promise<boolean> {
    try {
      await work();
      return true;
    } catch (err) {
      if (err instanceof ChangedError || err instanceof SignedOutError || err instanceof ServerWentBackError || (err instanceof ServerError && err.status !== 413 && err.status !== 507)) throw err;
      const why = err instanceof Error ? err.message : String(err);
      this.problem(path, err instanceof DamagedError && /arrived|server|checksum/.test(why) && await this.o.disk.stat(path) ? `${why} The copy on this device was left as it is.` : why);
      return false;
    }
  }

  /** True for a while after something odd was first seen. */
  private unsettled(what: string, wait = this.settle): boolean {
    const now = this.now();
    if (!this.firstSeen.has(what)) this.firstSeen.set(what, now);
    const left = this.firstSeen.get(what)! + wait - now;
    if (left > 0) this.later(left);
    return left > 0;
  }

  private tooMany(side: Question['side'], bases: Base[]): boolean {
    const open = bases.filter((b) => !this.approved.has(b.id));
    const all = this.count;
    if (open.length < MANY && (open.length < SOME || open.length < all * SHARE)) return false;
    this.asked = open.map((b) => b.id);
    this.question = { side, count: open.length, examples: open.slice(0, 5).map((b) => b.path || b.name) };
    return true;
  }

  /** Files that were moved without us being told, recognized by their content, and then the folders around them. */
  private async recognize(missing: Base[], free: Map<string, Stat>, at: Map<string, Stat>): Promise<void> {
    if (!missing.length || !free.size) return;
    const sizes = new Set(missing.filter((b) => b.kind !== 'folder' && b.size > 0).map((b) => b.size));
    const found = new Map<string, Stat[]>();
    for (const s of free.values()) {
      if (s.folder || !sizes.has(s.size)) continue;
      let hash: string;
      try { ({ hash } = await this.readLocal(s.path)); } catch { continue; }
      found.set(hash, [...(found.get(hash) ?? []), s]);
    }
    const bind = (b: Base, s: Stat) => { at.set(b.id, s); free.delete(keyOf(s.path)); this.put({ ...b, path: s.path }); };
    const lost = missing.filter((b) => {
      const same = b.kind === 'folder' ? undefined : found.get(b.hash)?.filter((s) => free.has(keyOf(s.path)) && kindOf(s.path, false) === b.kind);
      const s = same?.find((c) => baseOf(c.path) === baseOf(b.path)) ?? same?.[0];
      if (s) bind(b, s);
      return !s;
    });
    const folders = lost.filter((b) => b.kind === 'folder');
    for (let more = true; more;) {
      more = false;
      for (const b of folders) {
        if (at.has(b.id)) continue;
        for (const [id, s] of at) {
          const child = this.bases.get(id)!;
          const dir = child.folder === b.id ? free.get(keyOf(dirOf(s.path))) : undefined;
          if (dir?.folder) { bind(b, dir); more = true; break; }
        }
      }
    }
  }

  /** Changed on both sides: the newer one wins, and the other one goes to the recovery folder. */
  private async decide(b: Base, here: Local, r: Remote): Promise<void> {
    const now = await this.readLocal(here.at.path);
    if (now.hash !== here.hash) throw new ChangedError(here.at.path);
    const same = r.hash === now.hash;
    if (!same && here.at.mtime > editedAt(r)) {
      // Theirs is replaced. A file needs no copy: its old version stays in Flint's Trash.
      if (b.kind === 'note') { try { await this.keep(here.at.path, await this.noteOf(r)); } catch (err) { if (!(err instanceof DamagedError)) throw err; } }
      this.put({ ...b, path: here.at.path, hash: r.hash ?? OLDER, content: contentOf(r), mtime: -1 });
      return;
    }
    if (!same) await this.keep(here.at.path, now.data);
    this.put({ ...b, path: here.at.path, hash: now.hash, content: same ? contentOf(r) : OLDER, mtime: now.mtime, size: now.size });
  }

  /** The same place is taken on both sides, but they never met before. False if it has to wait. */
  private async join(r: Remote, s: Stat, folder: string | null): Promise<boolean> {
    const base: Base = { id: r.id, kind: r.meta.kind, path: s.path, name: nameOf(s.path, r.meta.kind), folder, hash: '', content: contentOf(r), mtime: -1, size: 0 };
    // Capitals may differ. The server's name is the one to go by.
    if (base.name !== r.meta.name.normalize('NFC')) base.name = OLDER + base.name;
    if (r.meta.kind === 'folder') { this.put(base); return true; }
    if (s.size > MAX_FILE_BYTES) { this.problem(s.path, 'It is larger than 100 MB.'); return false; }
    return this.attempt(s.path, async () => {
      const now = await this.readLocal(s.path);
      if (r.meta.kind === 'note' && !isText(now.data)) throw new DamagedError('It is not plain text, although its name ends in .md.');
      if (r.hash === null && r.meta.size === now.size) {
        try { r = { ...r, hash: (await this.fileOf(r)).hash }; } catch (err) { if (err instanceof BrokenError) this.harmed(r, s.path, s); throw err; }
      }
      await this.decide({ ...base, hash: now.hash, size: now.size }, { at: s, hash: now.hash, changed: true, skip: false }, r);
    });
  }

  /** Two items on the server with the same place, which happens when two devices make them at the same moment. */
  private async untangle(live: Map<string, Placed>, parents: Map<string, string | null>, held: Set<string>): Promise<boolean> {
    const paths = pathsOf(live, parents);
    const places = new Map<string, Placed[]>();
    for (const p of live.values()) {
      if (held.has(p.id)) continue;
      const key = keyOf(paths.get(p.id)!);
      const same = places.get(key);
      if (same) same.push(p); else places.set(key, [p]);
    }
    const groups: Op[][] = [];
    const tangled = [...places].filter(([, same]) => same.length > 1).sort(([a], [b]) => depth(a) - depth(b));
    for (const [, same] of tangled) {
      // Every device must choose alike, so only what all of them know may count.
      same.sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || (a.id < b.id ? -1 : 1));
      const [first, second] = same.map((p) => this.remotes.get(p.id)!) as [Remote, Remote];
      if (this.unsettled(`same:${first.id}:${second.id}:${first.rev}:${second.rev}`)) { for (const p of same.slice(1)) this.hold(p.id, live, parents, held); continue; }
      if (first.meta.kind === 'folder' && second.meta.kind === 'folder') {
        for (const p of live.values()) if (p.folder === second.id && !held.has(p.id)) groups.push([await this.place(this.remotes.get(p.id)!, p.name, first.id)]);
        groups.push([await this.trash(second)]);
        break; // Everything below has moved, so look again.
      }
      const versions = first.meta.kind === 'file' && second.meta.kind === 'file'
        && (first.meta.replaces === second.id || second.meta.replaces === first.id || (first.meta.replaces !== undefined && first.meta.replaces === second.meta.replaces));
      if (first.meta.kind === second.meta.kind && ((first.hash !== null && first.hash === second.hash) || versions)) {
        const loser = versions && editedAt(second) > editedAt(first) ? first : second;
        groups.push([await this.trash(loser)]);
        continue;
      }
      const kind = second.meta.kind;
      const folder = parents.get(second.id)!;
      const dir = dirOf(paths.get(second.id)!);
      for (let n = 1; ; n++) {
        const name = numbered(second.meta.name, kind, n);
        const wanted = keyOf(join(dir, fileName({ kind, name })));
        if (places.has(wanted)) continue;
        places.set(wanted, []);
        try { groups.push([await this.place(second, name, folder)]); } catch (err) {
          if (!(err instanceof DamagedError)) throw err;
          this.hold(second.id, live, parents, held);
          this.problem(second.meta.name, 'Another file has the same name.');
        }
        break;
      }
    }
    if (!groups.length) return false;
    await this.push(groups);
    return true;
  }

  private hold(id: string, live: Map<string, Placed>, parents: Map<string, string | null>, held: Set<string>): void {
    held.add(id);
    for (const p of live.values()) for (let f = parents.get(p.id); f; f = parents.get(f)) if (f === id) held.add(p.id);
  }
}

/** The disk disagrees with the list of files. Nothing is decided until they agree. */
class Waiting extends ChangedError {}

function isText(data: Bytes): boolean {
  try { return sameBytes(utf8(strict.decode(data)), data); } catch { return false; }
}
/** Keeps an invisible mark at the start of a file, which the usual decoder drops. */
function fromExact(data: Bytes): string { return strict.decode(data); }
