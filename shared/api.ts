/** Wire format between the client and the Worker. Every `data` string is ciphertext. */

export interface KdfParams {
  alg: 'argon2id';
  /** base64url salt */
  salt: string;
  /** memory in KiB */
  m: number;
  /** iterations */
  t: number;
  p: number;
}

/** Raised when the apps need something from the server that older servers don't have. Settings then offers to update the server. */
export const SERVER_REVISION = 1;

/** `version` says which release the server and the web version are. Servers from before 1.4 leave it out. */
export type StatusResponse = { server?: number; version?: string } & (
  | { initialized: false }
  | { initialized: true; vaultId: string; kdf: KdfParams });

export interface SetupRequest {
  setupToken: string;
  kdf: KdfParams;
  auth: string;
  wrappedKey: string;
  recoveryAuth: string;
  recoveryWrappedKey: string;
}

export interface SessionResponse {
  token: string;
  expiresAt: number;
  vaultId: string;
  /** Wrapped by the password key on login, or by the recovery key on recovery. */
  wrappedKey: string;
}

export interface PasswordRequest {
  /** Proof of the current password or of the recovery key. */
  proof: { auth: string } | { recoveryAuth: string };
  kdf: KdfParams;
  auth: string;
  wrappedKey: string;
}

export interface RecoveryKeyRequest {
  proof: { auth: string };
  recoveryAuth: string;
  recoveryWrappedKey: string;
}

export interface ItemRow {
  id: string;
  rev: number;
  blob: number | null;
  trashedAt: number | null;
  deleted: boolean;
  data: string;
}

export interface ChangesResponse {
  items: ItemRow[];
  cursor: number;
  more: boolean;
}

export interface ItemOp {
  id: string;
  /** Revision this edit was based on; 0 creates the item. */
  base: number;
  data: string;
  trashedAt: number | null;
  blob: number | null;
}

export type ItemResult =
  | { id: string; ok: true; rev: number }
  | { id: string; ok: false; current: ItemRow | null };

/** `size` and `chunks` describe the file in CHUNK_BYTES pieces, for servers from before R2. `plain` is its size before encryption and lets the server choose the pieces. */
export interface BlobRequest {
  size: number;
  chunks: number;
  plain?: number;
}

export interface BlobTicket {
  blob: number;
  /** 0 is R2, 1 to 9 are the storage databases. */
  shard: number;
  /** How large the pieces must be. Missing on servers from before R2: then it is CHUNK_BYTES. */
  pieceBytes?: number;
}

export interface StorageResponse {
  main: { bytes: number };
  shards: { n: number; bytes: number; reserved: number; files: number }[];
  /** Only on servers with R2. */
  bucket?: { bytes: number; files: number; enabled: boolean };
}
