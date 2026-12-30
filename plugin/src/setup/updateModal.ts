/** Puts a newer version of the server and the website into the person's Cloudflare account. Notes stay where they are. */
import { Modal, Setting } from 'obsidian';
import { Cloudflare, CloudflareError } from '../../../src/lib/cloudflare';
import { line } from '../dialogs';
import type FlintSyncPlugin from '../main';
import { type Newest, transport } from './package';
import { type KeyChoice, action, askForKey, progress } from './parts';

export class UpdateModal extends Modal {
  constructor(private readonly plugin: FlintSyncPlugin, private readonly offer: Newest, private readonly now: string, private readonly vaultId: string, private readonly r2: boolean, private readonly done: () => void) { super(plugin.app); }
  override onClose(): void { this.contentEl.replaceChildren(); this.done(); }
  override onOpen(): void {
    const { contentEl: el, offer, plugin } = this;
    el.replaceChildren();
    this.titleEl.textContent = `Update your server to ${offer.version}`;
    const changes = offer.changesSince(this.now);
    for (const c of changes) {
      if (changes.length > 1) new Setting(el).setName(c.version).setHeading();
      for (const n of c.notes) line(el, `• ${n}`);
    }
    line(el, 'This updates your server and the website. Your notes are not touched.');
    const saved = plugin.cloudflareKey;
    if (saved) {
      action(el, 'Update now', (say) => this.update({ key: saved, keep: true }, say));
      new Setting(el).setName('Use another key').addButton((b) => b.setButtonText('Forget the remembered key').onClick(() => { plugin.cloudflareKey = null; this.onOpen(); }));
    } else askForKey(el, { r2: () => this.r2, button: 'Update now', work: (choice, say) => this.update(choice, say) });
  }

  private async update({ key, keep }: KeyChoice, say: (text: string) => void): Promise<void> {
    const { contentEl: el, offer, plugin } = this;
    say('Getting the new version…');
    const { pack, file } = await offer.open();
    const cloudflare = new Cloudflare(key, pack, transport(plugin.http, file));
    try {
      for (const account of await cloudflare.accounts()) {
        const found = await cloudflare.look(account.id);
        if (!found.subdomain || found.vault !== this.vaultId) continue;
        const list = el.ownerDocument.createElement('div');
        el.append(list);
        say('Updating…');
        try { await cloudflare.build(account.id, found.subdomain, progress(list)); } catch (err) { list.remove(); throw err; }
        plugin.cloudflareKey = keep ? key : null;
        this.titleEl.textContent = 'Update finished';
        el.replaceChildren();
        line(el, `Your server and the website now have version ${offer.version}. Your notes were not touched.`);
        new Setting(el).addButton((b) => b.setButtonText('Done').setCta().onClick(() => this.close()));
        return;
      }
    } catch (err) {
      // The person may have deleted the key, so ask for another one.
      if (plugin.cloudflareKey && err instanceof CloudflareError && [400, 401, 403].includes(err.status)) { plugin.cloudflareKey = null; this.onOpen(); line(el, err.message); }
      throw err;
    }
    throw new Error('This key belongs to a different Cloudflare account than your server.');
  }
}
