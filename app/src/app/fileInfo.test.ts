import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { applyTemplate, embedInfo, emptyInfo, parseXmp, rawXmpInfo, readInfo, xmpPacket, type FileInfo } from './fileInfo.ts';

const INFO: FileInfo = {
  title: 'Sunset & <Sea>', author: 'Ann "B" Muster', description: 'Line 1\nLine 2', keywords: ['beach', 'evening sky'],
  copyright: '© 2026 Ann', copyright_url: 'https://example.com/?a=1&b=2',
};

// A 1x1 RGBA PNG built with node's zlib, independent of the code under test.
function png() {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from([0, 1, 2, 3, 4]))), chunk('IEND', Buffer.alloc(0))]));
}

// Every PNG chunk as [type, data], checking each CRC with node's zlib.
function chunks(b: Uint8Array) {
  const out: [string, Buffer][] = [];
  const buf = Buffer.from(b);
  for (let o = 8; o < buf.length;) {
    const n = buf.readUInt32BE(o), type = buf.toString('latin1', o + 4, o + 8);
    assert.equal(buf.readUInt32BE(o + 8 + n), crc32(buf.subarray(o + 4, o + 8 + n)), `${type} CRC`);
    out.push([type, buf.subarray(o + 8, o + 8 + n)]);
    o += 12 + n;
  }
  return out;
}

test('XMP packet round-trips every field, escaped', () => {
  const x = xmpPacket(INFO);
  assert.ok(x.startsWith('<?xpacket begin='));
  assert.ok(!x.includes('<Sea>'), 'markup is escaped');
  assert.deepEqual(parseXmp(x), INFO);
});

test('XMP round-trips IPTC fields (text, bag, alternative, contact struct) and Camera Data; namespaces only when used', () => {
  const i: FileInfo = {
    ...INFO,
    extra: { 'Iptc4xmpCore:CiAdrCity': 'Graz', 'Iptc4xmpCore:CiEmailWork': 'a@b.example', 'Iptc4xmpCore:SubjectCode': '04000000; 11000000', 'photoshop:Headline': 'Hi & <you>', 'xmpRights:UsageTerms': 'No reuse' },
    camera: { DateTimeOriginal: '2026:01:02 10:11:12', FNumber: '28/10', GPSLatitude: '48,8.5N', ISOSpeedRatings: '400', Make: 'Canon' },
  };
  const x = xmpPacket(i);
  assert.match(x, /<Iptc4xmpCore:CreatorContactInfo rdf:parseType="Resource">\s*<Iptc4xmpCore:CiAdrCity>Graz</);
  assert.match(x, /<exif:DateTimeOriginal>2026-01-02T10:11:12<\/exif:DateTimeOriginal>/);
  assert.match(x, /<exif:ISOSpeedRatings><rdf:Seq><rdf:li>400<\/rdf:li><\/rdf:Seq>/);
  assert.match(x, /xmlns:tiff=/);
  assert.deepEqual(parseXmp(x), i);
  assert.doesNotMatch(xmpPacket(INFO), /xmlns:(photoshop|tiff|exif|Iptc4xmpCore)=/);
});

test('XMP written by other tools: attribute form, language alternatives, several creators', () => {
  const x = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmpRights="http://ns.adobe.com/xap/1.0/rights/"
      xmpRights:WebStatement="https://a.example/&#x41;">
      <dc:title><rdf:Alt><rdf:li xml:lang="de">Titel</rdf:li><rdf:li xml:lang="x-default">Title &amp; co</rdf:li></rdf:Alt></dc:title>
      <dc:creator><rdf:Seq><rdf:li>Ann</rdf:li><rdf:li>Bob</rdf:li></rdf:Seq></dc:creator>
      <dc:subject><rdf:Bag/></dc:subject>
    </rdf:Description></rdf:RDF></x:xmpmeta>`;
  assert.deepEqual(parseXmp(x), { title: 'Title & co', author: 'Ann; Bob', description: '', keywords: [], copyright: '', copyright_url: 'https://a.example/A' });
  assert.equal(parseXmp('<x:xmpmeta/>'), null, 'no fields');
});

test('Templates: clear and replace, replace matching, append matching; Camera Data always kept from the document', () => {
  const cur: FileInfo = {
    ...INFO, keywords: ['beach'], extra: { 'photoshop:City': 'Graz', 'Iptc4xmpCore:Scene': '011100' }, camera: { Make: 'Canon' },
  };
  const tpl: FileInfo = {
    title: '', author: 'Studio B', description: '', keywords: ['beach', 'travel'], copyright: '© Studio B', copyright_url: '',
    extra: { 'photoshop:Credit': 'Studio B', 'photoshop:City': 'Wien', 'Iptc4xmpCore:Scene': '011100; 011200' }, camera: { Make: 'Nikon' },
  };
  assert.deepEqual(applyTemplate(cur, tpl, 'clear'), {
    title: '', author: 'Studio B', description: '', keywords: ['beach', 'travel'], copyright: '© Studio B', copyright_url: '',
    extra: { 'Iptc4xmpCore:Scene': '011100; 011200', 'photoshop:City': 'Wien', 'photoshop:Credit': 'Studio B' }, camera: { Make: 'Canon' },
  });
  assert.deepEqual(applyTemplate(cur, tpl, 'replace'), {
    ...cur, author: 'Studio B', keywords: ['beach', 'travel'], copyright: '© Studio B',
    extra: { 'Iptc4xmpCore:Scene': '011100; 011200', 'photoshop:City': 'Wien', 'photoshop:Credit': 'Studio B' },
  });
  // Append keeps every filled single value and adds the template's new list items.
  assert.deepEqual(applyTemplate(cur, tpl, 'append'), {
    ...cur, keywords: ['beach', 'travel'],
    extra: { 'Iptc4xmpCore:Scene': '011100; 011200', 'photoshop:City': 'Graz', 'photoshop:Credit': 'Studio B' },
  });
});

test('Raw XMP: an edited packet is read back, Camera Data outside XMP is kept, malformed XML is refused', () => {
  const cur: FileInfo = { ...INFO, camera: { Make: 'Canon', Flash: '16' } };
  const edited = xmpPacket(cur).replace('Sunset &amp; &lt;Sea&gt;', 'Dawn').replace(/\s*<tiff:Make>Canon<\/tiff:Make>/, '');
  assert.deepEqual(rawXmpInfo(edited, cur), { ...INFO, title: 'Dawn', camera: { Flash: '16' } });
  assert.deepEqual(rawXmpInfo('', cur), { ...INFO, title: '', author: '', description: '', keywords: [], copyright: '', copyright_url: '', camera: { Flash: '16' } }, 'an empty packet clears the fields');
  assert.equal(rawXmpInfo(edited.replace('</dc:title>', ''), cur), null, 'unbalanced tags');
  assert.equal(rawXmpInfo('<rdf:RDF><a></b></rdf:RDF>', cur), null, 'mismatched tags');
  assert.equal(rawXmpInfo('just text', cur), null, 'no RDF');
  assert.equal(rawXmpInfo('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="r"/></x:xmpmeta>', cur)?.title, '', 'an empty RDF is valid');
});

test('PNG: iTXt XML:com.adobe.xmp after IHDR, replaced on a second embed, read back', async () => {
  const once = embedInfo(png(), 'image/png', { ...INFO, title: 'old' });
  const b = embedInfo(once, 'image/png', INFO);
  const c = chunks(b);
  assert.deepEqual(c.map(x => x[0]), ['IHDR', 'iTXt', 'IDAT', 'IEND']);
  const t = c[1][1];
  assert.equal(t.toString('latin1', 0, 18), 'XML:com.adobe.xmp\0');
  assert.deepEqual([...t.subarray(18, 22)], [0, 0, 0, 0], 'uncompressed, no language or translated keyword');
  assert.deepEqual(parseXmp(t.subarray(22).toString('utf8')), INFO);
  assert.deepEqual(await readInfo(b), INFO);
  assert.equal(await readInfo(png()), null);
});

test('JPEG: one APP1 XMP segment after APP0, old one replaced, scan data kept', async () => {
  const app0 = [0xff, 0xe0, 0, 4, 1, 2];
  const dqt = [0xff, 0xdb, 0, 3, 7];
  const jpg = Uint8Array.from([0xff, 0xd8, ...app0, ...dqt, 0xff, 0xda, 0, 2, 9, 9, 9, 0xff, 0xd9]);
  const b = embedInfo(embedInfo(jpg, 'image/jpeg', { ...INFO, author: 'x' }), 'image/jpeg', INFO);
  const buf = Buffer.from(b);
  const segs: [number, Buffer][] = [];
  let o = 2;
  while (buf[o] === 0xff && buf[o + 1] !== 0xda) { const n = buf.readUInt16BE(o + 2); segs.push([buf[o + 1], buf.subarray(o + 4, o + 2 + n)]); o += 2 + n; }
  assert.deepEqual(segs.map(s => s[0]), [0xe0, 0xe1, 0xdb]);
  const ns = 'http://ns.adobe.com/xap/1.0/\0';
  assert.equal(segs[1][1].toString('latin1', 0, ns.length), ns);
  assert.deepEqual(parseXmp(segs[1][1].subarray(ns.length).toString('utf8')), INFO);
  assert.deepEqual([...buf.subarray(o)], [0xff, 0xda, 0, 2, 9, 9, 9, 0xff, 0xd9]);
  assert.deepEqual(await readInfo(b), INFO);
});

test('PSD: image resource 1060 holds the XMP, other resources and the rest kept', async () => {
  const res = (id: number, data: number[]) => [0x38, 0x42, 0x49, 0x4d, id >> 8, id & 255, 0, 0, 0, 0, 0, data.length, ...data, ...(data.length & 1 ? [0] : [])];
  const blocks = [...res(1005, [1, 2, 3]), ...res(1060, [60, 120])];
  const head = [...Buffer.from('8BPS'), 0, 1, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 1, 0, 0, 0, 1, 0, 8, 0, 3];
  const psd = Uint8Array.from([...head, 0, 0, 0, 0, 0, 0, 0, blocks.length, ...blocks, 0xaa, 0xbb]);
  const b = Buffer.from(embedInfo(psd, 'image/vnd.adobe.photoshop', INFO));
  const len = b.readUInt32BE(30);
  const ids: number[] = [];
  let xmp = '';
  for (let o = 34; o < 34 + len;) {
    assert.equal(b.toString('latin1', o, o + 4), '8BIM');
    const id = b.readUInt16BE(o + 4), n = b.readUInt32BE(o + 8);
    ids.push(id);
    if (id === 1060) xmp = b.toString('utf8', o + 12, o + 12 + n);
    o += 12 + n + (n & 1);
  }
  assert.deepEqual(ids, [1005, 1060]);
  assert.deepEqual(parseXmp(xmp), INFO);
  assert.deepEqual([...b.subarray(34 + len)], [0xaa, 0xbb]);
  assert.deepEqual(await readInfo(b), INFO);
});

test('WebP: an XMP chunk after the image data, the VP8X XMP flag set, an old packet replaced', async () => {
  const riff = (chunks: [string, number[]][]) => {
    const body = [...Buffer.from('WEBP')];
    for (const [t, d] of chunks) body.push(...Buffer.from(t), d.length & 255, d.length >> 8, 0, 0, ...d, ...(d.length & 1 ? [0] : []));
    return Uint8Array.from([...Buffer.from('RIFF'), body.length & 255, body.length >> 8, 0, 0, ...body]);
  };
  const list = (b: Buffer) => {
    const out: string[] = [];
    for (let o = 12; o + 8 <= b.length;) { const n = b.readUInt32LE(o + 4); out.push(b.toString('latin1', o, o + 4)); o += 8 + n + (n & 1); }
    return out;
  };
  // Lossy 640 x 480: frame tag, start code 9d 01 2a, 14-bit width and height.
  const simple = riff([['VP8 ', [0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01, 9]]]);
  const a = Buffer.from(embedInfo(simple, 'image/webp', INFO));
  assert.deepEqual(list(a), ['VP8X', 'VP8 ', 'XMP ']);
  assert.deepEqual([...a.subarray(20, 30)], [0x04, 0, 0, 0, 127, 2, 0, 223, 1, 0]);
  assert.equal(a.readUInt32LE(4), a.length - 8);
  assert.deepEqual(await readInfo(a), INFO);
  const ext = riff([['VP8X', [0x20, 0, 0, 0, 9, 0, 0, 9, 0, 0]], ['ICCP', [1, 2]], ['VP8 ', [6, 6]], ['XMP ', [...Buffer.from('<x/>')]]]);
  const b = Buffer.from(embedInfo(ext, 'image/webp', INFO));
  assert.deepEqual([list(b), b[20]], [['VP8X', 'ICCP', 'VP8 ', 'XMP '], 0x24]);
  assert.deepEqual(await readInfo(b), INFO);
});

const xmp = (body: string) => `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/">${body}</rdf:Description></rdf:RDF></x:xmpmeta>`;

test('parseXmp: invalid numeric character references become U+FFFD and the rest of the packet is kept', () => {
  const r = parseXmp(xmp('<photoshop:Headline>a&#x110000;b&#xD800;c&#0;d&#99999999999;e&#x41;</photoshop:Headline><dc:rights><rdf:Alt><rdf:li xml:lang="x-default">ok</rdf:li></rdf:Alt></dc:rights>'))!;
  assert.equal(r.extra!['photoshop:Headline'], 'a\uFFFDb\uFFFDc\uFFFDd\uFFFDeA');
  assert.equal(r.copyright, 'ok');
});

test('parseXmp: values are cut by UTF-8 bytes at a character boundary to the engine limits', () => {
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  const r = parseXmp(xmp(`<photoshop:Headline>${'Ä'.repeat(40000)}</photoshop:Headline><photoshop:CaptionWriter>${'😀'.repeat(20000)}</photoshop:CaptionWriter>`
    + `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${'Ä'.repeat(40000)}</rdf:li></rdf:Alt></dc:title><dc:subject><rdf:Bag><rdf:li>${'Ä'.repeat(600)}</rdf:li></rdf:Bag></dc:subject>`))!;
  assert.equal(bytes(r.extra!['photoshop:Headline']), 65536);
  assert.equal(bytes(r.extra!['photoshop:CaptionWriter']), 65536);
  assert.ok(!r.extra!['photoshop:CaptionWriter'].includes('\uFFFD'));
  assert.equal(bytes(r.title), 65536);
  assert.equal(bytes(r.keywords[0]), 1024);
});

test('parseXmp reports a value or keyword list cut to the limits, and nothing for a packet within them', () => {
  const cuts = (x: string) => { let n = 0; parseXmp(xmp(x), () => n++); return n > 0; };
  const bag = (n: number) => `<dc:subject><rdf:Bag>${Array.from({ length: n }, (_, i) => `<rdf:li>k${i}</rdf:li>`).join('')}</rdf:Bag></dc:subject>`;
  assert.equal(cuts(bag(1000)), false);
  assert.equal(cuts(bag(1001)), true);
  assert.equal(parseXmp(xmp(bag(1001)))!.keywords.length, 1000);
  assert.equal(cuts(`<photoshop:Headline>${'a'.repeat(65536)}</photoshop:Headline>`), false);
  assert.equal(cuts(`<photoshop:Headline>${'a'.repeat(65537)}</photoshop:Headline>`), true);
  assert.equal(cuts(`<dc:subject><rdf:Bag><rdf:li>${'a'.repeat(1025)}</rdf:li></rdf:Bag></dc:subject>`), true);
});

test('rawXmpInfo reports a cut once, and nothing for a packet within the limits', () => {
  const big = xmpPacket({ ...INFO, keywords: Array.from({ length: 1001 }, (_, n) => `k${n}`) });
  let cuts = 0;
  assert.equal(rawXmpInfo(big, { ...INFO }, () => { cuts++; })?.keywords.length, 1000);
  assert.equal(cuts, 1);
  rawXmpInfo(xmpPacket(INFO), { ...INFO }, () => { cuts++; });
  assert.equal(cuts, 1);
});

const FOREIGN = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
    xmp:CreatorTool="Camera 1.0" xmpMM:DocumentID="xmp.did:42">
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">T</rdf:li></rdf:Alt></dc:title>
   <xmpMM:History><rdf:Seq><rdf:li stEvt:action="created" stEvt:when="2026-01-02"/></rdf:Seq></xmpMM:History>
  </rdf:Description></rdf:RDF></x:xmpmeta>`;

test('XMP: properties outside the File Info fields are kept with their namespaces and written back', () => {
  const i = parseXmp(FOREIGN)!;
  assert.equal(i.title, 'T');
  assert.match(i.rest!, /<xmp:CreatorTool xmlns:xmp="http:\/\/ns.adobe.com\/xap\/1.0\/">Camera 1.0<\/xmp:CreatorTool>/);
  assert.match(i.rest!, /<xmpMM:DocumentID xmlns:xmpMM="[^"]+">xmp.did:42<\/xmpMM:DocumentID>/);
  assert.match(i.rest!, /<xmpMM:History xmlns:xmpMM="http:\/\/ns.adobe.com\/xap\/1.0\/mm\/" xmlns:stEvt="[^"]+"><rdf:Seq><rdf:li stEvt:action="created"/);
  assert.doesNotMatch(i.rest!, /dc:title/);
  const x = xmpPacket(i);
  assert.ok(x.includes(i.rest!), 'Raw Data shows them');
  assert.deepEqual(parseXmp(x), i, 'stable over a second open and save');
  assert.equal(rawXmpInfo(x.replace('Camera 1.0', 'Cam 2'), i)!.rest, i.rest!.replace('Camera 1.0', 'Cam 2'), 'edited in Raw Data');
  assert.deepEqual(parseXmp(xmp('<photoshop:ColorMode>3</photoshop:ColorMode>')), { ...emptyInfo(), rest: '<photoshop:ColorMode xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/">3</photoshop:ColorMode>' }, 'a packet with only unknown properties');
});

test('PNG: a zlib-compressed iTXt XMP packet is read', async () => {
  const x = Buffer.from(xmpPacket(INFO), 'utf8');
  const data = Buffer.concat([Buffer.from('XML:com.adobe.xmp ', 'latin1'), Buffer.from([1, 0, 0, 0]), deflateSync(x)]);
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from('iTXt', 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  const p = png();
  const b = new Uint8Array(Buffer.concat([p.subarray(0, 33), len, td, crc, p.subarray(33)]));
  assert.deepEqual(await readInfo(b), INFO);
});
