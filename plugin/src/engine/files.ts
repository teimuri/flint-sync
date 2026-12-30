/** Files other than notes: split, encrypted with a key of their own, and stored in pieces. The same format as Flint's attachments. */
import { CHUNK_BYTES } from '../../../shared/limits';
import { concat } from '../../../src/lib/bytes';
import { decryptChunk, encryptChunk, importFileKey, newFileKey } from '../../../src/lib/crypto';
import { ServerError } from './server';
import type { Meta, Server } from './types';

const PARALLEL = 3;

async function patiently<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); } catch (err) {
      if (attempt >= 3 || !(err instanceof ServerError) || err.offline || !err.transient || err.status === 507) throw err;
      await new Promise((r) => setTimeout(r, 600 * 2 ** attempt));
    }
  }
}

async function eachPiece(total: number, work: (index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => { for (let i = next++; i < total; i = next++) await work(i); };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, total) }, worker));
}

export type StoredFile = Required<Pick<Meta, 'size' | 'key' | 'chunks'>> & { blob: number | null };

export async function upload(server: Server, data: Uint8Array<ArrayBuffer>): Promise<StoredFile> {
  const secret = newFileKey();
  // The server stores no empty files. One without pieces reads as empty everywhere.
  if (!data.length) return { blob: null, key: secret, chunks: 0, size: 0 };
  const key = await importFileKey(secret);
  const { blob, pieceBytes = CHUNK_BYTES } = await patiently(() => server.createBlob(data.length));
  const chunks = Math.ceil(data.length / pieceBytes);
  await eachPiece(chunks, async (i) => {
    const sealed = await encryptChunk(key, data.slice(i * pieceBytes, (i + 1) * pieceBytes), i, chunks);
    await patiently(() => server.putChunk(blob, i, sealed));
  });
  await patiently(() => server.completeBlob(blob));
  return { blob, key: secret, chunks, size: data.length };
}

export async function download(server: Server, meta: Meta): Promise<Uint8Array<ArrayBuffer>> {
  const chunks = meta.chunks ?? 0;
  if (!chunks || !meta.blob) return new Uint8Array(0);
  const key = await importFileKey(meta.key!);
  const parts = new Array<Uint8Array>(chunks);
  await eachPiece(chunks, async (i) => { parts[i] = await decryptChunk(key, await patiently(() => server.getChunk(meta.blob!, i)), i, chunks); });
  return concat(...parts);
}
