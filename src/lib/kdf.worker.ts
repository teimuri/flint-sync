import { argon2id } from 'hash-wasm';

export interface Argon2Request {
  password: string;
  salt: Uint8Array;
  m: number;
  t: number;
  p: number;
}

export const derive = (r: Argon2Request): Promise<Uint8Array> =>
  argon2id({ password: r.password, salt: r.salt, memorySize: r.m, iterations: r.t, parallelism: r.p, hashLength: 32, outputType: 'binary' });

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = async (e: MessageEvent<Argon2Request>) => {
    try {
      self.postMessage(await derive(e.data));
    } catch (err) {
      self.postMessage({ error: err instanceof Error ? err.message : String(err) });
    }
  };
}

declare const WorkerGlobalScope: { new (): unknown } | undefined;
