/** Takes the place of Flint's own api.ts and native.ts in the code that the plugin shares with Flint. There is no app around it here, and the plugin brings its own way to send requests. */
import type { StatusResponse } from '../../shared/api';
import type { HttpReply, HttpRequest } from '../../src/lib/cloudflare';

const none = (): never => { throw new Error('Not available in Obsidian'); };
export const api: { status: () => Promise<StatusResponse>; release: (path: string) => Promise<Uint8Array>; cloudflare: (r: HttpRequest) => Promise<HttpReply> } = { status: none, release: none, cloudflare: none };
export type NativePlatform = 'mac' | 'android';
export const native = null as NativePlatform | null;
export const ask = <T>(_name: string, _data?: Record<string, unknown>): Promise<T | null> => none();
export const installHere = (_signed: string, _zip: Uint8Array): Promise<void> => none();
export const replaceApp = (_signed: string): Promise<void> => none();
export const [appFixed, appVersion, failedVersion, shell] = ['', '', '', 0];
