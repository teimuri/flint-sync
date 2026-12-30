/**
 * Builds a person's own Flint server in their Cloudflare account, straight from the app.
 * Every step can be repeated: it reuses what already exists and never touches stored notes, so a failed setup simply runs again.
 */
import { api } from './api';
import { ask, native } from './native';

/** What scripts/apps.mjs packs into the app under /server. */
export interface Package {
  version: string;
  name: string;
  /** This version finds its server under a name with a random code, too. Older ones would build a second server under the plain name. */
  codes?: boolean;
  compatibilityDate: string;
  compatibilityFlags: string[];
  vars: Record<string, string>;
  crons: string[];
  classes: { binding: string; className: string }[];
  classMigrations: ({ tag: string } & Record<string, unknown>)[];
  databases: { name: string; binding: string; tables: { name: string; sql: string }[] }[];
  assets: Record<string, unknown>;
  files: Record<string, { hash: string; size: number; type: string }>;
}
export interface Account { id: string; name: string }
export interface Found {
  /** The first word of the account's workers.dev address, if it has one. */
  subdomain: string | null;
  /** Where the server is, if there is one. */
  host: string | null;
  /** The ID of the vault in it, if there is one. */
  vault: string | null;
  /** Databases that belong to something else. They count towards the free plan's 10. */
  others: number;
}
export type Step = 'address' | 'databases' | 'tables' | 'app' | 'start';

export interface HttpRequest { method: string; path: string; token: string; type?: string; body?: string }
export interface HttpReply { status: number; body: string }
/** How requests leave Flint. Cloudflare refuses requests from web pages, so the app itself sends them, or the person's own server in a browser. Replaced in tests. */
export interface Transport { send: (r: HttpRequest) => Promise<HttpReply>; file: (path: string) => Promise<Uint8Array>; wait: (ms: number) => Promise<void> }
export const appTransport: Transport = {
  send: async (r) => (native ? (await ask<HttpReply>('cloudflare', { ...r })) ?? { status: 0, body: '' } : api.cloudflare(r)),
  file: async (path) => {
    const res = await fetch(path);
    if (!res.ok) throw new Error('This copy of Flint is incomplete. Install it again.');
    return new Uint8Array(await res.arrayBuffer());
  },
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Opens Cloudflare's page for making a key, with the right permissions already chosen. */
export const keyPage = (r2: boolean): string => `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(JSON.stringify([
  { key: 'workers_scripts', type: 'edit' }, { key: 'd1', type: 'edit' }, { key: 'account_settings', type: 'read' }, ...(r2 ? [{ key: 'workers_r2', type: 'edit' }] : []),
]))}&accountId=${encodeURIComponent('*')}&zoneId=all&name=Flint`;
/** Where R2 is switched on. Only the owner of the account can do that, because it asks for a payment card. */
export const R2_PAGE = 'https://dash.cloudflare.com/?to=/:account/r2/overview';
export const SIGN_UP_PAGE = 'https://dash.cloudflare.com/sign-up';
export const KEYS_PAGE = 'https://dash.cloudflare.com/profile/api-tokens';

export class CloudflareError extends Error {
  constructor(readonly code: number, readonly status: number, message: string) { super(message); }
}
const MISSING_PERMISSION = 'This key is missing a permission. Open the key page again, leave the list there as it is, and make a new key.';
const UNKNOWN_KEY = "Cloudflare doesn't recognise this key. Copy it again from the page where you made it.";
function explain(status: number, code: number, message: string): string {
  if (status === 0) return "Can't reach Cloudflare. Check your connection and try again.";
  if (code === 10042) return "R2 isn't switched on in this Cloudflare account yet. Switch it on in Cloudflare's dashboard and continue, or go back and turn off \"Store files in R2\".";
  if (code === 7406) return 'This Cloudflare account has no room for more databases. The free plan allows 10 and Flint uses all 10.';
  if (/verif\w+ (your )?e-?mail|e-?mail .*verif/i.test(message)) return 'Cloudflare needs you to confirm your email first. Open the message they sent you, press the link, then try again.';
  // Cloudflare uses 9109 both for a key it does not know and for one that may not do this. Only the words differ.
  if (code === 6003 || code === 9106 || (code === 9109 && /invalid access token/i.test(message))) return UNKNOWN_KEY;
  if (status === 401 || status === 403 || code === 10000 || code === 9109) return MISSING_PERMISSION;
  if (status === 429 || status >= 500) return 'Cloudflare is busy right now. Wait a minute and try again. Nothing is lost.';
  return `Cloudflare said: ${message || `error ${status}`}`;
}

/** The R2 bucket for attachments, and what the server calls it. The same as in scripts/cloudflare.mjs. */
const BUCKET = { name: 'flint-files', binding: 'FILES' };
const HOST = 'workers.dev';
export const vaultHost = (name: string, subdomain: string): string => `${name}.${subdomain}.${HOST}`;
export const validSubdomain = (name: string): boolean => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name);
// Without letters and digits that look alike.
const LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789';
function randomLetters(count: number): string {
  let out = '';
  // Leaving out the highest numbers makes every letter equally likely.
  while (out.length < count) for (const n of crypto.getRandomValues(new Uint8Array(count))) if (n < 248 && out.length < count) out += LETTERS[n % LETTERS.length];
  return out;
}
export const suggestSubdomain = (): string => `notes-${randomLetters(5)}`;
/** The code in a server's name keeps strangers from finding it by guessing. */
const CODE_LENGTH = 10;
const newName = (name: string): string => `${name}-${randomLetters(CODE_LENGTH)}`;
const isServerName = (text: string, name: string): boolean => text === name || (text.startsWith(`${name}-`) && new RegExp(`^[${LETTERS}]{${CODE_LENGTH}}$`).test(text.slice(name.length + 1)));
/** Whether two addresses belong to the same Cloudflare account. Nobody else can put anything under its part of workers.dev. */
export function sameOwner(a: string, b: string): boolean {
  const owner = (text: string) => { try { const u = new URL(text); return u.protocol === 'https:' ? /^[a-z0-9-]+\.([a-z0-9-]+\.workers\.dev)$/.exec(u.host)?.[1] : undefined; } catch { return undefined; } };
  return !!owner(a) && owner(a) === owner(b);
}
/** Turns what a person types into a full address: "sara", "flint-notes.sara.workers.dev" or a whole link. */
export function readAddress(text: string, name = 'flint-notes'): string | null {
  const typed = text.trim().toLowerCase();
  if (!typed) return null;
  if (validSubdomain(typed)) return `https://${vaultHost(name, typed)}`;
  try {
    const url = new URL(typed.includes('://') ? typed : `https://${typed}`);
    return url.protocol === 'https:' && url.hostname.includes('.') ? url.origin : null;
  } catch { return null; }
}

const base64 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
function multipart(parts: { name: string; type: string; body: string; file?: boolean }[]): { type: string; body: string } {
  const edge = `flint-${crypto.randomUUID()}`;
  const body = parts.map((p) => `--${edge}\r\nContent-Disposition: form-data; name="${p.name}"${p.file ? `; filename="${p.name}"` : ''}\r\nContent-Type: ${p.type}\r\n\r\n${p.body}\r\n`).join('');
  return { type: `multipart/form-data; boundary=${edge}`, body: `${body}--${edge}--\r\n` };
}
async function eachOf<T>(list: T[], atOnce: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...list];
  await Promise.all(Array.from({ length: atOnce }, async () => { for (let item; (item = queue.shift()) !== undefined; ) await work(item); }));
}

export class Cloudflare {
  constructor(private readonly token: string, private readonly pack: Package, private readonly via: Transport = appTransport) {}

  /** The person may have copied more than the key itself. */
  static cleanKey(text: string): string | null { return /^(?:bearer\s+)?([\w-]{30,300})$/i.exec(text.trim())?.[1] ?? null; }
  static async pack(via: Transport = appTransport): Promise<Package> { return JSON.parse(new TextDecoder().decode(await via.file('/server/setup.json'))) as Package; }

  private async call<T>(method: string, path: string, body?: unknown, options: { token?: string; type?: string } = {}): Promise<T> {
    const request: HttpRequest = {
      method, path, token: options.token ?? this.token,
      ...(body === undefined ? {} : { type: options.type ?? 'application/json', body: options.type ? body as string : JSON.stringify(body) }),
    };
    for (let attempt = 0; ; attempt++) {
      const reply = await this.via.send(request);
      let parsed: { success?: boolean; result?: T; errors?: { code: number; message: string }[] | null } = {};
      try { parsed = JSON.parse(reply.body) as typeof parsed; } catch { /* a proxy or an error page answered */ }
      const fine = reply.status >= 200 && reply.status < 300;
      if (fine && parsed.success) return parsed.result as T;
      const again = reply.status === 0 || reply.status === 429 || reply.status >= 500 || (fine && parsed.success === undefined);
      if (again && attempt < 4) { await this.via.wait(1000 * 2 ** attempt); continue; }
      const error = parsed.errors?.[0];
      throw new CloudflareError(error?.code ?? 0, reply.status, explain(reply.status, error?.code ?? 0, error?.message ?? ''));
    }
  }
  private async orNone<T>(work: Promise<T>, ...codes: number[]): Promise<T | null> {
    try { return await work; } catch (err) { if (err instanceof CloudflareError && codes.includes(err.code)) return null; throw err; }
  }

  async accounts(): Promise<Account[]> {
    const list = await this.call<Account[]>('GET', '/accounts?per_page=50');
    if (!list.length) throw new CloudflareError(0, 403, MISSING_PERMISSION);
    return list.map(({ id, name }) => ({ id, name }));
  }

  private async databases(account: string): Promise<{ uuid: string; name: string }[]> {
    const all: { uuid: string; name: string }[] = [];
    for (let page = 1; ; page++) {
      const part = await this.call<{ uuid: string; name: string }[]>('GET', `/accounts/${account}/d1/database?per_page=100&page=${page}`);
      all.push(...part);
      if (part.length < 100) return all;
    }
  }
  private query<T>(account: string, database: string, sql: string): Promise<{ results: T[] }[]> {
    return this.call('POST', `/accounts/${account}/d1/database/${database}/query`, { sql });
  }
  /** The uploaded server program, if there is one, and how far its live-connection storage has been set up. */
  private async program(account: string, name: string): Promise<{ migration_tag?: string } | null> {
    const found = await this.orNone(this.call<{ default_environment?: { script?: { migration_tag?: string } } }>('GET', `/accounts/${account}/workers/services/${name}`), 10007, 10090);
    return found ? found.default_environment?.script ?? {} : null;
  }
  /** The names of the Flint servers in this account. More than one only while an address is being replaced. */
  private async servers(account: string): Promise<string[]> {
    const all = await this.call<{ id: string }[]>('GET', `/accounts/${account}/workers/scripts`);
    return all.map((s) => s.id).filter((id) => isServerName(id, this.pack.name));
  }
  /** The one meant by the address `at`. Without it, the one with a code. */
  private pick(names: string[], at?: string): string | null {
    const host = at?.replace(/^https?:\/\//, '');
    return names.find((n) => host?.startsWith(`${n}.`)) ?? names.find((n) => n !== this.pack.name) ?? names[0] ?? null;
  }
  private subdomain(account: string): Promise<{ subdomain: string } | null> {
    return this.orNone(this.call<{ subdomain: string }>('GET', `/accounts/${account}/workers/subdomain`), 10007);
  }
  private async vaultIn(account: string, databases: { uuid: string; name: string }[]): Promise<string | null> {
    const main = databases.find((d) => d.name === this.pack.databases[0]!.name);
    if (!main) return null;
    const [tables] = await this.query<{ n: number }>(account, main.uuid, "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'vault'");
    if (!tables?.results[0]?.n) return null;
    const [rows] = await this.query<{ vault_id: string }>(account, main.uuid, 'SELECT vault_id FROM vault');
    return rows?.results[0]?.vault_id ?? null;
  }

  /** `at` is the address in use, if it is known. */
  async look(account: string, at?: string): Promise<Found> {
    const [databases, servers, address] = await Promise.all([this.databases(account), this.servers(account), this.subdomain(account)]);
    const names = new Set(this.pack.databases.map((d) => d.name));
    const ours = databases.filter((d) => names.has(d.name));
    const name = this.pick(servers, at);
    if (name && !ours.length) throw new Error(`This Cloudflare account already has a Worker called "${name}" that Flint did not make. Rename it, or use another account.`);
    return { subdomain: address?.subdomain ?? null, host: name && address ? vaultHost(name, address.subdomain) : null, vault: await this.vaultIn(account, ours), others: databases.length - ours.length };
  }

  /**
   * Creates the server, finishes a half-done one, or updates one that is in use.
   * `r2` decides where new attachments go. Leave it out to keep what the server uses now. Files that are already stored stay within reach either way.
   * `at` is the address of the server that is meant, if it is known.
   * Returns its address, and the one-time code that lets this app and nobody else create the vault (nothing if there already is a vault).
   */
  async build(account: string, wanted: string, report: (step: Step, done: number, total: number) => void, r2?: boolean, at?: string): Promise<{ url: string; code: string | null; freshAddress: boolean }> {
    return this.make(account, wanted, report, r2, async () => this.pick(await this.servers(account), at) ?? (this.pack.codes ? newName(this.pack.name) : this.pack.name));
  }

  private async make(account: string, wanted: string, report: (step: Step, done: number, total: number) => void, r2: boolean | undefined, naming: () => Promise<string>, moving = false): Promise<{ url: string; code: string | null; freshAddress: boolean }> {
    const { pack } = this;
    report('address', 0, 1);
    // Before everything else, so that nothing has been made yet if R2 turns out to be switched off.
    if (r2) await this.orNone(this.call('POST', `/accounts/${account}/r2/buckets`, { name: BUCKET.name }), 10004);
    const name = await naming();
    // Then the address, because Cloudflare needs several minutes to prepare a new one and can do so while the rest runs.
    let subdomain = (await this.subdomain(account))?.subdomain;
    const freshAddress = !subdomain;
    if (!subdomain) {
      try {
        subdomain = (await this.call<{ subdomain: string }>('PUT', `/accounts/${account}/workers/subdomain`, { subdomain: wanted })).subdomain;
      } catch (err) {
        if (err instanceof CloudflareError && err.code === 10031) throw new AddressTaken(wanted);
        throw err;
      }
    }

    let existing = await this.databases(account);
    const ids = new Map(existing.map((d) => [d.name, d.uuid]));
    let made = pack.databases.filter((d) => ids.has(d.name)).length;
    report('databases', made, pack.databases.length);
    await eachOf(pack.databases.filter((d) => !ids.has(d.name)), 3, async ({ name }) => {
      let id = (await this.orNone(this.call<{ uuid: string }>('POST', `/accounts/${account}/d1/database`, { name }), 7502))?.uuid;
      // "Already exists" means an earlier attempt did arrive and only its answer was lost.
      if (!id) { existing = await this.databases(account); id = existing.find((d) => d.name === name)?.uuid; }
      if (!id) throw new Error('Cloudflare is still preparing a database. Wait a minute and try again. Nothing is lost.');
      ids.set(name, id);
      report('databases', ++made, pack.databases.length);
    });

    let ready = 0;
    report('tables', 0, pack.databases.length);
    await eachOf(pack.databases, 3, async (db) => {
      const id = ids.get(db.name)!;
      // The same bookkeeping as Cloudflare's own command line tool, so either can continue where the other stopped.
      await this.query(account, id, 'CREATE TABLE IF NOT EXISTS "d1_migrations"(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);');
      const finished = async () => new Set((await this.query<{ name: string }>(account, id, 'SELECT name FROM "d1_migrations" ORDER BY id'))[0]?.results.map((r) => r.name));
      const done = await finished();
      for (const t of db.tables) {
        if (done.has(t.name)) continue;
        // If the tables were made but the answer was lost, making them again fails. The log then says they are there.
        try { await this.query(account, id, `${t.sql}\nINSERT INTO "d1_migrations" (name) values ('${t.name}');`); }
        catch (err) { if (!(await finished()).has(t.name)) throw err; }
      }
      report('tables', ++ready, pack.databases.length);
    });

    if (r2 !== undefined) await this.query(account, ids.get(pack.databases[0]!.name)!, `UPDATE bucket SET enabled = ${r2 ? 1 : 0}`);

    // Flint before 1.8 does not know R2, so an update from there disconnects it. This connects it again if files are in it.
    const main = ids.get(pack.databases[0]!.name)!;
    const inR2 = async () => !!(await this.query<{ files: number }>(account, main, `SELECT ${moving ? 'files + enabled' : 'files'} AS files FROM bucket`))[0]?.results[0]?.files;
    const connect = r2 || (r2 === undefined && pack.databases[0]!.tables.some((t) => /CREATE TABLE bucket\b/.test(t.sql)) && await inR2());

    const files = await this.uploadFiles(account, name, (done, total) => report('app', done, total));
    report('start', 0, 1);
    const vault = await this.vaultIn(account, [{ name: pack.databases[0]!.name, uuid: ids.get(pack.databases[0]!.name)! }]);
    const code = vault ? null : [...crypto.getRandomValues(new Uint8Array(24))].map((n) => n.toString(16).padStart(2, '0')).join('');
    await this.uploadProgram(account, name, ids, files, code, connect);
    await this.call('POST', `/accounts/${account}/workers/scripts/${name}/subdomain`, { enabled: true, previews_enabled: false });
    await this.call('PUT', `/accounts/${account}/workers/scripts/${name}/schedules`, pack.crons.map((cron) => ({ cron })));
    report('start', 1, 1);
    return { url: `https://${vaultHost(name, subdomain)}`, code, freshAddress };
  }

  /** A name for `move`, to be remembered until it is finished. */
  nextName(): string { return newName(this.pack.name); }
  /**
   * Starts the same server a second time, under `name`. Both use the same databases, so nothing is copied and nothing can be lost.
   * The old one goes on working until `retire`.
   */
  async move(account: string, name: string, report: (step: Step, done: number, total: number) => void): Promise<string> {
    if (!this.pack.codes) throw new Error('The newest published version of Flint cannot do this yet. Try again later.');
    if (!(await this.subdomain(account))) throw new Error('This account has no address yet.');
    return (await this.make(account, '', report, undefined, () => Promise.resolve(name), true)).url;
  }
  /** Removes every other Flint server that uses the same databases, and with it its address. */
  async retire(account: string, keep: string): Promise<void> {
    const main = (await this.databases(account)).find((d) => d.name === this.pack.databases[0]!.name)?.uuid;
    const names = await this.servers(account);
    if (!main || !names.includes(keep)) throw new Error('The new server was not found, so the old address was kept.');
    for (const name of names) {
      if (name === keep) continue;
      const bindings = await this.call<{ type: string; id?: string; database_id?: string }[]>('GET', `/accounts/${account}/workers/scripts/${name}/bindings`);
      if (!bindings.some((b) => b.type === 'd1' && (b.id ?? b.database_id) === main)) continue;
      await this.orNone(this.call('DELETE', `/accounts/${account}/workers/scripts/${name}?force=true`), 10007, 10090);
    }
    // Asked again rather than assumed, because the point of it all is that the old address is gone.
    if ((await this.servers(account)).length > 1) throw new Error('The old address could not be removed.');
  }

  /** Sends the web version of Flint. Cloudflare says which files it does not have yet. */
  private async uploadFiles(account: string, name: string, report: (done: number, total: number) => void): Promise<string> {
    const manifest = Object.fromEntries(Object.entries(this.pack.files).map(([path, f]) => [path, { hash: f.hash, size: f.size }]));
    const paths = new Map(Object.entries(this.pack.files).map(([path, f]) => [f.hash, path]));
    const session = await this.call<{ jwt: string; buckets: string[][] }>('POST', `/accounts/${account}/workers/scripts/${name}/assets-upload-session`, { manifest });
    const total = session.buckets.flat().length;
    let sent = 0;
    // With nothing to send, the first answer already is the receipt.
    let receipt = total ? '' : session.jwt;
    report(0, total);
    for (const bucket of session.buckets) {
      const form = multipart(await Promise.all(bucket.map(async (hash) => {
        const path = paths.get(hash);
        if (!path) throw new Error('Cloudflare asked for a file that Flint does not have. Try again.');
        return { name: hash, file: true, type: this.pack.files[path]!.type, body: base64(await this.via.file(path)) };
      })));
      const reply = await this.call<{ jwt?: string } | null>('POST', `/accounts/${account}/workers/assets/upload?base64=true`, form.body, { token: session.jwt, type: form.type });
      receipt = reply?.jwt || receipt;
      report(sent += bucket.length, total);
    }
    if (!receipt) throw new Error('Cloudflare did not confirm the upload. Try again.');
    return receipt;
  }

  private async uploadProgram(account: string, name: string, ids: Map<string, string>, files: string, code: string | null, r2: boolean): Promise<void> {
    const { pack } = this;
    const before = await this.program(account, name);
    const at = before?.migration_tag;
    const next = pack.classMigrations.slice(at ? pack.classMigrations.findIndex((m) => m.tag === at) + 1 : 0);
    const metadata = {
      main_module: 'index.js',
      compatibility_date: pack.compatibilityDate,
      compatibility_flags: pack.compatibilityFlags,
      bindings: [
        { type: 'assets', name: 'ASSETS' },
        ...pack.databases.map((d) => ({ type: 'd1', name: d.binding, id: ids.get(d.name)! })),
        ...pack.classes.map((c) => ({ type: 'durable_object_namespace', name: c.binding, class_name: c.className })),
        ...Object.entries(pack.vars).map(([name, text]) => ({ type: 'plain_text', name, text })),
        ...(r2 ? [{ type: 'r2_bucket', name: BUCKET.binding, bucket_name: BUCKET.name }] : []),
        ...(code ? [{ type: 'secret_text', name: 'SETUP_TOKEN', text: code }] : []),
      ],
      // The files in R2 must stay within reach after an update.
      ...(before ? { keep_bindings: [...(code ? [] : ['secret_text', 'secret_key']), ...(r2 ? [] : ['r2_bucket'])] } : {}),
      ...(next.length ? { migrations: { ...(at ? { old_tag: at } : {}), new_tag: next.at(-1)!.tag, steps: next.map(({ tag: _tag, ...step }) => step) } } : {}),
      assets: { jwt: files, config: pack.assets },
      observability: { enabled: false },
    };
    const form = multipart([
      { name: 'metadata', type: 'application/json', body: JSON.stringify(metadata) },
      { name: 'index.js', file: true, type: 'application/javascript+module', body: new TextDecoder().decode(await this.via.file('/server/index.js')) },
    ]);
    try { await this.call('PUT', `/accounts/${account}/workers/scripts/${name}`, form.body, { type: form.type }); }
    catch (err) {
      // It did arrive and only the answer was lost, so its storage steps must not run twice. Send it again without them.
      if (!next.length || (await this.program(account, name))?.migration_tag !== next.at(-1)!.tag) throw err;
      await this.uploadProgram(account, name, ids, files, code, r2);
    }
  }
}

export class AddressTaken extends Error {
  constructor(name: string) { super(`"${name}" is already taken. Choose another name.`); }
}
