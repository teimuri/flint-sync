/** Words and windows. */
import { type App, Modal, Notice, Setting } from 'obsidian';
import type { Status } from './engine/runner';
import type { Question } from './engine/types';
import type { VaultDisk } from './vaultDisk';

export function describe(s: Status, problems: number, waiting = 0): string {
  switch (s.state) {
    case 'starting': return 'starting';
    case 'syncing': return 'syncing…';
    case 'synced': return problems ? `synced, ${problems} ${problems === 1 ? 'file needs' : 'files need'} attention` : waiting ? `synced, ${files(waiting)} will be sent within a minute` : 'synced';
    case 'offline': return 'offline';
    case 'waiting': return 'needs your answer';
    case 'paused': return s.message.toLowerCase();
    case 'stopped': return 'stopped';
    case 'error': return 'problem, trying again';
  }
}

export function line(parent: HTMLElement, text: string): HTMLElement {
  const p = parent.ownerDocument.createElement('p');
  p.textContent = text;
  parent.append(p);
  return p;
}
const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;

/** Shown once, before anything happens. */
export class FirstSyncModal extends Modal {
  private agreed = false;
  constructor(app: App, private readonly here: number, private readonly there: number, private readonly done: (yes: boolean) => void) { super(app); }
  override onOpen(): void {
    this.titleEl.textContent = 'Start syncing this vault?';
    line(this.contentEl, `This vault has ${files(this.here)}. Your Flint server has ${files(this.there)}.`);
    line(this.contentEl, 'Both will be combined, so that the vault and the website show the same. Nothing is deleted. If the same note exists on both sides with a different text, the newer one is used and the other one is kept in the recovery folder.');
    line(this.contentEl, 'Turn off Obsidian Sync, iCloud and any other sync for this vault first. Two at the same time get in each other\'s way.');
    line(this.contentEl, 'This is an early version and comes without any guarantee. Keep a separate backup of your vault.');
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText('Cancel').onClick(() => this.close()))
      .addButton((b) => b.setButtonText('Combine and start').setCta().onClick(() => { this.agreed = true; this.close(); }));
  }
  override onClose(): void { this.contentEl.replaceChildren(); this.done(this.agreed); }
}

/** Many files are about to be removed. Closing the window decides nothing. */
export class AskModal extends Modal {
  private choice: boolean | null = null;
  constructor(app: App, private readonly q: Question, private readonly done: (remove: boolean | null) => void) { super(app); }
  override onOpen(): void {
    const { side, count, examples } = this.q;
    const here = side === 'server';
    this.titleEl.textContent = here ? `${files(count)} are gone` : `${files(count)} were deleted`;
    line(this.contentEl, here ? 'They are no longer on this device. Did you delete them? Then they are deleted on your other devices, too. Flint keeps them in its Trash for 30 days.' : 'This happened on another device. Delete them here, too? A copy goes to the recovery folder first.');
    line(this.contentEl, `For example: ${examples.join(', ')}`);
    line(this.contentEl, 'Syncing waits for your answer.');
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(here ? 'No, bring them back' : 'No, keep them everywhere').setCta().onClick(() => { this.choice = false; this.close(); }))
      .addButton((b) => b.setButtonText('Yes, delete them').setWarning().onClick(() => { this.choice = true; this.close(); }));
  }
  override onClose(): void { this.contentEl.replaceChildren(); this.done(this.choice); }
}

export class RecoveryModal extends Modal {
  constructor(app: App, private readonly disk: VaultDisk) { super(app); }
  override onOpen(): void { void this.fill(); }
  private async fill(): Promise<void> {
    this.titleEl.textContent = 'Recovery folder';
    line(this.contentEl, 'Versions that were replaced or deleted by syncing. They stay on this device for 30 days.');
    const kept = await this.disk.kept(200);
    if (!kept.length) line(this.contentEl, 'It is empty.');
    for (const k of kept) {
      new Setting(this.contentEl).setName(k.path).setDesc(k.when).addButton((b) => b.setButtonText('Bring back').onClick(() => {
        b.setDisabled(true);
        this.disk.bringBack(k.file, k.path).then((to) => new Notice(`Brought back as "${to}"`), (err: unknown) => new Notice(err instanceof Error ? err.message : String(err)));
      }));
    }
  }
  override onClose(): void { this.contentEl.replaceChildren(); }
}
