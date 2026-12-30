/** Makes the vault on a server that was just built. */
import type { KdfParams, SessionResponse, SetupRequest, StatusResponse } from '../../../shared/api';
import { newKdf, newVaultKey, secretsFromPassword, secretsFromRecoveryKey, wrapVaultKey } from '../../../src/lib/crypto';
import { toBase64 } from '../../../src/lib/bytes';
import { type Account, type Http, connect, parse, send } from '../engine/server';

/** A server without a vault. `code` is the one-time code that lets this device, and nobody else, create it. */
export interface NewServer { url: string; code: string; notBefore: number }

const pause = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });
/** A new address takes up to a few minutes to work. Asking too early makes that longer, because the wrong answer is remembered on the way. */
export async function whenAwake(http: Http, server: NewServer, wanted: () => boolean): Promise<StatusResponse | null> {
  await pause(Math.min(60_000, Math.max(0, server.notBefore - Date.now())));
  while (wanted()) {
    const status = await send(http, server.url, '', 'GET', 'status').then((b) => parse<StatusResponse>(b), () => null);
    if (typeof status?.initialized === 'boolean') return status;
    await pause(4000);
  }
  return null;
}

/** One attempt to make a vault. It keeps its keys, so it can be repeated if only the answer was lost. */
export class VaultMaker {
  private request: SetupRequest | null = null;
  private raw = newVaultKey();
  constructor(private readonly http: Http, private readonly server: NewServer, private readonly password: string, private readonly recoveryKey: string) {}

  /** Null if it is no longer wanted. */
  async make(wanted: () => boolean): Promise<Account | null> {
    const { http, server, password } = this;
    const status = await whenAwake(http, server, wanted);
    if (!status || !wanted()) return null;
    if (status.initialized) {
      if (this.request && status.kdf.salt === this.request.kdf.salt) return connect(http, server.url, password);
      throw new AlreadyMade();
    }
    this.request ??= await this.prepare(newKdf());
    const session = parse<SessionResponse>(await send(http, server.url, '', 'POST', 'setup', this.request));
    return { server: server.url, vaultId: session.vaultId, key: toBase64(this.raw), auth: this.request.auth, token: session.token };
  }
  private async prepare(kdf: KdfParams): Promise<SetupRequest> {
    const byPassword = await secretsFromPassword(this.password, kdf);
    const byRecovery = await secretsFromRecoveryKey(this.recoveryKey);
    return {
      setupToken: this.server.code, kdf,
      auth: byPassword.auth, wrappedKey: await wrapVaultKey(this.raw, byPassword.wrapKey),
      recoveryAuth: byRecovery.auth, recoveryWrappedKey: await wrapVaultKey(this.raw, byRecovery.wrapKey),
    };
  }
}
export class AlreadyMade extends Error {
  constructor() { super('This server already has a vault. Close this window and connect with its Master Password.'); }
}
