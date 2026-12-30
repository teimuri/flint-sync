/** Rules for names and places, the same as in Flint's own vault index. */
import type { Kind, Meta, Remote } from './types';

const keys = new Map<string, string>();
/** Two paths with the same key are the same place on a Mac or a phone, where capitals do not matter. */
export function keyOf(path: string): string {
  let key = keys.get(path);
  if (key === undefined) {
    if (keys.size > 50_000) keys.clear();
    keys.set(path, (key = path.normalize('NFC').toLowerCase()));
  }
  return key;
}

export const join = (folder: string, name: string): string => (folder ? `${folder}/${name}` : name);
export const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const baseOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
export const isHidden = (path: string): boolean => /(^|\/)\./.test(path);
/** A name that cannot lead anywhere else on the disk. */
export const isSafeName = (name: string): boolean => name.length > 0 && !name.startsWith('.') && !/[/\\\u0000-\u001f]/.test(name);

export const kindOf = (path: string, folder: boolean): Kind => (folder ? 'folder' : path.endsWith('.md') ? 'note' : 'file');
/** Flint names notes without the ending. */
export const nameOf = (path: string, kind: Kind): string => (kind === 'note' ? baseOf(path).slice(0, -3) : baseOf(path)).normalize('NFC');
export const fileName = (meta: Pick<Meta, 'kind' | 'name'>): string => (meta.kind === 'note' ? `${meta.name}.md` : meta.name);

/** The name with a number, the way Flint does it: "Plan 1", "photo 1.png". */
export function numbered(name: string, kind: Kind, n: number): string {
  const dot = kind === 'file' ? name.lastIndexOf('.') : -1;
  return dot > 0 ? `${name.slice(0, dot)} ${n}${name.slice(dot)}` : `${name} ${n}`;
}

export interface Placed { id: string; kind: Kind; name: string; folder: string | null }

/** Where things really are: at the top level when their folder is missing, in the Trash, or part of a loop. */
export function parentsOf(items: ReadonlyMap<string, Placed>): Map<string, string | null> {
  const parents = new Map<string, string | null>();
  for (const e of items.values()) {
    let ok = e.folder !== null && items.get(e.folder)?.kind === 'folder';
    if (ok && e.kind === 'folder') {
      const seen = new Set([e.id]);
      for (let f: string | null = e.folder; f; f = items.get(f)?.folder ?? null) {
        if (seen.has(f)) { ok = false; break; }
        seen.add(f);
      }
    }
    parents.set(e.id, ok ? e.folder : null);
  }
  return parents;
}

export function pathsOf(items: ReadonlyMap<string, Placed>, parents: ReadonlyMap<string, string | null>): Map<string, string> {
  const paths = new Map<string, string>();
  const pathOf = (e: Placed): string => {
    let path = paths.get(e.id);
    if (path === undefined) {
      const parent = parents.get(e.id);
      paths.set(e.id, (path = join(parent ? pathOf(items.get(parent)!) : '', fileName(e))));
    }
    return path;
  };
  for (const e of items.values()) pathOf(e);
  return paths;
}

export const depth = (path: string): number => path.split('/').length;
export const editedAt = (r: Remote): number => Math.max(r.meta.edited ?? 0, (r.meta.kind === 'note' ? r.meta.modified : r.meta.created) ?? 0);

const MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', pdf: 'application/pdf',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', txt: 'text/plain', csv: 'text/csv', json: 'application/json',
};
/** The same types as in Flint's attachments.ts, which cannot be loaded outside the website. */
export const mimeFor = (name: string): string => MIME[/\.([a-z\d]{1,8})$/i.exec(name)?.[1]!.toLowerCase() ?? ''] ?? 'application/octet-stream';
