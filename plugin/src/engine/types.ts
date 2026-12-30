/** What the sync engine needs from the outside. Nothing in this folder knows about Obsidian, so all of it can be tested without it. */
import type { ChangesResponse, ItemOp, ItemResult } from '../../../shared/api';

export interface Stat { path: string; folder: boolean; mtime: number; size: number }

/** The vault folder on this device. Paths use "/" and have none at the start or end. */
export interface Disk {
  /** Every file and folder except hidden ones. */
  list(): Promise<Stat[]>;
  /** Asks the disk itself, not a list kept in memory. */
  stat(path: string): Promise<Stat | null>;
  read(path: string): Promise<Uint8Array<ArrayBuffer>>;
  /**
   * Writes a file. `expected` is the text or data that may be replaced, null if nothing may be there yet.
   * Throws ChangedError, without writing, when something else is there.
   */
  write(path: string, data: Uint8Array<ArrayBuffer>, expected: Uint8Array<ArrayBuffer> | null, times: { mtime: number; ctime: number }): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Removes a file if it is still what was expected. Throws ChangedError if not. */
  remove(path: string, expected: Uint8Array<ArrayBuffer>): Promise<void>;
  /** Removes a folder. Throws when it still has anything in it that matters. */
  rmdir(path: string): Promise<void>;
  /** Puts a copy of a version that is about to disappear in the recovery folder. */
  keep(path: string, data: Uint8Array<ArrayBuffer>): Promise<void>;
}

/** Something changed since it was looked at. The engine looks again and decides anew. */
export class ChangedError extends Error {
  constructor(what = '') { super(`Changed meanwhile: ${what}`); }
}

export type Kind = 'note' | 'folder' | 'file';

/** What is inside the encryption, without the text of a note. Fields this version does not know are kept as they are. */
export interface Meta {
  kind: Kind;
  name: string;
  folder: string | null;
  edited?: number;
  created?: number;
  modified?: number;
  mime?: string;
  size?: number;
  blob?: number | null;
  key?: string;
  chunks?: number;
  /** SHA-256 of a file. Files added on the website do not have one. */
  hash?: string;
  /** The file this one is a newer version of. */
  replaces?: string;
  [other: string]: unknown;
}

/** The newest version on the server that this device knows of. */
export interface Remote {
  id: string;
  rev: number;
  trashedAt: number | null;
  meta: Meta;
  /** Of the note's text, or of the file once it is known. */
  hash: string | null;
}

/** What this device and the server last had in common. */
export interface Base {
  id: string;
  kind: Kind;
  /** Where it is on this device. Empty when it is known to be gone. */
  path: string;
  name: string;
  folder: string | null;
  hash: string;
  /** Tells versions on the server apart: the hash of a note, the storage number of a file. */
  content: string;
  /** Lets an unchanged file be recognized without reading it. -1 means: read it. */
  mtime: number;
  size: number;
  /** Hash of a version whose writing has begun. If it was cut short, what is on the disk is not the user's work. */
  writing?: string;
}

export interface Sealed { id: string; rev: number; data: string }

export interface StateChange {
  cursor?: number;
  remotes?: Remote[];
  goneRemotes?: string[];
  bases?: Base[];
  goneBases?: string[];
  sealed?: Sealed[];
}

/** Remembers all of this between starts. Must stay on this device: with another device's record, its missing files would look deleted. */
export interface Store {
  load(): Promise<{ cursor: number; remotes: Remote[]; bases: Base[] }>;
  commit(change: StateChange): Promise<void>;
  /** The encrypted item as it came from the server, if it is still kept. */
  sealed(id: string): Promise<Sealed | undefined>;
  clear(): Promise<void>;
}

export interface Server {
  changes(since: number): Promise<ChangesResponse>;
  save(ops: ItemOp[]): Promise<ItemResult[]>;
  /** Reserves room for a file of this size. The server says how large its pieces must be. */
  createBlob(size: number): Promise<{ blob: number; pieceBytes?: number }>;
  putChunk(blob: number, index: number, data: Uint8Array<ArrayBuffer>): Promise<void>;
  completeBlob(blob: number): Promise<unknown>;
  getChunk(blob: number, index: number): Promise<Uint8Array<ArrayBuffer>>;
}

/** Something in Flint's Trash. The size of a note is not known, so it is 0. */
export interface Trashed { id: string; kind: Kind; size: number }

/** Asked before many files are removed at once. */
export interface Question { side: 'server' | 'device'; count: number; examples: string[] }

/** Something on the server that cannot be read any more, and that no device has repaired so far. */
export interface Damage {
  id: string;
  path: string;
  kind: Kind;
  /** Not even its name can be read. */
  unknown: boolean;
  /** When the copy on this device was last changed, or null if there is none. */
  mine: number | null;
  /** The other devices had their time to repair it, so the person may be asked. */
  ask: boolean;
}
