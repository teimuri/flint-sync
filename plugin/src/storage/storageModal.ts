/** Shows what takes up space on the server and in the vault, and helps to clear it. Nothing is ever cleared by itself. */
import { type App, Modal, Notice, Setting, TFile } from 'obsidian';
import type { StorageResponse } from '../../../shared/api';
import { D1_DB_LIMIT_BYTES, R2_CAP_BYTES, SHARD_SOFT_CAP_BYTES, STORAGE_DB_COUNT, TRASH_DAYS } from '../../../shared/limits';
import { formatBytes } from '../../../src/lib/dates';
import { line } from '../dialogs';
import { hashOf } from '../engine/engine';
import { FlintServer } from '../engine/server';
import type { Trashed } from '../engine/types';
import type FlintSyncPlugin from '../main';
import { message } from '../setup/parts';
import { type Item, MENTIONS, type Share, Unused, byKind, duplicates, endingOf, inFolder, largest, sum } from './analyze';

const files = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'file' : 'files'}`;
const SHOWN = 100;

/** Asks before something is cleared. Closing the window means no. */
class ConfirmModal extends Modal {
  private yes = false;
  constructor(app: App, private readonly o: { title: string; text: string[]; button: string }, private readonly done: (yes: boolean) => void) { super(app); }
  override onOpen(): void {
    this.titleEl.textContent = this.o.title;
    for (const t of this.o.text) line(this.contentEl, t);
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText('Cancel').onClick(() => this.close()))
      .addButton((b) => b.setButtonText(this.o.button).setWarning().onClick(() => { this.yes = true; this.close(); }));
  }
  override onClose(): void { this.contentEl.replaceChildren(); this.done(this.yes); }
}

/** One line with a name, a size and a bar. The numbers are always written out, so the bar only helps the eye. */
function bar(parent: HTMLElement, o: { name: string; detail: string; share: number; full?: boolean; open?: () => void }): void {
  const doc = parent.ownerDocument;
  const row = doc.createElement(o.open ? 'button' : 'div');
  row.className = 'flint-bar';
  row.style.cssText = 'display:block;box-sizing:border-box;width:100%;height:auto;margin:0 0 10px;padding:4px 0;text-align:left;background:none;border:0;box-shadow:none;color:inherit;font:inherit;white-space:normal';
  if (o.open) { row.style.cursor = 'pointer'; row.addEventListener('click', o.open); }
  const words = doc.createElement('div');
  words.style.cssText = 'display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 12px;margin-bottom:4px';
  const [name, detail] = [doc.createElement('span'), doc.createElement('span')];
  name.textContent = o.open ? `${o.name} ›` : o.name;
  name.style.cssText = 'overflow-wrap:anywhere;min-width:0';
  detail.textContent = o.detail;
  detail.style.cssText = 'color:var(--text-muted);font-variant-numeric:tabular-nums';
  words.append(name, detail);
  const track = doc.createElement('div');
  track.style.cssText = 'height:6px;border-radius:3px;background:var(--background-modifier-border);overflow:hidden';
  const fill = doc.createElement('div');
  fill.style.cssText = `height:100%;border-radius:0 3px 3px 0;width:${o.share > 0 ? Math.max(0.6, Math.min(100, o.share * 100)) : 0}%;background:${o.full ? 'var(--text-error)' : 'var(--text-muted)'}`;
  track.append(fill);
  row.append(words, track);
  parent.append(row);
}

export class StorageModal extends Modal {
  private closed = false;
  private readonly purged = new Set<string>();
  constructor(private readonly plugin: FlintSyncPlugin) { super(plugin.app); }
  override onClose(): void { this.closed = true; this.contentEl.replaceChildren(); }
  override onOpen(): void {
    this.titleEl.textContent = 'Storage';
    this.draw();
  }

  private draw(): void {
    this.contentEl.replaceChildren();
    const part = (title: string): HTMLElement => {
      const heading = this.contentEl.ownerDocument.createElement('h4');
      heading.textContent = title;
      heading.style.cssText = 'margin:24px 0 12px';
      this.contentEl.append(heading);
      const el = this.contentEl.ownerDocument.createElement('div');
      this.contentEl.append(el);
      return el;
    };
    if (this.plugin.account) { void this.server(part('On your server')); this.trash(part("Flint's Trash")); }
    this.vault(part('In this vault'));
    void this.recovery(part('Recovery folder on this device'));
  }

  private ask(o: { title: string; text: string[]; button: string }): Promise<boolean> {
    return new Promise((done) => { new ConfirmModal(this.app, o, done).open(); });
  }

  /* ---- The server ---- */

  private async server(el: HTMLElement): Promise<void> {
    const wait = line(el, 'Measuring…');
    let r: StorageResponse;
    try { r = await new FlintServer(this.plugin.http, { ...this.plugin.account! }).storage(); } catch (err) { wait.textContent = message(err); return; }
    if (this.closed) return;
    wait.remove();
    const meter = (name: string, used: number, room: number, more = '') => bar(el, { name: used / room >= 0.9 ? `${name} (almost full)` : name, detail: `${formatBytes(used)} of ${formatBytes(room)}${more}`, share: used / room, full: used / room >= 0.9 });
    meter('Notes', r.main.bytes, D1_DB_LIMIT_BYTES);
    const { bucket } = r;
    if (bucket?.enabled || bucket?.files) meter(bucket.enabled ? 'Files, in R2' : 'Files, in R2 (off for new files)', bucket.bytes, R2_CAP_BYTES, `, ${files(bucket.files)}`);
    const count = r.shards.reduce((n, s) => n + s.files, 0);
    if (!bucket?.enabled || count) meter(bucket?.enabled ? 'Files from before R2, in the databases' : 'Files, in the databases', r.shards.reduce((n, s) => n + s.reserved, 0), STORAGE_DB_COUNT * SHARD_SOFT_CAP_BYTES, `, ${files(count)}`);
    line(el, `${bucket?.enabled ? 'Notes have a free database of 500 MB, and files go to R2.' : 'Cloudflare gives you 5 GB in ten free databases of 500 MB. One holds your notes, the other nine hold files. Flint leaves a little room in each.'} Everything is encrypted there. What is in the Trash counts, too.`);
  }

  private trash(el: HTMLElement): void {
    const { runner } = this.plugin;
    if (!runner) { line(el, 'Continue syncing to see what is in it.'); return; }
    const list = runner.engine.trashed().filter((t) => !this.purged.has(t.id));
    const others = list.filter((t) => t.kind === 'file');
    const notes = list.filter((t) => t.kind === 'note').length;
    if (!list.length) { line(el, 'It is empty.'); return; }
    const row = new Setting(el).setName([notes && `${notes} ${notes === 1 ? 'note' : 'notes'}`, others.length && `${files(others.length)} (${formatBytes(sum(others))})`].filter(Boolean).join(' and ') || 'Only folders')
      .setDesc(`Deleted files and older versions of files. Each one is removed by itself after ${TRASH_DAYS} days. To get something back, use the Trash on your website.`);
    row.addButton((b) => b.setButtonText('Empty the Trash').setWarning().onClick(() => {
      b.setDisabled(true);
      void this.empty(list, notes + others.length, (t) => row.setDesc(t)).finally(() => { b.setDisabled(false); });
    }));
  }
  private async empty(list: Trashed[], count: number, say: (text: string) => void): Promise<void> {
    const { runner } = this.plugin;
    if (!runner || !await this.ask({ title: 'Empty the Trash?', text: [`${files(count)} will be deleted from your server for good. This cannot be undone.`, 'Your vault stays as it is.'], button: 'Delete for good' })) return;
    try {
      say('Deleting…');
      await runner.purge(list.map((t) => t.id), (ids, done) => { for (const id of ids) this.purged.add(id); say(`Deleting, ${done} of ${list.length}…`); });
    } catch (err) { say(`Not everything was deleted. ${message(err)} Try again.`); return; }
    new Notice('Flint Sync: the Trash is empty.');
    if (!this.closed) this.draw();
  }

  /* ---- The vault ---- */

  private vault(el: HTMLElement): void {
    const items: Item[] = this.app.vault.getAllLoadedFiles().flatMap((f) => (f instanceof TFile ? [{ path: f.path, size: f.stat.size, mtime: f.stat.mtime }] : []));
    const all = sum(items);
    line(el, `${files(items.length)}, ${formatBytes(all)}`);
    if (!items.length) return;
    const box = (title: string): HTMLElement => {
      const d = el.ownerDocument.createElement('details');
      const s = el.ownerDocument.createElement('summary');
      s.textContent = title;
      s.style.cssText = 'cursor:pointer;margin:12px 0 8px;font-weight:600';
      const inside = el.ownerDocument.createElement('div');
      d.append(s, inside);
      el.append(d);
      return inside;
    };
    const line_ = (parent: HTMLElement, s: Share, name: string, of: number, open?: () => void) => bar(parent, { name, detail: `${formatBytes(s.size)}, ${files(s.count)}`, share: of ? s.size / of : 0, open });
    for (const s of byKind(items)) line_(el, s, s.name, all);

    const folders = box('By folder');
    const show = (folder: string) => {
      folders.replaceChildren();
      if (folder) new Setting(folders).setName(folder).addButton((b) => b.setButtonText('Back').onClick(() => show(folder.slice(0, Math.max(0, folder.lastIndexOf('/'))))));
      const list = inFolder(items, folder);
      const total = sum(list);
      for (const s of list.slice(0, SHOWN)) {
        const inside = s.name.slice(0, -1);
        line_(folders, s, s.name ? inside : 'Files directly here', total, s.name ? () => show(folder ? `${folder}/${inside}` : inside) : undefined);
      }
      if (list.length > SHOWN) line(folders, `And ${list.length - SHOWN} smaller ones.`);
    };
    show('');

    const links = this.links();
    this.choose(box('Largest files'), largest(items, 30), links, false);
    const same = box('Same file more than once');
    const compare = () => {
      if (!(same.parentElement as HTMLDetailsElement).open) return;
      same.parentElement!.removeEventListener('toggle', compare);
      const say = line(same, 'Comparing…');
      this.same(same, items).then(() => say.remove(), (err: unknown) => { say.textContent = message(err); });
    };
    same.parentElement!.addEventListener('toggle', compare);
    const unused = box('Files that no note uses');
    new Setting(unused).setName('Look for them').setDesc('Goes through all notes on this device and finds images, PDFs and other files that none of them mentions.')
      .addButton((b) => b.setButtonText('Search').onClick(() => {
        b.setDisabled(true);
        const say = line(unused, 'Searching…');
        this.findUnused(items, links, (t) => { say.textContent = t; }).then((found) => {
          if (this.closed) return;
          unused.replaceChildren();
          line(unused, found.length ? `${files(found.length)}, ${formatBytes(sum(found))}. Look through them first: you may want to keep a file although no note uses it, and some plugins use files without naming them.` : 'Every file is used.');
          if (found.length) this.choose(unused, found, links, true);
        }, (err: unknown) => { say.textContent = message(err); b.setDisabled(false); });
      }));
  }

  /** How many notes link to each file, as far as Obsidian knows. */
  private links(): Map<string, number> {
    const out = new Map<string, number>();
    for (const targets of Object.values(this.app.metadataCache.resolvedLinks)) for (const path of Object.keys(targets)) out.set(path, (out.get(path) ?? 0) + 1);
    return out;
  }

  private async findUnused(items: Item[], links: Map<string, number>, say: (text: string) => void): Promise<Item[]> {
    const search = new Unused(items, (p) => links.has(p));
    const texts = items.filter((i) => MENTIONS.test(endingOf(i.path)));
    for (const [n, t] of texts.entries()) {
      if (this.closed) return [];
      const f = this.app.vault.getAbstractFileByPath(t.path);
      // One that cannot be read may mention anything, so nothing is guessed then.
      if (f instanceof TFile) search.read(await this.app.vault.cachedRead(f));
      if (n % 50 === 49) { say(`Searching, ${n + 1} of ${texts.length} notes…`); await new Promise((r) => setTimeout(r)); }
    }
    return search.list;
  }

  /** Only files of the same size can be equal. Those are read, unless syncing knows their checksum already. */
  private async same(el: HTMLElement, items: Item[]): Promise<void> {
    const known = this.plugin.runner?.engine.fingerprints();
    const sizes = new Map<number, number>();
    const files_ = items.filter((i) => !MENTIONS.test(endingOf(i.path)));
    for (const i of files_) sizes.set(i.size, (sizes.get(i.size) ?? 0) + 1);
    const all: (Item & { hash: string | null })[] = [];
    for (const i of files_) {
      if (!i.size || sizes.get(i.size)! < 2) continue;
      if (this.closed) return;
      const k = known?.get(i.path);
      const hash = k && k.size === i.size && k.mtime === i.mtime ? k.hash : await this.plugin.disk.read(i.path).then(hashOf, () => null);
      all.push({ ...i, hash });
    }
    const groups = duplicates(all);
    if (!groups.length) { line(el, 'There are none.'); return; }
    line(el, `${formatBytes(groups.reduce((n, g) => n + g.wasted, 0))} could be saved. Only you can decide which one to keep: notes that link to the others need their links changed.`);
    for (const g of groups.slice(0, SHOWN)) {
      const row = new Setting(el).setName(`${g.paths.length} times ${formatBytes(g.size)}`).setDesc(g.paths.join('\n'));
      row.descEl.style.whiteSpace = 'pre-line';
      row.descEl.style.overflowWrap = 'anywhere';
    }
    if (groups.length > SHOWN) line(el, `And ${groups.length - SHOWN} more.`);
  }

  /** A list to tick files in, and a button that moves them to the trash. */
  private choose(el: HTMLElement, list: Item[], links: Map<string, number>, all: boolean): void {
    const chosen = new Set<Item>();
    const shown = list.slice(0, SHOWN);
    const redraw: ((on: boolean) => void)[] = [];
    let remove!: (text: string, off: boolean) => void;
    const count = () => remove(chosen.size ? `Move ${files(chosen.size)} to the trash (${formatBytes(sum([...chosen]))})` : 'Move to the trash', !chosen.size);
    const top = new Setting(el);
    if (all) top.addButton((b) => b.setButtonText('Choose all').onClick(() => { const on = chosen.size < shown.length; for (const i of shown) if (on) chosen.add(i); else chosen.delete(i); for (const f of redraw) f(on); count(); }));
    top.addButton((b) => {
      remove = (text, off) => { b.setButtonText(text); b.setDisabled(off); };
      b.setWarning().onClick(() => { b.setDisabled(true); void this.discard([...chosen], links).then((done) => { if (!done) count(); }); });
    });
    count();
    for (const i of shown) {
      const n = links.get(i.path);
      const row = new Setting(el).setName(i.path).setDesc(`${formatBytes(i.size)}${n ? `, used in ${n} ${n === 1 ? 'note' : 'notes'}` : ''}`)
        .addButton((b) => b.setButtonText('Open').onClick(() => { this.close(); void this.app.workspace.openLinkText(i.path, '', true); }))
        .addToggle((t) => { redraw.push((on) => { t.setValue(on); }); t.setValue(false).onChange((on) => { if (on) chosen.add(i); else chosen.delete(i); count(); }); });
      row.settingEl.style.overflowWrap = 'anywhere';
    }
    if (list.length > shown.length) line(el, `And ${list.length - shown.length} smaller ones, which appear after these.`);
  }

  private async discard(chosen: Item[], links: Map<string, number>): Promise<boolean> {
    const used = chosen.filter((i) => links.has(i.path)).length;
    if (!await this.ask({
      title: `Move ${files(chosen.length)} to the trash?`,
      text: [
        ...(used ? [`${used === 1 ? 'One of them is' : `${used} of them are`} used in your notes and will be missing there.`] : []),
        this.plugin.account ? `They disappear from all your devices. Flint's Trash keeps them for ${TRASH_DAYS} days, so space on the server is only free after that, or when you empty it.` : 'They go where Obsidian puts deleted files.',
      ],
      button: 'Move to the trash',
    })) return false;
    const engine = this.plugin.runner?.engine;
    let failed = 0;
    let changed = 0;
    for (const i of chosen) {
      const f = this.app.vault.getAbstractFileByPath(i.path);
      // Not the file that was looked at any more.
      if (!(f instanceof TFile) || f.stat.size !== i.size || f.stat.mtime !== i.mtime) { changed++; continue; }
      // The person has just said yes, so syncing need not ask again.
      engine?.expect(i.path, true);
      try { await this.plugin.disk.discard(f); } catch { failed++; engine?.expect(i.path, false); }
    }
    const gone = chosen.length - failed - changed;
    new Notice(`Flint Sync: ${files(gone)} moved to the trash.${changed ? ` ${files(changed)} changed meanwhile and stayed.` : ''}${failed ? ` ${files(failed)} could not be moved.` : ''}`, 10_000);
    if (!this.closed) this.draw();
    return true;
  }

  /* ---- The recovery folder ---- */

  private async recovery(el: HTMLElement): Promise<void> {
    const { disk } = this.plugin;
    const size = await disk.recoverySize();
    if (this.closed) return;
    if (!size.count) { line(el, 'It is empty.'); return; }
    const row = new Setting(el).setName(`${files(size.count)}, ${formatBytes(size.size)}`).setDesc('Older versions that syncing replaced or deleted. They are only on this device and are removed after 30 days.');
    row.addButton((b) => b.setButtonText('Empty it').setWarning().onClick(() => {
      b.setDisabled(true);
      void (async () => {
        if (!await this.ask({ title: 'Empty the recovery folder?', text: [`${files(size.count)} will be deleted from this device for good. This cannot be undone.`, 'Your notes and files themselves stay as they are.'], button: 'Delete for good' })) return;
        await disk.emptyRecovery();
        if (!this.closed) this.draw();
      })().catch((err: unknown) => { row.setDesc(message(err)); }).finally(() => { b.setDisabled(false); });
    }));
  }
}
