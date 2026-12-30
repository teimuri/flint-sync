/** Works out what takes up space. Knows nothing about Obsidian, so all of it can be tested without it. */
export interface Item { path: string; size: number; mtime: number }
export interface Share { name: string; size: number; count: number }

const KINDS: [string, RegExp][] = [
  ['Notes', /^(md|canvas|base)$/],
  ['Images', /^(png|jpe?g|gif|webp|avif|bmp|svg|heic|heif|tiff?|ico)$/],
  ['PDFs', /^pdf$/],
  ['Audio and video', /^(mp3|wav|m4a|ogg|oga|opus|flac|3gp|aac|mp4|webm|ogv|mov|mkv|avi|m4v)$/],
];
/** Files that can mention others. They are read in the search for unused files, and never count as unused themselves. */
export const MENTIONS = /^(md|canvas|base|txt|html?|css|js|ts|json|csv|ya?ml|xml|svg|tex|bib)$/;

const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
export function endingOf(path: string): string { const name = baseOf(path); const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''; }
export const sum = (list: { size: number }[]): number => list.reduce((n, f) => n + f.size, 0);

function shares(items: Item[], nameOf: (item: Item) => string): Share[] {
  const all = new Map<string, Share>();
  for (const item of items) {
    const name = nameOf(item);
    const s = all.get(name) ?? { name, size: 0, count: 0 };
    s.size += item.size; s.count++;
    all.set(name, s);
  }
  return [...all.values()].sort((a, b) => b.size - a.size || (a.name < b.name ? -1 : 1));
}
export const byKind = (items: Item[]): Share[] => shares(items, (i) => KINDS.find(([, is]) => is.test(endingOf(i.path)))?.[0] ?? 'Other files');

/** What is directly in a folder: its folders, whose names end with "/", and all files next to them as one, with an empty name. */
export function inFolder(items: Item[], folder: string): Share[] {
  const start = folder ? `${folder}/` : '';
  return shares(items.filter((i) => i.path.startsWith(start)), (i) => { const rest = i.path.slice(start.length); const cut = rest.indexOf('/'); return cut < 0 ? '' : rest.slice(0, cut + 1); });
}

export const largest = (items: Item[], count: number): Item[] => [...items].sort((a, b) => b.size - a.size).slice(0, count);

/** Files with exactly the same content, the ones that waste most first. Notes are left out, because equal ones are small and often meant. */
export function duplicates(items: (Item & { hash: string | null })[]): { size: number; wasted: number; paths: string[] }[] {
  const all = new Map<string, Item[]>();
  for (const i of items) if (i.hash && i.size && !MENTIONS.test(endingOf(i.path))) all.set(i.hash, [...(all.get(i.hash) ?? []), i]);
  return [...all.values()].filter((g) => g.length > 1).map((g) => ({ size: g[0]!.size, wasted: g[0]!.size * (g.length - 1), paths: g.map((i) => i.path).sort() })).sort((a, b) => b.wasted - a.wasted);
}

const plain = (text: string) => text.normalize('NFC').toLowerCase();
const TAIL = 5;

/**
 * Finds files that no text mentions. In doubt a file counts as used: it is enough that its name appears anywhere,
 * in whatever form, and of two files with the same name both are used.
 */
export class Unused {
  private readonly open = new Map<string, Item[]>();
  /** Names by their last letters, so that a text is gone through once and not once for every file. */
  private readonly tails = new Map<string, Set<string>>();
  private readonly endings: RegExp | null;

  /** `linked` says whether Obsidian itself knows of a link. */
  constructor(items: Item[], linked: (path: string) => boolean) {
    const endings = new Set<string>();
    const used = new Set(items.filter((i) => linked(i.path)).map((i) => plain(baseOf(i.path))));
    for (const i of items) {
      const [name, ending] = [plain(baseOf(i.path)), plain(endingOf(i.path))];
      if (!ending || MENTIONS.test(ending) || name.length < TAIL || used.has(name)) continue;
      this.open.set(name, [...(this.open.get(name) ?? []), i]);
      const tail = name.slice(-TAIL);
      this.tails.set(tail, (this.tails.get(tail) ?? new Set()).add(name));
      endings.add(ending);
    }
    this.endings = endings.size ? new RegExp(`\\.(?:${[...endings].map((e) => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length).join('|')})`, 'gu') : null;
  }

  read(text: string): void {
    if (!this.endings || !this.open.size) return;
    const raw = plain(text);
    this.search(raw);
    // In web links and in HTML, some letters are written differently.
    if (raw.includes('%')) this.search(plain(raw.replace(/(?:%[0-9a-f]{2})+/g, (run) => { try { return decodeURIComponent(run); } catch { return run; } })));
    if (raw.includes('&')) this.search(raw.replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"'));
    if (raw.includes('\\')) this.search(raw.replace(/\\(.)/g, '$1'));
  }
  private search(text: string): void {
    for (const hit of text.matchAll(this.endings!)) {
      const end = hit.index + hit[0].length;
      const names = this.tails.get(text.slice(Math.max(0, end - TAIL), end));
      if (names) for (const name of names) if (text.startsWith(name, end - name.length)) { this.open.delete(name); names.delete(name); }
    }
  }
  get list(): Item[] { return [...this.open.values()].flat().sort((a, b) => b.size - a.size); }
}
