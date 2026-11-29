// Batch File Naming: up to six parts (document name, serial number or letter, date, extension, or typed text).
export const NAME_TOKENS = ['name', 'lname', 'NAME', 'serial1', 'serial2', 'serial3', 'serial4', 'letter', 'LETTER',
  'mmddyy', 'mmdd', 'yyyymmdd', 'yymmdd', 'yyddmm', 'ddmmyy', 'ddmm', 'ext', 'EXT'] as const;
export type NameToken = typeof NAME_TOKENS[number];
export type NamePart = { t: NameToken } | { text: string };
export const MAX_NAME_PARTS = 6;

// Bijective base 26: 1 = a, 26 = z, 27 = aa.
function letters(n: number) {
  let s = '';
  for (let x = Math.max(1, n); x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(97 + (x - 1) % 26) + s;
  return s;
}

export function batchName(parts: NamePart[], o: { name: string; serial: number; date: Date; ext: string }): string {
  const p2 = (n: number) => String(n).padStart(2, '0');
  const yy = p2(o.date.getFullYear() % 100), mm = p2(o.date.getMonth() + 1), dd = p2(o.date.getDate());
  const one = (p: NamePart): string => {
    if ('text' in p) return p.text;
    switch (p.t) {
      case 'name': return o.name;
      case 'lname': return o.name.toLowerCase();
      case 'NAME': return o.name.toUpperCase();
      case 'serial1': case 'serial2': case 'serial3': case 'serial4': return String(o.serial).padStart(+p.t.slice(6), '0');
      case 'letter': return letters(o.serial);
      case 'LETTER': return letters(o.serial).toUpperCase();
      case 'mmddyy': return mm + dd + yy;
      case 'mmdd': return mm + dd;
      case 'yyyymmdd': return o.date.getFullYear() + mm + dd;
      case 'yymmdd': return yy + mm + dd;
      case 'yyddmm': return yy + dd + mm;
      case 'ddmmyy': return dd + mm + yy;
      case 'ddmm': return dd + mm;
      case 'ext': return `.${o.ext}`;
      case 'EXT': return `.${o.ext.toUpperCase()}`;
    }
  };
  const ext = (p: NamePart) => 't' in p && (p.t === 'ext' || p.t === 'EXT');
  const used = parts.slice(0, MAX_NAME_PARTS);
  // Only an extension: the document name goes before it.
  const all = used.length && !used.every(ext) ? used : [{ t: 'name' } as NamePart, ...used];
  return all.map(one).join('').replace(/[\\/:*?"<>|]/g, '_');
}

// A name not in `used` (case-insensitive): "a.png", "a (2).png", ...; the result is added to `used`.
export function uniqueName(name: string, used: Set<string>): string {
  const dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
  let out = name;
  for (let n = 2; used.has(out.toLowerCase()); n++) out = `${stem} (${n})${ext}`;
  used.add(out.toLowerCase());
  return out;
}
