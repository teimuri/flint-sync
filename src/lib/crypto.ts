/**
 * Key hierarchy
 *
 *   master password --Argon2id--> root --HKDF--> password key (wraps the vault key) + sign-in token
 *   recovery key    -------------HKDF--> recovery key (wraps the vault key) + sign-in token
 *   vault key (random, never leaves the device unwrapped) --AES-256-GCM--> every item
 *   attachment key (random per file, kept inside the encrypted item) --AES-256-GCM--> chunks
 *
 * The server sees a hash of the sign-in token, which reveals nothing about the wrapping keys.
 */
import { deflateSync, inflateSync } from 'fflate';
import type { KdfParams } from '@shared/api';
import { concat, fromBase64, fromBase64Url, fromUtf8, randomBytes, toBase64, toBase64Url, utf8 } from './bytes';
import { argon2 } from './kdf';

const VERSION = 1;
const IV_BYTES = 12;
const PAD_TO = 256;

/** Floor for key-stretching settings, so a tampered server cannot ask for a weak, guessable derivation. */
const MIN_KDF = { m: 65536, t: 3, p: 1 };
export const DEFAULT_KDF = { m: 65536, t: 3, p: 1 };

export interface UnlockSecrets {
  /** Sent to the server to sign in. */
  auth: string;
  /** Wraps the vault key. Never sent. */
  wrapKey: CryptoKey;
}

export class WrongKeyError extends Error {
  constructor() {
    super('The data could not be decrypted with this key');
  }
}

export function newKdf(): KdfParams {
  return { alg: 'argon2id', salt: toBase64Url(randomBytes(16)), ...DEFAULT_KDF };
}

async function expand(root: Uint8Array<ArrayBuffer>, label: string): Promise<UnlockSecrets> {
  const base = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveBits', 'deriveKey']);
  const params = (info: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: utf8(`flint/v1/${label}/${info}`) });
  const auth = new Uint8Array(await crypto.subtle.deriveBits(params('auth'), base, 256));
  const wrapKey = await crypto.subtle.deriveKey(params('wrap'), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { auth: toBase64Url(auth), wrapKey };
}

export async function secretsFromPassword(password: string, kdf: KdfParams): Promise<UnlockSecrets> {
  if (kdf.alg !== 'argon2id' || kdf.m < MIN_KDF.m || kdf.t < MIN_KDF.t || kdf.p < MIN_KDF.p || kdf.m > 1_048_576 || kdf.t > 20) {
    throw new Error('The server sent unsafe key settings, so the password was not used.');
  }
  const root = await argon2({ password: password.normalize('NFKC'), salt: fromBase64Url(kdf.salt), m: kdf.m, t: kdf.t, p: kdf.p });
  const secrets = await expand(root as Uint8Array<ArrayBuffer>, 'password');
  root.fill(0);
  return secrets;
}

/* Recovery key: 160 random bits as 8 groups of 4 characters, using an alphabet without look-alikes. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function newRecoveryKey(): string {
  const chars = Array.from(randomBytes(32), (b) => ALPHABET[b & 31]).join('');
  return chars.match(/.{4}/g)!.join('-');
}

export function normalizeRecoveryKey(input: string): string | null {
  const s = input.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return s.length === 32 && [...s].every((c) => ALPHABET.includes(c)) ? s : null;
}

export async function secretsFromRecoveryKey(input: string): Promise<UnlockSecrets> {
  const key = normalizeRecoveryKey(input);
  if (!key) throw new Error('A recovery key has 32 letters and digits.');
  return expand(utf8(key), 'recovery');
}

async function seal(key: CryptoKey, plain: Uint8Array<ArrayBuffer>, context: string): Promise<Uint8Array<ArrayBuffer>> {
  const iv = randomBytes(IV_BYTES);
  const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(context) }, key, plain);
  return concat(new Uint8Array([VERSION]), iv, new Uint8Array(body));
}

async function open(key: CryptoKey, sealed: Uint8Array<ArrayBuffer>, context: string): Promise<Uint8Array<ArrayBuffer>> {
  if (sealed[0] !== VERSION) throw new WrongKeyError();
  try {
    const iv = sealed.subarray(1, 1 + IV_BYTES);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: utf8(context) }, key, sealed.subarray(1 + IV_BYTES)));
  } catch {
    throw new WrongKeyError();
  }
}

export const newVaultKey = (): Uint8Array<ArrayBuffer> => randomBytes(32);

/** The working key is non-extractable: script on the page can use it but cannot read it out. */
export const importVaultKey = (raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

export const wrapVaultKey = async (raw: Uint8Array<ArrayBuffer>, by: CryptoKey): Promise<string> => toBase64(await seal(by, raw, 'flint/v1/vault-key'));

export const unwrapVaultKey = (wrapped: string, by: CryptoKey): Promise<Uint8Array<ArrayBuffer>> => open(by, fromBase64(wrapped), 'flint/v1/vault-key');

/** Compresses, pads to hide the exact length, then encrypts. The item id is authenticated, so rows cannot be swapped. */
export async function encryptItem(key: CryptoKey, id: string, value: unknown): Promise<string> {
  const text = utf8(JSON.stringify(value));
  const packed = text.length > 200 ? deflateSync(text, { level: 6 }) : text;
  const compressed = packed !== text && packed.length < text.length;
  const payload = compressed ? packed : text;
  const plain = new Uint8Array(Math.ceil((5 + payload.length) / PAD_TO) * PAD_TO);
  plain[0] = compressed ? 1 : 0;
  new DataView(plain.buffer).setUint32(1, payload.length);
  plain.set(payload, 5);
  return toBase64(await seal(key, plain, `flint/v1/item/${id}`));
}

export async function decryptItem<T>(key: CryptoKey, id: string, data: string): Promise<T> {
  const plain = await open(key, fromBase64(data), `flint/v1/item/${id}`);
  const length = new DataView(plain.buffer, plain.byteOffset).getUint32(1);
  const payload = plain.subarray(5, 5 + length);
  return JSON.parse(fromUtf8(plain[0] === 1 ? inflateSync(payload) : payload)) as T;
}

/* Attachments: a random key per file; position and total are authenticated so chunks cannot be reordered or dropped. */
export const newFileKey = (): string => toBase64Url(randomBytes(32));
export const importFileKey = (key: string): Promise<CryptoKey> => crypto.subtle.importKey('raw', fromBase64Url(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
const chunkContext = (index: number, total: number) => `flint/v1/chunk/${index}/${total}`;
export const encryptChunk = (key: CryptoKey, plain: Uint8Array<ArrayBuffer>, index: number, total: number) => seal(key, plain, chunkContext(index, total));
export const decryptChunk = (key: CryptoKey, sealed: Uint8Array<ArrayBuffer>, index: number, total: number) => open(key, sealed, chunkContext(index, total));

/** Rough strength estimate for the setup form: bits of guessing work, generous to long passphrases. */
export function passwordStrength(password: string): { score: 0 | 1 | 2 | 3; label: string } {
  const unique = new Set(password).size;
  const pool = (/[a-z]/.test(password) ? 26 : 0) + (/[A-Z]/.test(password) ? 26 : 0) + (/\d/.test(password) ? 10 : 0) + (/[^A-Za-z\d]/.test(password) ? 30 : 0);
  const bits = Math.min(password.length, unique * 2) * Math.log2(Math.max(pool, 2));
  if (password.length < 10 || bits < 45) return { score: 0, label: 'Too weak' };
  if (bits < 65) return { score: 1, label: 'Fair' };
  if (bits < 90) return { score: 2, label: 'Good' };
  return { score: 3, label: 'Strong' };
}
