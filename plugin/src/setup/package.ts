/** Finds the newest version of the Flint server and gets what is needed to build it. */
import { unzipSync } from 'fflate';
import { RELEASES } from '../../../shared/release';
import { Cloudflare, type Package, type Transport } from '../../../src/lib/cloudflare';
import { type Changes, isNewer, latestRelease, missed, openRelease } from '../../../src/lib/release';
import type { Http } from '../engine/server';

export interface ServerPackage { pack: Package; file: Transport['file'] }
export interface Newest { version: string; changesSince: (version: string) => Changes[]; open: () => Promise<ServerPackage> }

/** Cloudflare refuses requests from web pages, so they go through Obsidian. */
export function transport(http: Http, file: Transport['file']): Transport {
  const wait = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });
  return {
    file, wait,
    send: async (r) => {
      const headers: Record<string, string> = { Authorization: `Bearer ${r.token}`, ...(r.type ? { 'Content-Type': r.type } : {}) };
      const body = r.body === undefined ? undefined : new TextEncoder().encode(r.body).buffer;
      try {
        const reply = await Promise.race([http({ url: `https://api.cloudflare.com/client/v4${r.path}`, method: r.method, headers, body }), wait(120_000).then(() => { throw new Error('Too slow'); })]);
        return { status: reply.status, body: new TextDecoder().decode(reply.body) };
      } catch { return { status: 0, body: '' }; }
    },
  };
}

const UNREACHABLE = "Can't reach the place where Flint is published. Check your connection and try again.";
const published = (http: Http) => async (path: string): Promise<Uint8Array> => {
  const reply = await http({ url: `${RELEASES}/${path}`, method: 'GET', headers: {} }).catch(() => null);
  if (reply?.status !== 200) throw new Error(UNREACHABLE);
  return new Uint8Array(reply.body);
};

/** `beside` is a server.zip that someone put next to main.js. It helps where the published versions cannot be reached, and is used unless a newer one is published. */
export async function newestServer(http: Http, beside: () => Promise<ArrayBuffer | null>): Promise<Newest> {
  let own: (ServerPackage & { version: string }) | null = null;
  const zip = await beside().catch(() => null);
  if (zip) {
    const files = unzipSync(new Uint8Array(zip));
    const file = async (path: string) => { const data = files[path.slice(1)]; if (!data) throw new Error('server.zip is incomplete.'); return data; };
    const pack = await Cloudflare.pack(transport(http, file));
    own = { pack, file, version: pack.version };
  }
  const here = own && { version: own.version, changesSince: () => [], open: async () => own };
  try {
    const get = published(http);
    const release = await latestRelease(get);
    if (here && !isNewer(release.version, here.version)) return here;
    return { version: release.version, changesSince: (v) => missed(release, v), open: () => openRelease(release, get) };
  } catch (err) { if (here) return here; throw err; }
}

/** Versions before R2 have no table for it. */
export const knowsR2 = (pack: Package): boolean => pack.databases.some((d) => d.tables.some((t) => /CREATE TABLE bucket\b/i.test(t.sql)));
