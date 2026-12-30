/** Finds, checks and opens new versions of the server, the web version and what the apps show. They are published in the project's public repository. */
import { unzipSync } from 'fflate';
import { LATEST, RELEASES, RELEASE_KEY, packageOf } from '@shared/release';
import { api } from './api';
import { Cloudflare, type Package, appTransport } from './cloudflare';
import { type NativePlatform, appFixed, appVersion, ask, failedVersion, installHere, native, replaceApp, shell } from './native';

/** What was new in one version. */
export interface Changes { version: string; date: string; notes: string[] }
/** `shell` is what it needs from the Mac and Android apps. `apps` names the newest of these apps, and since when the part around the interface is the same. `history` says what was new in the versions before, newest first; releases before 1.7.6 do not have it. `signed` is the whole signed note, as it was published. */
export interface Release { format: number; version: string; sha256: string; size: number; shell?: number; apps?: Partial<Record<NativePlatform, { version: string; since: string }>>; date: string; notes: string[]; history?: Changes[]; signed: string }
export interface Opened { pack: Package; file: (path: string) => Promise<Uint8Array>; install: () => Promise<void> }
/** What a new version is for: the person's server with its web version, this app, or both. `whole` replaces the app itself, not only what it shows. */
export interface Targets { server: boolean; app: boolean; whole: boolean }
export interface ThisApp { kind: NativePlatform; version: string; shell: number; failed: string; outer: string; fixed: string }
/** `changes` holds every version the person has missed, newest first. */
export interface Offer extends Targets { version: string; changes: Changes[]; open: () => Promise<Opened>; replace: () => Promise<void> }
/** `installed` is empty for servers from before 1.4, which do not say. `appRemark` says why this app cannot have the newest version. */
export interface Standing { installed: string; offer: Offer | null; problem: string; appRemark: string }

/** Raised when a package can no longer be installed the way this version of Flint does it. */
const FORMAT = 1;
export type Get = (path: string) => Promise<Uint8Array>;
/** The apps ask themselves. A web page is not allowed to, so there the person's own server fetches the files. */
const get: Get = async (path) => {
  if (!native) return api.release(path);
  const r = await ask<{ status: number; base64: string }>('release', { path: `${new URL(RELEASES).pathname}/${path}` });
  if (r?.status !== 200) throw new Error("Can't reach the place where updates are published");
  return bytes(r.base64);
};

const bytes = (base64: string): Uint8Array<ArrayBuffer> => { const s = atob(base64); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; };
const parts = (version: string): number[] => version.split('.').map(Number);
export function isNewer(a: string, b: string): boolean {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

const FORGED = 'This update is not signed by the people who make Flint. It was not installed.';
export async function latestRelease(from: Get = get, key: string = import.meta.env.VITE_RELEASE_KEY || RELEASE_KEY): Promise<Release> {
  let signed: { release: string; signature: string };
  try { signed = JSON.parse(new TextDecoder().decode(await from(LATEST))) as typeof signed; } catch (err) { throw err instanceof SyntaxError ? new Error('The list of updates could not be read') : err; }
  const publicKey = await crypto.subtle.importKey('spki', bytes(key), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const good = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, bytes(String(signed.signature)), new TextEncoder().encode(String(signed.release))).catch(() => false);
  if (!good) throw new Error(FORGED);
  const release: Release = { ...JSON.parse(signed.release) as Release, signed: JSON.stringify(signed) };
  if (release.format > FORMAT) throw new Error('The newest version needs a newer Flint app. Install the latest Flint on this device first.');
  return release;
}

export async function openRelease(release: Release, from: Get = get): Promise<Opened> {
  const zip = await from(packageOf(release.version)) as Uint8Array<ArrayBuffer>;
  const sum = [...new Uint8Array(await crypto.subtle.digest('SHA-256', zip))].map((n) => n.toString(16).padStart(2, '0')).join('');
  if (sum !== release.sha256) throw new Error('The update did not arrive in one piece. Try again in a few minutes.');
  const files = unzipSync(zip);
  const file = async (path: string) => { const data = files[path.slice(1)]; if (!data) throw new Error('The update is incomplete.'); return data; };
  return { pack: await Cloudflare.pack({ ...appTransport, file }), file, install: () => installHere(release.signed, zip) };
}

/** Compares a release with the version on the server and, in the apps, with the one on this device. */
export function compare(release: Pick<Release, 'version' | 'shell' | 'apps'>, installed: string, app: ThisApp | null): Targets & { appRemark: string } {
  const server = isNewer(release.version, installed);
  const only = (appRemark = '') => ({ server, app: false, whole: false, appRemark });
  if (!app) return only();
  const newest = app.shell >= REPLACES ? release.apps?.[app.kind] : undefined;
  const wanted = !!newest && isNewer(newest.since, app.outer);
  const newer = isNewer(release.version, app.version);
  if (!newer && !wanted) return only();
  if (release.version === app.failed) return only(`Version ${release.version} did not work on this device, so the app went back to ${app.version}. The next version will be offered as usual.`);
  // An app that already failed here is not offered twice.
  const whole = wanted && newest.version !== app.failed;
  if (whole && !app.fixed) return { server, app: true, whole, appRemark: '' };
  if (newer && (release.shell ?? Infinity) <= app.shell) return { server, app: true, whole: false, appRemark: whole ? app.fixed : '' };
  if (whole || !newer) return only(whole ? app.fixed : '');
  return only(`Version ${release.version} needs a newer app. Ask the person who gave you Flint for the new file, and install it over this one.`);
}
/** What is new since the version someone has now. The release itself always counts, also where only the app around the interface is older. */
export function missed(release: Pick<Release, 'version' | 'date' | 'notes' | 'history'>, now: string): Changes[] {
  const { version, date, notes, history = [] } = release;
  return [{ version, date, notes }, ...history.filter((h) => isNewer(h.version, now) && isNewer(version, h.version))].filter((c) => c.notes.length);
}
/** Apps from 1.7 on can replace themselves, see SHELL in shared/release.ts. */
const REPLACES = 3;

/** Looks for the newest published version. The apps also carry one, which helps their server where the published ones cannot be reached. */
export async function checkForUpdate(): Promise<Standing> {
  const installed = (await api.status()).version ?? '';
  const own = import.meta.env.VITE_APP_VERSION as string;
  let problem = '';
  let appRemark = '';
  let offer: Offer | null = null;
  try {
    const release = await latestRelease();
    const found = compare(release, installed, native ? { kind: native, version: own, shell, failed: failedVersion, outer: appVersion, fixed: appFixed } : null);
    appRemark = found.appRemark;
    if (found.server || found.app) offer = { ...found, version: release.version, changes: missed(release, found.server && (!found.app || isNewer(own, installed)) ? installed : own), open: () => openRelease(release), replace: () => replaceApp(release.signed) };
  } catch (err) { problem = err instanceof Error ? err.message : 'Updates could not be checked'; }
  // An app from before 1.7 needs one last file. After that, it replaces itself.
  if (native && shell < REPLACES && !appRemark) appRemark = 'This app can update what it shows, but not itself. Install the newest Flint file once. After that, the Update button does everything.';
  if (native && isNewer(own, offer?.version ?? installed)) offer = { version: own, changes: [], server: true, app: false, whole: false, replace: async () => {}, open: async () => ({ pack: await Cloudflare.pack(), file: appTransport.file, install: async () => {} }) };
  return { installed, offer, problem, appRemark };
}
