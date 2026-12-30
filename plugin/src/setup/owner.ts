/** Finds the person's own server in the Cloudflare account that a key opens. */
import { type Account, Cloudflare, CloudflareError, type Found } from '../../../src/lib/cloudflare';
import type FlintSyncPlugin from '../main';
import { type Newest, transport } from './package';

export interface Mine { cloudflare: Cloudflare; account: Account; found: Found & { subdomain: string } }

export async function findMine(plugin: FlintSyncPlugin, offer: Newest, key: string): Promise<Mine> {
  const { pack, file } = await offer.open();
  const cloudflare = new Cloudflare(key, pack, transport(plugin.http, file));
  for (const account of await cloudflare.accounts()) {
    const found = await cloudflare.look(account.id, plugin.account?.server);
    if (found.subdomain && found.vault && found.vault === plugin.account?.vaultId) return { cloudflare, account, found: { ...found, subdomain: found.subdomain } };
  }
  throw new Error('This key belongs to a different Cloudflare account than your server.');
}

/** The person may have deleted the key, so it has to be asked for again. */
export const keyRefused = (err: unknown): err is CloudflareError => err instanceof CloudflareError && [400, 401, 403].includes(err.status);
