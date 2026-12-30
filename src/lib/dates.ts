/** Date formatting with the tokens Obsidian users know from Moment.js. */
const pad = (n: number, width = 2) => String(n).padStart(width, '0');

function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  return Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
}

function ordinal(n: number): string {
  const tens = n % 100;
  return n + (tens > 10 && tens < 14 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'));
}

export function formatDate(d: Date, format: string): string {
  const name = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en', opts).format(d);
  const tokens: Record<string, () => string> = {
    YYYY: () => pad(d.getFullYear(), 4), YY: () => pad(d.getFullYear() % 100),
    MMMM: () => name({ month: 'long' }), MMM: () => name({ month: 'short' }), MM: () => pad(d.getMonth() + 1), M: () => String(d.getMonth() + 1),
    DD: () => pad(d.getDate()), Do: () => ordinal(d.getDate()), D: () => String(d.getDate()),
    dddd: () => name({ weekday: 'long' }), ddd: () => name({ weekday: 'short' }), d: () => String(d.getDay()),
    HH: () => pad(d.getHours()), H: () => String(d.getHours()), hh: () => pad(d.getHours() % 12 || 12), h: () => String(d.getHours() % 12 || 12),
    mm: () => pad(d.getMinutes()), m: () => String(d.getMinutes()), ss: () => pad(d.getSeconds()), s: () => String(d.getSeconds()),
    A: () => (d.getHours() < 12 ? 'AM' : 'PM'), a: () => (d.getHours() < 12 ? 'am' : 'pm'),
    WW: () => pad(isoWeek(d)), W: () => String(isoWeek(d)),
  };
  return format.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|Do|D|dddd|ddd|d|HH|H|hh|h|mm|m|ss|s|A|a|WW|W/g, (m, literal?: string) => literal ?? tokens[m]!());
}

export function relativeTime(ms: number, now = Date.now()): string {
  const s = Math.round((ms - now) / 1000);
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  for (const [unit, size] of [['year', 31_536_000], ['month', 2_592_000], ['day', 86_400], ['hour', 3600], ['minute', 60]] as const) {
    if (Math.abs(s) >= size) return rtf.format(Math.round(s / size), unit);
  }
  return 'just now';
}

export function formatBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n;
  let i = -1;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}
