import { type App, Notice, PluginSettingTab, Setting } from 'obsidian';
import { ADVICE, listDamage } from './damage';
import { RecoveryModal, describe, line } from './dialogs';
import type FlintSyncPlugin from './main';
import { isNewer } from '../../src/lib/release';
import { FlintServer } from './engine/server';
import { AddressModal, ShareModal } from './setup/addressModal';
import { CreateModal } from './setup/createModal';
import { message } from './setup/parts';
import { StorageModal } from './storage/storageModal';
import { UpdateModal } from './setup/updateModal';

export class SettingsTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: FlintSyncPlugin) { super(app, plugin); }

  override hide(): void { this.plugin.onStatus = () => {}; }

  override display(): void {
    const { containerEl: el, plugin } = this;
    el.replaceChildren();
    plugin.onStatus = () => {};
    const { account } = plugin;
    if (!account) this.create(el);
    if (!account || plugin.status.state === 'stopped') this.connect(el);
    if (!account) return;

    const status = new Setting(el).setName('Status').addButton((b) => b.setButtonText('Sync now').onClick(() => plugin.syncNow()));
    const problems = el.ownerDocument.createElement('div');
    el.append(problems);
    let shown = '';
    const follow = () => {
      const s = plugin.status;
      const list = [...(plugin.runner?.engine.problems ?? [])];
      const last = s.at ? ` Last synced at ${new Date(s.at).toLocaleTimeString()}.` : '';
      status.setDesc(`${s.message && s.state !== 'paused' ? `${s.message}. ` : ''}${describe(s, list.length, plugin.runner?.engine.waiting.size).replace(/^./, (c) => c.toUpperCase())}.${last}`);
      const damage = [...(plugin.runner?.engine.damage.values() ?? [])];
      const lost = s.state === 'error' || s.state === 'offline';
      const text = JSON.stringify([lost, list, damage.map((d) => [d.id, d.mine])]);
      if (s.state === 'syncing' || text === shown) return;
      shown = text;
      problems.replaceChildren();
      if (lost) this.moved(problems);
      if (!list.length) return;
      if (damage.length && plugin.runner) {
        new Setting(problems).setName('Damaged on the server').setDesc(ADVICE).setHeading();
        listDamage(problems, plugin.runner, damage, () => { shown = ''; follow(); });
      }
      const rest = list.filter(([path]) => !damage.some((d) => d.path === path));
      if (!rest.length) return;
      new Setting(problems).setName('Files that could not be synced').setHeading();
      for (const [path, why] of rest.slice(0, 100)) new Setting(problems).setName(path).setDesc(why);
    };
    plugin.onStatus = follow;
    follow();

    new Setting(el).setName('Pause').setDesc('Nothing is sent or received on this device while this is on.')
      .addToggle((t) => t.setValue(plugin.paused).onChange((v) => void plugin.setPaused(v)));
    new Setting(el).setName('Storage').setDesc('What takes up space on your server and in this vault, and how to clear it.')
      .addButton((b) => b.setButtonText('Open').onClick(() => new StorageModal(plugin).open()));
    new Setting(el).setName('Recovery folder').setDesc('Older versions that syncing replaced or deleted on this device.')
      .addButton((b) => b.setButtonText('Open').onClick(() => new RecoveryModal(this.app, plugin.disk).open()));
    new Setting(el).setName('Flint server').setDesc(account.server)
      .addButton((b) => b.setButtonText('Show address').onClick(() => new ShareModal(this.app, account.server).open()))
      .addButton((b) => b.setButtonText('Disconnect').onClick(() => void plugin.signOut().then(() => this.display())));
    line(el, 'Disconnecting deletes nothing, neither here nor on the server.');
    if (/\.workers\.dev$/.test(new URL(account.server).host)) {
      new Setting(el).setName('New address').setDesc(plugin.nextAddress ? 'The last change of the address is not finished yet.' : 'Replaces the address of your server with a new random one, so nobody finds it by guessing. The old one stops working.')
        .addButton((b) => b.setButtonText(plugin.nextAddress ? 'Finish it' : 'Get a new address').onClick(() => {
          b.setDisabled(true);
          const server = new FlintServer(plugin.http, { ...account });
          void server.usesR2().catch(() => true).then((r2) => { new AddressModal(plugin, r2, () => { if (el.isConnected) this.display(); }).open(); });
        }));
    }
    void this.version(el);
  }

  /** Shown while the server does not answer. */
  private moved(el: HTMLElement): void {
    let typed = '';
    const row = new Setting(el).setName('Did you change the address on another device?').setDesc('Enter the new address here. You do not need your password.')
      .addText((t) => { t.setPlaceholder('https://…workers.dev').onChange((v) => { typed = v; }); })
      .addButton((b) => { b.setButtonText('Use it').onClick(() => {
        b.setDisabled(true);
        this.plugin.follow(typed).then(() => this.display(), (err: unknown) => { b.setDisabled(false); row.setDesc(message(err)); });
      }); });
  }

  private create(el: HTMLElement): void {
    const { plugin } = this;
    const begun = plugin.newServer;
    new Setting(el).setName('New to Flint Sync?').setHeading();
    new Setting(el).setName(begun ? 'Finish your server' : 'Create your own server')
      .setDesc(begun ? 'It is built. Choose a Master Password to start using it.' : 'Free, in your own Cloudflare account. This takes a few minutes, once. Your other devices then only need the address and your Master Password.')
      .addButton((b) => b.setButtonText(begun ? 'Continue' : 'Create my server').setCta().onClick(() => new CreateModal(plugin, (made) => {
        const show = () => { if (el.isConnected) this.display(); };
        if (made) plugin.use(made).then(show, (err: unknown) => { new Notice(`Flint Sync: ${message(err)}`, 15_000); show(); }); else show();
      }).open()));
  }

  /** Says which version the server has, and offers a newer one. */
  private async version(el: HTMLElement): Promise<void> {
    const { plugin } = this;
    const { account } = plugin;
    if (!account) return;
    const row = new Setting(el).setName('Server version').setDesc('Checking…');
    try {
      const server = new FlintServer(plugin.http, { ...account });
      const now = await server.version();
      row.setDesc(now);
      const newest = await plugin.newest();
      if (!isNewer(newest.version, now)) { row.setDesc(`${now}, up to date`); return; }
      row.setDesc(`${now}. Version ${newest.version} is ready.`);
      row.addButton((b) => b.setButtonText('Update').setCta().onClick(() => {
        b.setDisabled(true);
        // Without an answer, the key is asked for with the permission for R2, which does no harm.
        void server.usesR2().catch(() => true).then((r2) => new UpdateModal(plugin, newest, now, r2, () => { if (el.isConnected) this.display(); }).open());
      }));
    } catch (err) { row.setDesc(message(err)); }
  }

  private connect(el: HTMLElement): void {
    const { plugin } = this;
    let address = plugin.saved.server;
    let password = '';
    new Setting(el).setName('Connect to a server you already have').setHeading();
    new Setting(el).setName('Address').setDesc('The address where you open Flint in a browser.')
      .addText((t) => t.setPlaceholder('https://…workers.dev').setValue(address).onChange((v) => { address = v; }));
    new Setting(el).setName('Master Password').setDesc('Used on this device to unlock your notes. It is neither sent nor stored.')
      .addText((t) => { t.inputEl.type = 'password'; t.inputEl.autocomplete = 'off'; t.onChange((v) => { password = v; }); });
    const row = new Setting(el).addButton((b) => b.setButtonText('Connect').setCta().onClick(() => {
      b.setDisabled(true);
      row.setDesc('Connecting…');
      // Leaves time to show that, because unlocking keeps this device busy for a second.
      setTimeout(() => {
        plugin.signIn(address, password).then(() => this.display(), (err: unknown) => { b.setDisabled(false); row.setDesc(err instanceof Error ? err.message : String(err)); });
      }, 50);
    }));
  }
}
