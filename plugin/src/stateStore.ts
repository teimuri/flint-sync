/** What this device knows about the last sync. Kept outside the vault, so copying or syncing the vault folder can never carry it to another device. */
import type { Base, Remote, Sealed, StateChange, Store } from './engine/types';

const STORES = ['remotes', 'bases', 'sealed', 'kv'];

export class StateStore implements Store {
  private opening: Promise<IDBDatabase> | null = null;
  constructor(private readonly name: string) {}

  private open(): Promise<IDBDatabase> {
    this.opening ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(this.name, 1);
      req.onupgradeneeded = () => { for (const s of STORES) req.result.createObjectStore(s, s === 'kv' ? undefined : { keyPath: 'id' }); };
      req.onsuccess = () => { req.result.onclose = () => { this.opening = null; }; resolve(req.result); };
      req.onerror = () => { this.opening = null; reject(req.error ?? new Error('Local storage failed')); };
    });
    return this.opening;
  }

  private async run<T>(mode: IDBTransactionMode, work: (tx: IDBTransaction) => () => T): Promise<T> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORES, mode);
      const result = work(tx);
      tx.oncomplete = () => resolve(result());
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Local storage failed'));
    });
  }

  load(): Promise<{ cursor: number; remotes: Remote[]; bases: Base[] }> {
    return this.run('readonly', (tx) => {
      const [cursor, remotes, bases] = [tx.objectStore('kv').get('cursor'), tx.objectStore('remotes').getAll(), tx.objectStore('bases').getAll()];
      return () => ({ cursor: (cursor.result as number | undefined) ?? 0, remotes: remotes.result as Remote[], bases: bases.result as Base[] });
    });
  }

  commit(c: StateChange): Promise<void> {
    return this.run('readwrite', (tx) => {
      const [remotes, bases, sealed] = [tx.objectStore('remotes'), tx.objectStore('bases'), tx.objectStore('sealed')];
      for (const r of c.remotes ?? []) remotes.put(r);
      for (const id of c.goneRemotes ?? []) { remotes.delete(id); sealed.delete(id); }
      for (const b of c.bases ?? []) bases.put(b);
      for (const id of c.goneBases ?? []) bases.delete(id);
      for (const s of c.sealed ?? []) sealed.put(s);
      if (c.cursor !== undefined) tx.objectStore('kv').put(c.cursor, 'cursor');
      return () => undefined;
    });
  }

  sealed(id: string): Promise<Sealed | undefined> {
    return this.run('readonly', (tx) => { const req = tx.objectStore('sealed').get(id); return () => req.result as Sealed | undefined; });
  }

  clear(): Promise<void> {
    return this.run('readwrite', (tx) => { for (const s of STORES) tx.objectStore(s).clear(); return () => undefined; });
  }
  async close(): Promise<void> { const opening = this.opening; this.opening = null; (await opening?.catch(() => null))?.close(); }
}
