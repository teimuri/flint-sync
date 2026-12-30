/** The open Obsidian vault, for the sync engine. Goes through Obsidian wherever it can, so open notes and the file list follow at once. */
import { type App, TFile, TFolder, TextFileView } from 'obsidian';
import { fromUtf8 } from '../../src/lib/bytes';
import { baseOf, dirOf, join } from './engine/paths';
import { ChangedError, type Disk, type Stat } from './engine/types';

type Bytes = Uint8Array<ArrayBuffer>;
/** Hidden, so Obsidian does not search or link it and nothing in it is synced. */
export const RECOVERY = '.flint-recovery';
const KEEP_DAYS = 30;
/** Files that systems leave everywhere. A folder with only these is empty. */
const LITTER = /^(\.DS_Store|Thumbs\.db|desktop\.ini|\._.*)$/i;

const same = (a: Bytes, b: Bytes) => a.length === b.length && a.every((v, i) => v === b[i]);
const bufferOf = (data: Bytes): ArrayBuffer => data.slice().buffer;
const exact = new TextDecoder('utf-8', { ignoreBOM: true });

export class VaultDisk implements Disk {
  /** Renames made by this plugin, so that they are not taken for the user's. */
  private readonly own = new Set<string>();

  constructor(private readonly app: App) {}

  /** True for a rename that came from here, and for everything inside a folder renamed from here. */
  wasOwn(from: string, to: string): boolean {
    return [...this.own].some((mark) => {
      const [a, b] = mark.split('\n') as [string, string];
      return (from === a && to === b) || (from.startsWith(`${a}/`) && to.startsWith(`${b}/`));
    });
  }

  async list(): Promise<Stat[]> {
    const out: Stat[] = [];
    for (const f of this.app.vault.getAllLoadedFiles()) {
      if (f instanceof TFile) out.push({ path: f.path, folder: false, mtime: f.stat.mtime, size: f.stat.size });
      else if (f instanceof TFolder && !f.isRoot()) out.push({ path: f.path, folder: true, mtime: 0, size: 0 });
    }
    return out;
  }

  async stat(path: string): Promise<Stat | null> {
    const { adapter } = this.app.vault;
    const s = await adapter.stat(path);
    if (s) return { path, folder: s.type === 'folder', mtime: s.mtime, size: s.size };
    // iCloud replaces a file it has moved off the device with a hidden stand-in. It is still there, just not here.
    if (await adapter.exists(join(dirOf(path), `.${baseOf(path)}.icloud`))) return { path, folder: false, mtime: 0, size: 0 };
    return null;
  }

  async read(path: string): Promise<Bytes> { return new Uint8Array(await this.app.vault.adapter.readBinary(path)); }

  private file(path: string): TFile {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) throw new ChangedError(path);
    return f;
  }

  /** What was typed in the last two seconds is only in the editor. Writes it down, so that it counts. */
  private async saveOpen(path: string): Promise<void> {
    const views: TextFileView[] = [];
    this.app.workspace.iterateAllLeaves(({ view }) => { if (view instanceof TextFileView && view.file?.path === path) views.push(view); });
    for (const view of views) await view.save();
  }

  async write(path: string, data: Bytes, expected: Bytes | null, times: { mtime: number; ctime: number }): Promise<void> {
    const { vault } = this.app;
    if (!expected) {
      if (await vault.adapter.exists(path)) throw new ChangedError(path);
      await vault.createBinary(path, bufferOf(data), times);
      return;
    }
    await this.saveOpen(path);
    const file = this.file(path);
    if (path.endsWith('.md')) {
      const [before, after] = [exact.decode(expected), exact.decode(data)];
      let hit = false;
      // Reads and writes in one step, so nothing typed in between can be lost. Obsidian drops the invisible mark that some files start with.
      await vault.process(file, (now) => { hit = now === before || now === fromUtf8(expected); return hit ? after : now; }, { mtime: times.mtime });
      if (!hit) throw new ChangedError(path);
      return;
    }
    if (!same(await this.read(path), expected)) throw new ChangedError(path);
    await vault.modifyBinary(file, bufferOf(data), { mtime: times.mtime });
  }

  async mkdir(path: string): Promise<void> { await this.app.vault.createFolder(path); }

  async rename(from: string, to: string): Promise<void> {
    const { vault } = this.app;
    const f = vault.getAbstractFileByPath(from);
    if (!f) throw new ChangedError(from);
    if (from.toLowerCase() !== to.toLowerCase() && await vault.adapter.exists(to)) throw new ChangedError(to);
    const mark = `${from}\n${to}`;
    this.own.add(mark);
    // Not through the file manager: links were already changed on the device where it was renamed.
    try { await vault.rename(f, to); } finally { setTimeout(() => this.own.delete(mark), 2000); }
  }

  async remove(path: string, expected: Bytes): Promise<void> {
    await this.saveOpen(path);
    const file = this.file(path);
    if (!same(await this.read(path), expected)) throw new ChangedError(path);
    await this.app.vault.delete(file);
  }

  async rmdir(path: string): Promise<void> {
    const { adapter } = this.app.vault;
    const inside = await adapter.list(path);
    if (inside.folders.length || inside.files.some((f) => !LITTER.test(baseOf(f)))) throw new Error('The folder is not empty');
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFolder) await this.app.vault.delete(f, true);
    else await adapter.rmdir(path, true);
  }

  /* ---- Recovery folder: .flint-recovery/2026-12-28/14.03.59 Notes/Plan.md ---- */

  async keep(path: string, data: Bytes): Promise<void> {
    const { adapter } = this.app.vault;
    const at = new Date();
    const two = (n: number) => String(n).padStart(2, '0');
    const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
    const time = `${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}`;
    let dir = `${RECOVERY}/${day}/${time}`;
    for (let n = 1; await adapter.exists(`${dir}/${path}`); n++) dir = `${RECOVERY}/${day}/${time} ${n}`;
    await this.folders(dirOf(`${dir}/${path}`));
    await adapter.writeBinary(`${dir}/${path}`, bufferOf(data));
    if (!same(await this.read(`${dir}/${path}`), data)) throw new Error('A copy for the recovery folder could not be written.');
  }

  private async folders(path: string): Promise<void> {
    const { adapter } = this.app.vault;
    let at = '';
    for (const part of path.split('/')) { at = join(at, part); if (!await adapter.exists(at)) await adapter.mkdir(at); }
  }

  /** The newest copies first. */
  async kept(limit: number): Promise<{ file: string; path: string; when: string }[]> {
    const { adapter } = this.app.vault;
    const out: { file: string; path: string; when: string }[] = [];
    if (!await adapter.exists(RECOVERY)) return out;
    const down = async (dir: string, root: string, when: string): Promise<void> => {
      const { files, folders } = await adapter.list(dir);
      for (const f of files) if (!LITTER.test(baseOf(f))) out.push({ file: f, path: f.slice(root.length + 1), when });
      for (const f of folders) await down(f, root, when);
    };
    for (const day of (await adapter.list(RECOVERY)).folders.sort().reverse()) {
      for (const time of (await adapter.list(day)).folders.sort().reverse()) {
        await down(time, time, `${baseOf(day)} ${baseOf(time).slice(0, 8).replace(/\./g, ':')}`);
        if (out.length >= limit) return out.slice(0, limit);
      }
    }
    return out;
  }

  /** Puts a copy back next to the current file. Never replaces anything. */
  async bringBack(file: string, path: string): Promise<string> {
    const { vault } = this.app;
    const dot = baseOf(path).lastIndexOf('.');
    const [stem, ending] = dot > 0 ? [path.slice(0, path.length - baseOf(path).length + dot), baseOf(path).slice(dot)] : [path, ''];
    let to = path;
    for (let n = 1; await vault.adapter.exists(to); n++) to = `${stem} (recovered${n > 1 ? ` ${n}` : ''})${ending}`;
    if (dirOf(to)) await this.folders(dirOf(to));
    await vault.createBinary(to, bufferOf(await this.read(file)));
    return to;
  }

  async recoverySize(): Promise<{ count: number; size: number }> {
    const { adapter } = this.app.vault;
    const all = { count: 0, size: 0 };
    for (const k of await this.kept(Infinity)) { all.count++; all.size += (await adapter.stat(k.file))?.size ?? 0; }
    return all;
  }
  async emptyRecovery(): Promise<void> { await this.tidy(Infinity); }

  /** Deletes a file the way the person chose in Obsidian's settings. */
  async discard(file: TFile): Promise<void> {
    const { fileManager, vault } = this.app;
    if (fileManager.trashFile) await fileManager.trashFile(file); else await vault.trash(file, true);
  }

  /** Removes copies older than a month. Only touches folders that are named like the ones above. */
  async tidy(oldest = Date.now() - KEEP_DAYS * 86_400_000): Promise<void> {
    const { adapter } = this.app.vault;
    if (!await adapter.exists(RECOVERY)) return;
    for (const day of (await adapter.list(RECOVERY)).folders) {
      if (/^\d{4}-\d\d-\d\d$/.test(baseOf(day)) && Date.parse(`${baseOf(day)}T23:59:59`) < oldest) await adapter.rmdir(day, true);
    }
  }
}
