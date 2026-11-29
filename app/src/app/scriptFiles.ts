// Text file writes for ExtendScript File objects and UXP file entries: the bytes of a text in a script encoding,
// and the page request that writes them (scripting.ts `writeFile`).
import type { ScriptHost } from './scriptDom.ts';

// `text` in an ExtendScript encoding name: UTF-8 (default), UTF-16 (big-endian with a byte order mark, or
// UTF-16LE/BE without one); any other name (BINARY, ASCII, ISO-8859-1, CP1252, ...) writes one byte per character, `?`
// for characters above U+00FF.
export function encodeText(text: string, encoding = 'UTF-8'): Uint8Array {
  const e = String(encoding).trim().toUpperCase().replace(/_/g, '-');
  if (e === 'UTF-8' || e === 'UTF8' || e === 'TEXT') return new TextEncoder().encode(text);
  if (e.startsWith('UTF-16') || e === 'UCS-2' || e === 'UNICODE') {
    const le = e.endsWith('LE'), bom = !le && !e.endsWith('BE');
    const units = (bom ? '﻿' : '') + text, out = new Uint8Array(units.length * 2), v = new DataView(out.buffer);
    for (let i = 0; i < units.length; i++) v.setUint16(i * 2, units.charCodeAt(i), le);
    return out;
  }
  return Uint8Array.from([...text], c => { const n = c.codePointAt(0)!; return n > 255 ? 63 : n; });
}

export interface WriteTarget { token?: string | null; dir?: string | null; name: string }
export interface Written { token?: string; name: string }

// Writes `bytes` to a picked file (`token`), a new file in a picked folder (`dir`), or through the save picker
// (a download without one). Null when the user cancelled the picker.
export function writeBytes(host: ScriptHost, t: WriteTarget, bytes: Uint8Array): Written | null {
  return host.request('writeFile', null, [t.token ?? null, t.dir ?? null, t.name, bytes]) as Written | null;
}
