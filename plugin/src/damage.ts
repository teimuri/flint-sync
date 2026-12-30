/** Files that got damaged on the server and that no device could repair by itself: what happened, and the person's choice. */
import { type App, Modal, Notice, Setting } from 'obsidian';
import { line } from './dialogs';
import type { Runner } from './engine/runner';
import type { Damage } from './engine/types';

type How = 'mine' | 'remove';
const WHAT = { note: 'note', file: 'file', folder: 'folder' };

const nameOf = (d: Damage): string => (d.unknown ? 'Something without a readable name' : d.path);
function words(d: Damage): string {
  if (d.mine === null) return `This device has no copy of this ${d.unknown ? 'item' : WHAT[d.kind]}. Removing it takes the damaged version off the server.`;
  return d.kind === 'folder' ? 'This device still has the folder.' : `The copy on this device was last changed on ${new Date(d.mine).toLocaleString()}.`;
}

/** One row for each, with a button. `after` is called when something was decided. */
export function listDamage(el: HTMLElement, runner: Runner, items: Damage[], after: () => void): void {
  const decide = (choices: { id: string; how: How }[]) => {
    runner.repair(choices).then(() => { new Notice('Flint Sync: done. The server is being repaired.'); }, (err: unknown) => { new Notice(`Flint Sync: ${err instanceof Error ? err.message : String(err)}`, 15_000); }).finally(after);
  };
  for (const d of items.slice(0, 100)) {
    const how: How = d.mine === null ? 'remove' : 'mine';
    new Setting(el).setName(nameOf(d)).setDesc(words(d)).addButton((b) => {
      b.setButtonText(how === 'mine' ? 'Use the copy on this device' : 'Remove it').onClick(() => { b.setDisabled(true); decide([{ id: d.id, how }]); });
      if (how === 'remove') b.setWarning();
    });
  }
  const copies = items.filter((d) => d.mine !== null);
  if (copies.length > 1) new Setting(el).setName(`All ${copies.length} with a copy on this device`).addButton((b) => { b.setButtonText('Use the copies on this device').onClick(() => { b.setDisabled(true); decide(copies.map((d) => ({ id: d.id, how: 'mine' }))); }); });
}

export const ADVICE = 'Another of your devices may still have the newest version. If you are not sure, open Obsidian there first: it then repairs this by itself.';

/** Closing the window decides nothing. The settings keep offering the choice. */
export class DamageModal extends Modal {
  constructor(app: App, private readonly runner: Runner, private readonly closed: () => void) { super(app); }
  override onOpen(): void { this.fill(); }
  private fill(): void {
    const items = [...this.runner.engine.damage.values()];
    if (!items.length) { this.close(); return; }
    this.contentEl.replaceChildren();
    this.titleEl.textContent = items.length === 1 ? 'A file is damaged on the server' : `${items.length} files are damaged on the server`;
    line(this.contentEl, 'It cannot be read there any more. Nothing in this vault was changed, and everything else keeps syncing.');
    line(this.contentEl, ADVICE);
    listDamage(this.contentEl, this.runner, items, () => this.fill());
    new Setting(this.contentEl).addButton((b) => { b.setButtonText('Decide later').onClick(() => this.close()); });
  }
  override onClose(): void { this.contentEl.replaceChildren(); this.closed(); }
}
