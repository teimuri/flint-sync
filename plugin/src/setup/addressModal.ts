/** Gives the server a new random address, and helps the other devices to follow. */
import { type App, Modal, Notice, Setting } from 'obsidian';
import { line } from '../dialogs';
import type FlintSyncPlugin from '../main';
import { whenAwake } from './newVault';
import { findMine, keyRefused } from './owner';
import { type KeyChoice, action, askForKey, message, progress } from './parts';
import { drawQr } from './qr';

/** Opens Obsidian on another device and tells the plugin there the address. It holds nothing secret. */
export const linkTo = (server: string): string => `obsidian://flint-sync?server=${new URL(server).host}`;

/** The address to copy, and to scan with a phone. */
export function showAddress(el: HTMLElement, server: string): void {
  const code = el.ownerDocument.createElement('code');
  code.textContent = server;
  code.style.userSelect = 'all';
  line(el, '').append(code);
  new Setting(el).setName('Copy it').addButton((b) => { b.setButtonText('Copy').onClick(() => { void navigator.clipboard.writeText(server).then(() => { b.setButtonText('Copied'); }, () => { b.setButtonText('Select it and copy'); }); }); });
  if (!server.startsWith('https://')) return;
  line(el, 'Or scan this with the camera of a phone that has Obsidian and Flint Sync:');
  drawQr(el, linkTo(server));
}

export class ShareModal extends Modal {
  constructor(app: App, private readonly server: string) { super(app); }
  override onOpen(): void {
    this.titleEl.textContent = 'The address of your server';
    line(this.contentEl, 'Another device needs this address and your Master Password. The address alone opens nothing, but keep it to yourself.');
    showAddress(this.contentEl, this.server);
  }
  override onClose(): void { this.contentEl.replaceChildren(); }
}

export class AddressModal extends Modal {
  private open_ = true;
  constructor(private readonly plugin: FlintSyncPlugin, private readonly r2: boolean, private readonly done: () => void) { super(plugin.app); }
  override onClose(): void { this.open_ = false; this.contentEl.replaceChildren(); this.done(); }
  override onOpen(): void {
    const { contentEl: el, plugin } = this;
    el.replaceChildren();
    this.titleEl.textContent = 'Give your server a new address';
    line(el, 'Your server gets a new address with a random code in it, so nobody finds it by guessing. The old address stops working. Your notes and files stay where they are, and your Master Password stays the same.');
    line(el, 'Before you start: if you use the website, open it once and wait until it has saved everything. Changes that are only in that browser would stay behind at the old address.');
    line(el, 'Afterwards, your other devices need the new address once. This window then shows how.');
    const saved = plugin.cloudflareKey;
    if (saved) {
      action(el, 'Get a new address', (say) => this.move({ key: saved, keep: true }, say));
      new Setting(el).setName('Use another key').addButton((b) => b.setButtonText('Forget the remembered key').onClick(() => { plugin.cloudflareKey = null; this.onOpen(); }));
    } else askForKey(el, { r2: () => this.r2, button: 'Get a new address', work: (choice, say) => this.move(choice, say) });
  }

  private async move({ key, keep }: KeyChoice, say: (text: string) => void): Promise<void> {
    const { contentEl: el, plugin } = this;
    const vault = plugin.account?.vaultId;
    if (!vault) throw new Error('Connect to your server first.');
    try {
      say('Getting the newest version of Flint…');
      const { cloudflare, account } = await findMine(plugin, await plugin.newest(), key);
      // Remembered until the end, so that trying again finishes this move instead of beginning another.
      const name = plugin.nextAddress ?? cloudflare.nextName();
      plugin.nextAddress = name;
      const list = el.ownerDocument.createElement('div');
      el.append(list);
      say('Starting your server at the new address…');
      let url: string;
      try { url = await cloudflare.move(account.id, name, progress(list)); } finally { list.remove(); }
      say('Waiting for the new address. This can take a few minutes.');
      const until = Date.now() + 240_000;
      const status = await whenAwake(plugin.http, { url, code: '', notBefore: Date.now() + 2000 }, () => Date.now() < until);
      if (!status) throw new Error('The new address does not answer yet. The old one still works. Try again in a few minutes.');
      if (!status.initialized || status.vaultId !== vault) throw new Error('The new address answered with something else than your notes, so the old one was kept.');
      await plugin.follow(url);
      plugin.cloudflareKey = keep ? key : null;
      say('Removing the old address…');
      try { await cloudflare.retire(account.id, name); } catch (err) { throw new Error(`This device already uses the new address, but the old one still works, too: ${message(err)} Try again to remove it.`); }
      plugin.nextAddress = null;
      if (this.open_) this.finished(url); else new Notice('Flint Sync: your server has its new address. The settings show it.', 15_000);
    } catch (err) {
      if (!this.open_) new Notice(`Flint Sync: the address was not changed completely. ${message(err)}`, 15_000);
      else if (plugin.cloudflareKey && keyRefused(err)) { plugin.cloudflareKey = null; this.onOpen(); line(el, err.message); }
      throw err;
    }
  }

  private finished(url: string): void {
    const { contentEl: el } = this;
    this.titleEl.textContent = 'Your server has a new address';
    el.replaceChildren();
    line(el, 'This device already uses it. On each of your other devices, scan the code or enter the address in the settings of Flint Sync. They do not need your Master Password again. In a browser, you do.');
    showAddress(el, url);
    new Setting(el).addButton((b) => b.setButtonText('Done').setCta().onClick(() => this.close()));
  }
}
