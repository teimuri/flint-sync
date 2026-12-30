/** Draws a short text as a QR code (versions 1 to 6, error correction L). Written out here so that the plugin needs no other package for it. */
const DATA = [0, 19, 34, 55, 80, 108, 136];
const FIX = [0, 7, 10, 15, 20, 26, 18];
/** Version 6 is split into two blocks. */
const BLOCKS = [0, 1, 1, 1, 1, 1, 2];

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = x; LOG[x] = i; x = x << 1 ^ (x & 128 ? 0x11d : 0); }
const times = (a: number, b: number) => (a && b ? EXP[LOG[a]! + LOG[b]!]! : 0);

function correction(data: number[], count: number): number[] {
  let poly = [1];
  for (let i = 0; i < count; i++) { const next = new Array<number>(poly.length + 1).fill(0); poly.forEach((c, j) => { next[j]! ^= c; next[j + 1]! ^= times(c, EXP[i]!); }); poly = next; }
  const rest = [...data, ...new Array<number>(count).fill(0)];
  for (let i = 0; i < data.length; i++) { const lead = rest[i]!; for (let j = 0; j < poly.length; j++) rest[i + j]! ^= times(poly[j]!, lead); }
  return rest.slice(data.length);
}

/** The dark squares, row by row. */
export function qrCode(text: string): boolean[][] {
  const bytes = [...new TextEncoder().encode(text)];
  const version = DATA.findIndex((room, v) => v > 0 && bytes.length + 2 <= room);
  if (version < 0) throw new Error('This is too long for a QR code.');
  const size = 17 + version * 4;

  const bits: number[] = [];
  const add = (value: number, count: number) => { for (let i = count - 1; i >= 0; i--) bits.push(value >> i & 1); };
  add(4, 4); add(bytes.length, 8); for (const b of bytes) add(b, 8);
  const room = DATA[version]!;
  add(0, Math.min(4, room * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const words: number[] = [];
  for (let i = 0; i < bits.length; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let i = 0; words.length < room; i++) words.push(i % 2 ? 17 : 236);
  const each = room / BLOCKS[version]!;
  const blocks = Array.from({ length: BLOCKS[version]! }, (_, i) => words.slice(i * each, (i + 1) * each));
  const fixes = blocks.map((b) => correction(b, FIX[version]!));
  const all: number[] = [];
  for (const group of [blocks, fixes]) for (let i = 0; i < group[0]!.length; i++) for (const b of group) all.push(b[i]!);

  const grid = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (r: number, c: number, dark: boolean) => { if (r >= 0 && c >= 0 && r < size && c < size) { grid[r]![c] = dark; fixed[r]![c] = true; } };
  const square = (r: number, c: number, reach: number) => { for (let y = -reach; y <= reach; y++) for (let x = -reach; x <= reach; x++) { const d = Math.max(Math.abs(x), Math.abs(y)); set(r + y, c + x, reach === 4 ? d !== 2 && d !== 4 : d !== 1); } };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  square(3, 3, 4); square(3, size - 4, 4); square(size - 4, 3, 4);
  if (version > 1) square(size - 7, size - 7, 2);
  const format = (mask: number) => {
    const value = 1 << 3 | mask;
    let rest = value << 10;
    for (let i = 14; i >= 10; i--) if (rest >> i & 1) rest ^= 0x537 << i - 10;
    const code = (value << 10 | rest) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const dark = (code >> i & 1) === 1;
      if (i < 6) set(i, 8, dark); else if (i < 8) set(i + 1, 8, dark); else set(size - 15 + i, 8, dark);
      if (i < 8) set(8, size - 1 - i, dark); else if (i === 8) set(8, 7, dark); else set(8, 14 - i, dark);
    }
    set(size - 8, 8, true);
  };
  format(0);

  let at = 0;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i++) {
      const up = (right + 1 & 2) === 0;
      const r = up ? size - 1 - i : i;
      for (const c of [right, right - 1]) if (!fixed[r]![c]) { grid[r]![c] = ((all[at >> 3] ?? 0) >> 7 - (at & 7) & 1) === 1; at++; }
    }
  }

  const MASKS: ((r: number, c: number) => boolean)[] = [(r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (_, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0, (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2 === 0, (r, c) => r * c % 2 + r * c % 3 === 0, (r, c) => (r * c % 2 + r * c % 3) % 2 === 0, (r, c) => ((r + c) % 2 + r * c % 3) % 2 === 0];
  const flip = (mask: number) => { for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!fixed[r]![c] && MASKS[mask]!(r, c)) grid[r]![c] = !grid[r]![c]; };
  /** Counts what is hard to read for a camera. */
  const cost = () => {
    let sum = 0; let dark = 0;
    for (const get of [(a: number, b: number) => grid[a]![b]!, (a: number, b: number) => grid[b]![a]!]) for (let a = 0; a < size; a++) {
      const line = Array.from({ length: size }, (_, b) => (get(a, b) ? '1' : '0')).join('');
      for (const run of line.match(/0{5,}|1{5,}/g) ?? []) sum += run.length - 2;
      for (let b = 0; b + 11 <= size; b++) { const part = line.slice(b, b + 11); if (part === '10111010000' || part === '00001011101') sum += 40; }
    }
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) { const v = grid[r]![c]; if (v) dark++; if (r && c && v === grid[r - 1]![c] && v === grid[r]![c - 1] && v === grid[r - 1]![c - 1]) sum += 3; }
    return sum + Math.floor(Math.abs(dark / size / size * 20 - 10)) * 10;
  };
  let [best, least] = [0, Infinity];
  for (let m = 0; m < 8; m++) { format(m); flip(m); const now = cost(); if (now < least) [best, least] = [m, now]; flip(m); }
  format(best); flip(best);
  return grid;
}

/** Black on white in every theme, because cameras expect that. */
export function drawQr(el: HTMLElement, text: string): void {
  const grid = qrCode(text);
  const doc = el.ownerDocument;
  const side = grid.length + 8;
  const make = (name: string, attributes: Record<string, string>) => { const e = doc.createElementNS('http://www.w3.org/2000/svg', name); for (const [k, v] of Object.entries(attributes)) e.setAttribute(k, v); return e; };
  const svg = make('svg', { viewBox: `0 0 ${side} ${side}`, width: '200', height: '200', role: 'img', 'aria-label': 'QR code with the address', 'shape-rendering': 'crispEdges' });
  svg.append(make('rect', { width: String(side), height: String(side), fill: '#fff' }), make('path', { fill: '#000', d: grid.flatMap((row, r) => row.map((dark, c) => (dark ? `M${c + 4} ${r + 4}h1v1h-1z` : ''))).join('') }));
  el.append(svg);
}
