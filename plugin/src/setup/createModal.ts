/** Makes a person's own Flint server and the vault on it, without leaving Obsidian. */
import { Modal, Notice, Setting } from 'obsidian';
import { type Account as CloudflareAccount, AddressTaken, Cloudflare, type Found, suggestSubdomain, validSubdomain, vaultHost } from '../../../src/lib/cloudflare';
import { newRecoveryKey, passwordStrength } from '../../../src/lib/crypto';
import { line } from '../dialogs';
import type { Account } from '../engine/server';
import type FlintSyncPlugin from '../main';
import { AlreadyMade, type NewServer, VaultMaker } from './newVault';
import { type ServerPackage, knowsR2, transport } from './package';
import { saveRecoveryKey } from './recoveryFile';
import { type KeyChoice, action, askForAccount, askForKey, askForR2, message, progress } from './parts';

export class CreateModal extends Modal {
  private open_ = true;
  private made: Account | null = null;
  private r2 = false;
  constructor(private readonly plugin: FlintSyncPlugin, private readonly done: (account: Account | null) => void) { super(plugin.app); }

  override onOpen(): void {
    const begun = this.plugin.newServer;
    if (begun) this.password(begun); else this.key();
  }
  override onClose(): void { this.open_ = false; this.contentEl.replaceChildren(); this.done(this.made); }
  private screen(title: string, ...text: string[]): HTMLElement {
    this.titleEl.textContent = title;
    this.contentEl.replaceChildren();
    for (const t of text) line(this.contentEl, t);
    return this.contentEl;
  }

  private key(): void {
    const el = this.screen('Create your own server', 'Your notes are kept in your own Cloudflare account. They are encrypted before they leave this device, so nobody else can read them.');
    askForAccount(el);
    askForR2(el, this.r2, (on) => { this.r2 = on; });
    askForKey(el, {
      r2: () => this.r2, button: 'Continue',
      work: async (choice, say) => {
        say('Getting the newest version of Flint…');
        const server = await (await this.plugin.newest()).open();
        if (this.r2 && !knowsR2(server.pack)) throw new Error('The newest published version of Flint cannot use R2 yet. Turn off "Store files in R2" to continue.');
        say('Asking Cloudflare…');
        const cloudflare = new Cloudflare(choice.key, server.pack, transport(this.plugin.http, server.file));
        const accounts = await cloudflare.accounts();
        if (!this.open_) return;
        if (accounts.length === 1) await this.look(cloudflare, accounts[0]!, server, choice);
        else this.account(cloudflare, accounts, server, choice);
      },
    });
  }

  private account(cloudflare: Cloudflare, accounts: CloudflareAccount[], server: ServerPackage, choice: KeyChoice): void {
    const el = this.screen('Which account?', 'Your key opens more than one Cloudflare account. Choose where your notes should live.');
    for (const a of accounts) action(el, a.name, () => this.look(cloudflare, a, server, choice));
  }

  private async look(cloudflare: Cloudflare, account: CloudflareAccount, server: ServerPackage, choice: KeyChoice): Promise<void> {
    const found = await cloudflare.look(account.id);
    if (!this.open_) return;
    const next = () => { if (found.subdomain) this.build(cloudflare, account, server, choice, found.subdomain); else this.name(cloudflare, account, server, choice); };
    if (found.vault && found.host) this.taken(found.host);
    else if (found.others) this.full(found, next);
    else next();
  }
  private taken(host: string): void {
    const el = this.screen('You already have a server', `This Cloudflare account has a Flint server at ${host}. Connect to it with the Master Password you chose there.`);
    action(el, 'Connect to it', async () => { this.plugin.saved.server = `https://${host}`; this.close(); });
  }
  private full(found: Found, next: () => void): void {
    const el = this.screen('This account is already in use', `It has ${found.others} ${found.others === 1 ? 'database' : 'databases'} for something else. The free plan allows 10, and Flint uses all 10. Use another free Cloudflare account for Flint.`);
    new Setting(el)
      .addButton((b) => b.setButtonText('I have a paid plan, continue').onClick(next))
      .addButton((b) => b.setButtonText('Use another account').setCta().onClick(() => this.key()));
  }
  private name(cloudflare: Cloudflare, account: CloudflareAccount, server: ServerPackage, choice: KeyChoice, wanted = suggestSubdomain(), problem = ''): void {
    const el = this.screen('Choose an address', "You'll type it once on each of your devices. A random code is added, so nobody finds your server by guessing.");
    const words = () => (validSubdomain(wanted) ? `Your server will be at ${vaultHost(server.pack.codes ? `${server.pack.name}-…` : server.pack.name, wanted)}` : 'Use only letters, digits and hyphens.');
    const row = new Setting(el).setName('Name').setDesc(words()).addText((t) => t.setValue(wanted).onChange((v) => { wanted = v.trim().toLowerCase(); row.setDesc(words()); }));
    if (problem) line(el, problem);
    action(el, 'Create my server', async () => { if (validSubdomain(wanted)) this.build(cloudflare, account, server, choice, wanted); else throw new Error(words()); });
  }

  private build(cloudflare: Cloudflare, account: CloudflareAccount, server: ServerPackage, choice: KeyChoice, address: string): void {
    const el = this.screen('Creating your server', 'This takes about a minute. Keep Obsidian open.');
    const report = progress(el);
    const foot = el.ownerDocument.createElement('div');
    el.append(foot);
    const run = async () => {
      foot.replaceChildren();
      try {
        const made = await cloudflare.build(account.id, address, report, knowsR2(server.pack) ? this.r2 : undefined);
        if (choice.keep) this.plugin.cloudflareKey = choice.key;
        // Somebody else, or an earlier attempt, made the vault in the meantime.
        if (!made.code) { if (this.open_) this.taken(new URL(made.url).host); return; }
        const fresh: NewServer = { url: made.url, code: made.code, notBefore: Date.now() + (made.freshAddress ? 60_000 : 2000) };
        this.plugin.newServer = fresh;
        if (this.open_) this.password(fresh);
        else new Notice('Your server is ready. Open the settings of Flint Sync to choose a Master Password.', 15_000);
      } catch (err) {
        if (!this.open_) { new Notice(`Flint Sync: your server is not finished. ${message(err)}`, 15_000); return; }
        if (err instanceof AddressTaken) { this.name(cloudflare, account, server, choice, address, err.message); return; }
        line(foot, message(err));
        new Setting(foot)
          .addButton((b) => b.setButtonText('Change the key or the storage').onClick(() => this.key()))
          .addButton((b) => b.setButtonText('Continue where it stopped').setCta().onClick(() => void run()));
      }
    };
    void run();
  }

  private password(server: NewServer): void {
    const el = this.screen('Choose a Master Password', `Your server is at ${new URL(server.url).host}. This password unlocks your notes on each device and on the website. It is neither sent nor stored, and nobody can reset it.`);
    let [first, second] = ['', ''];
    const field = (name: string, set: (v: string) => void) => new Setting(el).setName(name).addText((t) => { t.inputEl.type = 'password'; t.inputEl.autocomplete = 'new-password'; t.onChange(set); });
    const row = field('New Master Password', (v) => { first = v; row.setDesc(v ? passwordStrength(v).label : ''); });
    field('Repeat it', (v) => { second = v; });
    action(el, 'Continue', async () => {
      if (!passwordStrength(first).score) throw new Error('This password is too easy to guess. Use at least 10 characters, or a few unrelated words.');
      if (first !== second) throw new Error('The two passwords are not the same.');
      this.recovery(server, first);
    });
    new Setting(el).setDesc('Something went wrong with this server?').addButton((b) => b.setButtonText('Start over').onClick(() => { this.plugin.newServer = null; this.key(); }));
  }

  private recovery(server: NewServer, password: string): void {
    const recoveryKey = newRecoveryKey();
    const maker = new VaultMaker(this.plugin.http, server, password, recoveryKey);
    const el = this.screen('Save your recovery key', 'If you forget your Master Password, this is the only other way to your notes. Download it to continue, and keep it somewhere safe, outside this vault. It is not shown again.');
    const code = el.ownerDocument.createElement('code');
    code.textContent = recoveryKey;
    code.style.userSelect = 'all';
    line(el, '').append(code);
    let [downloaded, copied, saved] = [false, false, false];
    /** Only where the device cannot save a file does a copy have to do. */
    let cannot = false;
    const row = new Setting(el).setName('Download it').setDesc('A small text file with the key.').addButton((b) => {
      b.setButtonText('Download').setCta().onClick(() => {
        saveRecoveryKey(el, recoveryKey, server.url).then(
          (done) => { if (done) { downloaded = true; b.setButtonText('Download again'); } row.setDesc(done ? 'Check that you can find the file "flint-recovery-key.txt".' : 'It was not saved yet.'); },
          (err: unknown) => { cannot = true; row.setDesc(message(err)); },
        );
      });
    });
    new Setting(el).setName('Copy it, too').addButton((b) => b.setButtonText('Copy').onClick(() => { void navigator.clipboard.writeText(recoveryKey).then(() => { copied = true; b.setButtonText('Copied'); }, () => { b.setButtonText('Select it and copy'); }); }));
    new Setting(el).setName('I saved my recovery key').addToggle((t) => t.setValue(false).onChange((v) => { saved = v; }));
    action(el, 'Start using it', async (say) => {
      if (!downloaded && !(cannot && copied)) throw new Error(cannot ? 'Copy the recovery key first.' : 'Download the recovery key first.');
      if (!saved) throw new Error('Check that you have the file, then turn on the switch above.');
      say('Waiting for your server. A new address can take a few minutes.');
      try {
        const account = await maker.make(() => this.open_);
        if (!account) return;
        this.plugin.newServer = null;
        this.made = account;
        this.close();
      } catch (err) {
        if (err instanceof AlreadyMade) { this.plugin.newServer = null; this.plugin.saved.server = server.url; }
        throw err;
      }
    });
  }
}
