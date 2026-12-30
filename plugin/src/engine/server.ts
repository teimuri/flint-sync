/** Talks to the Flint server, in the same way as the website does. */
import type { BlobRequest, BlobTicket, ChangesResponse, ItemOp, ItemResult, SessionResponse, StatusResponse, StorageResponse } from '../../../shared/api';
import { CHUNK_BYTES, piecesOf } from '../../../shared/limits';
import { importVaultKey, secretsFromPassword, unwrapVaultKey } from '../../../src/lib/crypto';
import { fromBase64, fromUtf8, toBase64 } from '../../../src/lib/bytes';
import type { Server } from './types';

export interface HttpRequest { url: string; method: string; headers: Record<string, string>; body?: string | ArrayBuffer }
export type Http = (request: HttpRequest) => Promise<{ status: number; body: ArrayBuffer }>;

export class ServerError extends Error {
  /** 0 when the server was not reached. */
  constructor(readonly status: number, message: string) { super(message); }
  get offline(): boolean { return this.status === 0; }
  get transient(): boolean { return this.status === 0 || this.status === 429 || this.status >= 500; }
}
/** The password is no longer the right one. */
export class SignedOutError extends Error {
  constructor() { super('The Master Password was changed. Enter the new one in the settings of Flint Sync.'); }
}

/** What a device keeps after the password was entered once. The password itself is not kept. */
export interface Account { server: string; vaultId: string; key: string; auth: string; token: string }

/** Accepts an address the way people type it. Only this computer may be reached without encryption. */
export function serverAddress(typed: string): string {
  const text = typed.trim();
  let url: URL;
  try { url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`); } catch { throw new Error('This is not a web address.'); }
  const here = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && here)) throw new Error('The address must start with https://');
  return url.origin;
}

export async function send(http: Http, server: string, token: string, method: string, path: string, body?: unknown): Promise<ArrayBuffer> {
  const binary = body instanceof Uint8Array;
  const headers: Record<string, string> = body === undefined ? {} : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let res: Awaited<ReturnType<Http>>;
  try {
    const data = body === undefined ? undefined : binary ? (body as Uint8Array<ArrayBuffer>).slice().buffer : JSON.stringify(body);
    // A stalled connection must fail, so the next attempt can go out.
    const stalled = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('Too slow')), path.startsWith('blobs/') ? 120_000 : 45_000); });
    res = await Promise.race([http({ url: `${server}/api/${path}`, method, headers, body: data }), stalled]);
  } catch {
    throw new ServerError(0, "Can't reach the server");
  } finally {
    clearTimeout(timer);
  }
  if (res.status < 200 || res.status >= 300) {
    let message = `The server returned an error (${res.status})`;
    try { message = (JSON.parse(fromUtf8(new Uint8Array(res.body))) as { error?: string }).error ?? message; } catch { /* not from Flint */ }
    throw new ServerError(res.status || 0, message);
  }
  return res.body;
}
export function parse<T>(body: ArrayBuffer): T {
  try { return JSON.parse(fromUtf8(new Uint8Array(body))) as T; } catch { throw new ServerError(502, 'This address did not answer like a Flint server'); }
}

/** Signs in with the password and gets the key of the vault. */
export async function connect(http: Http, typed: string, password: string): Promise<Account> {
  const server = serverAddress(typed);
  const status = parse<StatusResponse>(await send(http, server, '', 'GET', 'status'));
  if (typeof status.initialized !== 'boolean') throw new Error('There is no Flint server at this address.');
  if (!status.initialized) throw new Error('This Flint server has no vault yet. Create it with the button above, or open its address in a browser.');
  const secrets = await secretsFromPassword(password, status.kdf);
  let session: SessionResponse;
  try {
    session = parse<SessionResponse>(await send(http, server, '', 'POST', 'login', { auth: secrets.auth }));
  } catch (err) {
    if (err instanceof ServerError && err.status === 403) throw new Error('That Master Password is not correct.');
    throw err;
  }
  const raw = await unwrapVaultKey(session.wrappedKey, secrets.wrapKey);
  return { server, vaultId: session.vaultId, key: toBase64(raw), auth: secrets.auth, token: session.token };
}

export const keyOfAccount = (account: Account): Promise<CryptoKey> => importVaultKey(fromBase64(account.key));

/** The server for an open account. Signs in again by itself when the session has run out. */
export class FlintServer implements Server {
  /** Tells this device apart, so it is not told about its own changes. New every time, and says nothing about the device. */
  readonly device: string = crypto.randomUUID();
  private signingIn: Promise<void> | null = null;

  constructor(private readonly http: Http, readonly account: Account, private readonly onToken: (account: Account) => void = () => {}) {}

  private signIn(): Promise<void> {
    this.signingIn ??= (async () => {
      try {
        const session = parse<SessionResponse>(await send(this.http, this.account.server, '', 'POST', 'login', { auth: this.account.auth }));
        this.account.token = session.token;
        this.onToken(this.account);
      } catch (err) {
        throw err instanceof ServerError && err.status === 403 ? new SignedOutError() : err;
      } finally {
        this.signingIn = null;
      }
    })();
    return this.signingIn;
  }

  private async call(method: string, path: string, body?: unknown): Promise<ArrayBuffer> {
    if (!this.account.token) await this.signIn();
    const { token } = this.account;
    try {
      return await send(this.http, this.account.server, token, method, path, body);
    } catch (err) {
      if (!(err instanceof ServerError) || err.status !== 401) throw err;
      if (this.account.token === token) await this.signIn();
      return send(this.http, this.account.server, this.account.token, method, path, body);
    }
  }

  async changes(since: number): Promise<ChangesResponse> { return parse(await this.call('GET', `items?since=${since}`)); }
  async save(ops: ItemOp[]): Promise<ItemResult[]> { return parse<{ results: ItemResult[] }>(await this.call('POST', 'items', { ops, from: this.device })).results; }
  async createBlob(plain: number): Promise<BlobTicket> {
    const { sealed, chunks } = piecesOf(plain, CHUNK_BYTES);
    return parse(await this.call('POST', 'blobs', { size: sealed, chunks, plain } satisfies BlobRequest));
  }
  async putChunk(blob: number, index: number, data: Uint8Array<ArrayBuffer>): Promise<void> { await this.call('PUT', `blobs/${blob}/${index}`, data); }
  async completeBlob(blob: number): Promise<void> { await this.call('POST', `blobs/${blob}/complete`, {}); }
  async getChunk(blob: number, index: number): Promise<Uint8Array<ArrayBuffer>> { return new Uint8Array(await this.call('GET', `blobs/${blob}/${index}`)); }

  async storage(): Promise<StorageResponse> { return parse(await this.call('GET', 'storage')); }
  /** Deletes items for good. The server only does so with those that are still in the Trash. */
  async purge(ids: string[]): Promise<void> { await this.call('POST', 'items/purge', { ids, from: this.device }); }
  /** Whether the server keeps files in R2, which its updates need permission for. */
  async usesR2(): Promise<boolean> { return !!(await this.storage()).bucket; }
  async version(): Promise<string> { return parse<StatusResponse>(await send(this.http, this.account.server, '', 'GET', 'status')).version ?? '0.0.0'; }

  /** The connection on which the server says at once that something changed. */
  live(): WebSocket {
    return new WebSocket(`${this.account.server.replace(/^http/, 'ws')}/api/live?device=${this.device}`, ['flint', this.account.token]);
  }
}
