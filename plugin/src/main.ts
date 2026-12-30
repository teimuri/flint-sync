/** Flint Sync: keeps an Obsidian vault and a Flint server the same. */
import { type EventRef, Notice, Platform, Plugin, TFile, requestUrl } from 'obsidian';
import { AskModal, FirstSyncModal, describe } from './dialogs';
import { Engine } from './engine/engine';
import { isHidden } from './engine/paths';
import { type State, type Status, Runner } from './engine/runner';
import { type Account, FlintServer, type Http, connect, keyOfAccount, parse, send, serverAddress } from './engine/server';
import type { StatusResponse } from '../../shared/api';
import { sameOwner } from '../../src/lib/cloudflare';
import { deviceId, loadAccount, loadCloudflareKey, loadNewServer, loadNextAddress, saveAccount, saveCloudflareKey, saveNewServer, saveNextAddress } from './secrets';
import { StorageModal } from './storage/storageModal';
import { SettingsTab } from './settings';
import type { NewServer } from './setup/newVault';
import { type Newest, newestServer } from './setup/package';
import { StateStore } from './stateStore';
import { DamageModal } from './damage';
import { VaultDisk } from './vaultDisk';

/** Through Obsidian, because a web page may not ask other servers. */
const http: Http = async (r) => {
  const res = await requestUrl({ url: r.url, method: r.method, headers: r.headers, contentType: r.headers['Content-Type'], body: r.body, throw: false });
  return { status: res.status, body: res.arrayBuffer };
};

interface Saved { server: string }
const PAUSED = 'flint-sync-paused';
const READY = 'flint-sync-ready';

export default class FlintSyncPlugin extends Plugin {
  saved: Saved = { server: '' };
  account: Account | null = null;
  runner: Runner | null = null;
  disk!: VaultDisk;
  private bar: HTMLElement | null = null;
  private question: AskModal | null = null;
  private damaged: DamageModal | null = null;
  /** Problems the user has been told about. Phones have no status bar, so a message says it. */
  private told = new Set<string>();
  /** Lets the settings page follow along while it is open. */
  onStatus: () => void = () => {};

  readonly http = http;
  get newServer(): NewServer | null { return loadNewServer(this.app); }
  set newServer(server: NewServer | null) { saveNewServer(this.app, server); }
  get cloudflareKey(): string | null { return loadCloudflareKey(this.app); }
  set cloudflareKey(key: string | null) { saveCloudflareKey(this.app, key); }
  get nextAddress(): string | null { return loadNextAddress(this.app); }
  set nextAddress(name: string | null) { saveNextAddress(this.app, name); }
  private found: { at: number; newest: Promise<Newest> } | null = null;
  /** The newest version of the server. Asks again after 10 minutes. */
  newest(): Promise<Newest> {
    if (!this.found || Date.now() - this.found.at > 600_000) {
      const { adapter } = this.app.vault;
      const file = `${this.manifest.dir ?? ''}/server.zip`;
      const newest = newestServer(http, async () => (this.manifest.dir && await adapter.exists(file) ? adapter.readBinary(file) : null));
      this.found = { at: Date.now(), newest };
      newest.catch(() => { this.found = null; });
    }
    return this.found.newest;
  }

  get paused(): boolean { return this.app.loadLocalStorage(PAUSED) === 'yes'; }

  override async onload(): Promise<void> {
    this.saved = { server: '', ...(await this.loadData()) as Partial<Saved> | null };
    this.disk = new VaultDisk(this.app);
    this.account = loadAccount(this.app);
    this.addSettingTab(new SettingsTab(this.app, this));
    this.bar = this.addStatusBarItem();
    this.addCommand({ id: 'sync-now', name: 'Sync now', callback: () => this.syncNow() });
    this.addCommand({ id: 'pause', name: 'Pause or continue syncing', callback: () => void this.setPaused(!this.paused) });
    this.addCommand({ id: 'storage', name: 'Show storage', callback: () => new StorageModal(this).open() });
    this.registerObsidianProtocolHandler('flint-sync', (p) => void this.invited(p.server ?? ''));
    this.show();

    // Before this moment Obsidian is still reading the vault, and files it has not reached yet would look deleted.
    this.app.workspace.onLayoutReady(() => {
      const { vault } = this.app;
      const refs: EventRef[] = [
        vault.on('create', (f) => this.changed(f.path)), vault.on('modify', (f) => this.changed(f.path)), vault.on('delete', (f) => this.changed(f.path)),
        vault.on('rename', (f, from) => {
          if (!this.disk.wasOwn(from, f.path)) this.runner?.engine.renamed(from, f.path);
          this.changed(f.path);
        }),
      ];
      for (const ref of refs) this.registerEvent(ref);
      this.registerDomEvent(window, 'online', () => this.runner?.now());
      this.registerDomEvent(document, 'visibilitychange', () => {
        const hidden = document.visibilityState === 'hidden';
        if (Platform.isMobile) this.runner?.sleep(hidden); else if (!hidden) this.runner?.now();
      });
      void this.disk.tidy().catch((err: unknown) => console.error('Flint Sync', err));
      void this.begin();
    });
  }

  override onunload(): void { void this.end(); }

  private changed(path: string): void { if (!isHidden(path)) this.runner?.changed(); }

  /** Starts syncing if there is an account, it is not paused, and the first sync was agreed to. */
  async begin(): Promise<void> {
    await this.end();
    if (!this.account || this.paused || this.app.loadLocalStorage(READY) !== this.account.vaultId) { this.show(); return; }
    const runner = await this.makeRunner(this.account);
    this.runner = runner;
    runner.start();
  }
  private async end(): Promise<void> {
    const runner = this.runner;
    this.runner = null;
    await runner?.stop();
  }

  private store(account: Account): StateStore { return new StateStore(`flint-sync-${deviceId(this.app)}-${account.vaultId}`); }
  private async makeRunner(account: Account): Promise<Runner> {
    const server = new FlintServer(http, account, (a) => saveAccount(this.app, a));
    const engine = new Engine({ disk: this.disk, server, store: this.store(account), key: await keyOfAccount(account) });
    return new Runner(engine, server, {
      status: (s) => { this.show(s); if (s.state === 'synced') this.tell(); if (s.state === 'stopped') new Notice(`Flint Sync: ${s.message}`, 15_000); },
      question: () => this.ask(),
      damage: () => this.askDamage(),
    });
  }

  /** Signs in, then shows what would be combined. Nothing in the vault changes before that is agreed to. */
  async signIn(address: string, password: string): Promise<void> {
    await this.use(await connect(http, address, password));
  }
  async use(account: Account): Promise<void> {
    await this.end();
    this.saved.server = account.server;
    await this.saveData(this.saved);
    const known = this.app.loadLocalStorage(READY) === account.vaultId;
    this.account = account;
    saveAccount(this.app, account);
    if (known) { await this.begin(); return; }
    const runner = await this.makeRunner(account);
    const there = await runner.engine.look();
    const here = this.app.vault.getAllLoadedFiles().filter((f) => f instanceof TFile).length;
    new FirstSyncModal(this.app, here, there, (yes) => {
      if (yes) { this.app.saveLocalStorage(READY, account.vaultId); void this.begin(); } else void this.signOut();
    }).open();
  }

  /**
   * The same server at a new address. No password is needed, because everything else stays the same.
   * Only an address of the same Cloudflare account is accepted, so nobody can lead a device to a server of their own.
   */
  async follow(typed: string): Promise<void> {
    const { account } = this;
    if (!account) throw new Error('This device is not connected yet.');
    const server = serverAddress(typed);
    if (server === account.server) return;
    if (!sameOwner(server, account.server)) throw new Error('This address belongs to a different Cloudflare account. To use another server, disconnect first.');
    const status = parse<StatusResponse>(await send(http, server, '', 'GET', 'status'));
    if (!status.initialized || status.vaultId !== account.vaultId) throw new Error('These are not the notes this device was connected to. To use another server, disconnect first.');
    await this.end();
    this.account = { ...account, server };
    this.saved.server = server;
    await this.saveData(this.saved);
    saveAccount(this.app, this.account);
    await this.begin();
  }

  /** Someone scanned the code that another device showed. */
  private async invited(server: string): Promise<void> {
    try {
      const url = serverAddress(server);
      if (this.account) {
        if (url !== this.account.server) await this.follow(url);
        new Notice('Flint Sync: this device uses the address of your server.', 10_000);
        return;
      }
      if (!/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(new URL(url).host)) throw new Error('This is not the address of a Flint server.');
      this.saved.server = url;
      await this.saveData(this.saved);
      new Notice(`Flint Sync: the address ${new URL(url).host} is filled in. Open the settings of Flint Sync and enter your Master Password.`, 20_000);
    } catch (err) { new Notice(`Flint Sync: ${err instanceof Error ? err.message : String(err)}`, 15_000); }
  }

  /** Forgets the key and what was synced. All files stay. */
  async signOut(): Promise<void> {
    await this.end();
    if (this.account) { const store = this.store(this.account); await store.clear().catch(() => {}); await store.close(); }
    this.account = null;
    saveAccount(this.app, null);
    this.cloudflareKey = null;
    this.app.saveLocalStorage(READY, null);
    this.show();
  }

  async setPaused(paused: boolean): Promise<void> {
    this.app.saveLocalStorage(PAUSED, paused ? 'yes' : null);
    if (paused) { await this.end(); this.show(); } else await this.begin();
  }

  syncNow(): void {
    if (this.runner?.engine.question) this.ask();
    else if (this.runner) { this.runner.now(); if (Platform.isMobile) new Notice('Flint Sync is syncing.'); }
    else new Notice(this.account ? 'Flint Sync is paused.' : 'Open the settings of Flint Sync to connect it first.');
  }

  private tell(): void {
    const engine = this.runner?.engine;
    // Damage has a window of its own, and often another device repairs it before that is needed.
    const damaged = new Set([...(engine?.damage.values() ?? [])].map((d) => d.path));
    const problems = [...(engine?.problems ?? [])].filter(([path]) => !damaged.has(path));
    const fresh = [...problems].filter(([path, why]) => !this.told.has(`${path}\n${why}`));
    this.told = new Set([...problems].map(([path, why]) => `${path}\n${why}`));
    const first = fresh[0];
    if (!first) return;
    const more = fresh.length > 1 ? `\n${fresh.length - 1} more. The settings of Flint Sync list them all.` : '';
    new Notice(`Flint Sync: "${first[0]}" needs attention.\n${first[1]}${more}`, 15_000);
  }

  private ask(): void {
    const q = this.runner?.engine.question;
    if (!q || this.question) return;
    this.question = new AskModal(this.app, q, (remove) => {
      this.question = null;
      if (remove !== null) void this.runner?.answer(remove);
    });
    this.question.open();
  }

  private askDamage(): void {
    if (!this.runner || this.damaged) return;
    this.damaged = new DamageModal(this.app, this.runner, () => { this.damaged = null; });
    this.damaged.open();
  }

  get status(): Status {
    if (this.runner) return this.runner.status;
    const state: State = 'paused';
    return { state, message: this.account ? 'Paused' : 'Not connected', at: 0 };
  }
  private show(s: Status = this.status): void {
    if (this.bar) {
      this.bar.textContent = `Flint: ${describe(s, this.runner?.engine.problems.size ?? 0, this.runner?.engine.waiting.size ?? 0)}`;
      this.bar.onclick = () => this.syncNow();
      this.bar.style.cursor = 'pointer';
    }
    this.onStatus();
  }
}
