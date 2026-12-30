/** Limits shared by the Worker and the client. */

export const STORAGE_DB_COUNT = 9;

/** Cloudflare's free-plan ceiling for one D1 database. */
export const D1_DB_LIMIT_BYTES = 500_000_000;

/** New attachments stop going into a storage database at this level (90% of the ceiling). */
export const SHARD_SOFT_CAP_BYTES = 450_000_000;

/** Plaintext bytes per attachment chunk. As hex in transit this is ~1.57 MB, under D1's 2 MB value limit. */
export const CHUNK_BYTES = 768 * 1024;

/** Version byte + IV + GCM tag added to every encrypted chunk. */
export const CHUNK_OVERHEAD = 1 + 12 + 16;

/** The same for files in R2, which takes them as they are. Small enough for three at once on a slow connection. */
export const R2_PIECE_BYTES = 4 * 1024 * 1024;

/** R2 is free up to 10 GB and then costs money, so new files stop going there a little earlier. */
export const R2_CAP_BYTES = 9_500_000_000;

/** In how many pieces a file is stored, and how large they are together once encrypted. */
export function piecesOf(size: number, pieceBytes: number): { chunks: number; sealed: number } {
  const chunks = Math.ceil(size / pieceBytes);
  return { chunks, sealed: size + chunks * CHUNK_OVERHEAD };
}

export const MAX_FILE_BYTES = 100 * 1024 * 1024;

export const CHUNK_KEY_STRIDE = 10_000;

/** Allowance for SQLite page rounding, so accounting never under-counts real disk use. */
export const CHUNK_PAGE_SLACK = 4608;

/** Largest encrypted item (base64 characters). D1's row limit is 2,000,000 bytes. */
export const MAX_ITEM_CHARS = 1_900_000;

/** Operations allowed in one save request. */
export const MAX_BATCH_OPS = 40;

/** Target size of one save request or one page of changes, which keeps Worker CPU time low. */
export const TARGET_BATCH_CHARS = 1_000_000;

export const TRASH_DAYS = 30;

/** Free-plan daily quotas, shown in Settings. */
export const D1_DAILY_READS = 5_000_000;
export const D1_DAILY_WRITES = 100_000;
