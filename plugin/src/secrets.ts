/** Where this device keeps the key, so the password is only needed once. Never inside the vault folder, which may be copied or synced. */
import type { App } from 'obsidian';
import type { Account } from './engine/server';
import type { NewServer } from './setup/newVault';

const ID = 'flint-sync-account';

export function loadAccount(app: App): Account | null {
  try {
    const text = app.secretStorage?.getSecret(ID) || (app.loadLocalStorage(ID) as string | null);
    return text ? (JSON.parse(text) as Account) : null;
  } catch { return null; }
}
/** Uses Obsidian's own secret storage where there is one. */
export function saveAccount(app: App, account: Account | null): void {
  const text = account ? JSON.stringify(account) : '';
  if (app.secretStorage) { app.secretStorage.setSecret(ID, text); app.saveLocalStorage(ID, null); } else app.saveLocalStorage(ID, text || null);
}
/** A name for this device's copy of this vault, made once. */
export function deviceId(app: App): string {
  let id = app.loadLocalStorage('flint-sync-device') as string | null;
  if (!id) app.saveLocalStorage('flint-sync-device', (id = crypto.randomUUID()));
  return id;
}

const read = (app: App, id: string): string => app.secretStorage?.getSecret(id) || (app.loadLocalStorage(id) as string | null) || '';
const write = (app: App, id: string, text: string): void => { if (app.secretStorage) app.secretStorage.setSecret(id, text); else app.saveLocalStorage(id, text || null); };
const NEW_SERVER = 'flint-sync-new-server';
/** A server that was built but has no vault yet, so closing Obsidian in between loses nothing. */
export function loadNewServer(app: App): NewServer | null { try { return JSON.parse(read(app, NEW_SERVER) || 'null') as NewServer | null; } catch { return null; } }
export const saveNewServer = (app: App, server: NewServer | null): void => write(app, NEW_SERVER, server ? JSON.stringify(server) : '');
const NEXT_ADDRESS = 'flint-sync-next-address';
/** The name of a server that is being moved to, until the move is finished. */
export const loadNextAddress = (app: App): string | null => read(app, NEXT_ADDRESS) || null;
export const saveNextAddress = (app: App, name: string | null): void => write(app, NEXT_ADDRESS, name ?? '');
const CLOUDFLARE = 'flint-sync-cloudflare';
/** Only if the person asked to remember it. */
export const loadCloudflareKey = (app: App): string | null => read(app, CLOUDFLARE) || null;
export const saveCloudflareKey = (app: App, key: string | null): void => write(app, CLOUDFLARE, key ?? '');
