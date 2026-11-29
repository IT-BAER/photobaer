//! Canon CR3: the ISO BMFF container and the CRX codec (lossless RAW and tiled C-RAW wavelet images),
//! decoded to a Bayer mosaic that raw.rs develops, with the as-shot white balance when the file names it.

const TRUNC: &str = "the CR3 file is truncated";
const BAD: &str = "the CR3 raw data is invalid";
const CANON_UUID: [u8; 16] = [0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48];

/// The sensor mosaic after the sensor-border crop, with the 2x2 CFA colors (0 R, 1 G, 2 B).
pub(crate) struct Mosaic {
    pub w: usize,
    pub h: usize,
    pub raw: Vec<u16>,
    pub cfa: [u8; 4],
    pub orientation: u32,
    /// As-shot R, G, B gains (the smallest is 1) from the Canon ColorData.
    pub wb: Option<[f32; 3]>,
    /// A single-plane image: `raw` holds gray levels scaled to 16 bits, `cfa` is unused.
    pub mono: bool,
    /// The CMT1 (IFD0) Model, for the color matrix; empty when the file has none.
    pub model: String,
}

pub(crate) fn is_cr3(b: &[u8]) -> bool {
    b.get(4..12) == Some(b"ftypcrx ")
}

fn be(b: &[u8], o: usize, n: usize) -> Result<u64, String> {
    let s = b.get(o..o.checked_add(n).ok_or(TRUNC)?).ok_or(TRUNC)?;
    Ok(s.iter().fold(0u64, |a, v| (a << 8) | u64::from(*v)))
}

// ---- ISO BMFF ----

type Range = (usize, usize);

/// The boxes in `b[r.0..r.1]`: type and content range (after the size, type and largesize fields).
fn boxes(b: &[u8], r: Range) -> Result<Vec<([u8; 4], Range)>, String> {
    let (mut out, mut p) = (Vec::new(), r.0);
    let end = r.1.min(b.len());
    while p + 8 <= end {
        let (mut size, mut hdr) = (be(b, p, 4)?, 8u64);
        let typ: [u8; 4] = b[p + 4..p + 8].try_into().unwrap();
        if size == 1 {
            (size, hdr) = (be(b, p + 8, 8)?, 16);
        } else if size == 0 {
            size = (end - p) as u64;
        }
        if size < hdr || size > (end - p) as u64 {
            return Err(TRUNC.into());
        }
        if out.len() >= 1024 {
            return Err("the CR3 file has too many boxes".into());
        }
        out.push((typ, (p + hdr as usize, p + size as usize)));
        p += size as usize;
    }
    Ok(out)
}

fn find(b: &[u8], r: Range, tag: &[u8; 4]) -> Result<Option<Range>, String> {
    Ok(boxes(b, r)?.into_iter().find(|(t, _)| t == tag).map(|(_, r)| r))
}

fn path(b: &[u8], mut r: Range, tags: &[&[u8; 4]]) -> Result<Option<Range>, String> {
    for t in tags {
        match find(b, r, t)? {
            Some(c) => r = c,
            None => return Ok(None),
        }
    }
    Ok(Some(r))
}

/// The CRX image header from the CMP1 box.
#[derive(Clone, Debug, PartialEq)]
struct Cmp1 {
    version: u32,
    w: usize,
    h: usize,
    tw: usize,
    th: usize,
    bits: u32,
    planes: usize,
    cfa: usize,
    enc: u32,
    levels: usize,
    mdat_hdr: usize,
    median_bits: u32,
}

fn cmp1(c: &[u8]) -> Result<Cmp1, String> {
    if c.len() < 40 {
        return Err(TRUNC.into());
    }
    let u = |o: usize, n: usize| be(c, o, n).map(|v| v as usize);
    let (bits, planes, enc, levels) = (u32::from(c[24]), usize::from(c[25] >> 4), u32::from(c[26] >> 4), usize::from(c[26] & 15));
    let mut h = Cmp1 { version: u(4, 2)? as u32, w: u(8, 4)?, h: u(12, 4)?, tw: u(16, 4)?, th: u(20, 4)?, bits, planes, cfa: usize::from(c[25] & 15), enc, levels, mdat_hdr: u(28, 4)?, median_bits: bits };
    // Extended header: a separate median bit depth for the planes.
    if c[32] >> 7 == 1 && planes == 4 && c.get(56).is_some_and(|v| (v >> 6) & 1 == 1) {
        if let Some(m) = c.get(84).map(|v| u32::from(*v)).filter(|m| (1..=16).contains(m)) {
            h.median_bits = m;
        }
    }
    if !(h.version == 0x100 || h.version == 0x200) || h.mdat_hdr == 0 {
        return Err("unsupported CR3 raw header".into());
    }
    if !matches!(enc, 0 | 1 | 3) {
        return Err(format!("CR3 raw encoding {enc} is not supported"));
    }
    // Bayer images keep 9 to 14 bits (15 for the signed encoding 1); a single plane is 8-bit.
    let fits = match planes {
        4 => [h.w, h.h, h.tw, h.th].iter().all(|v| v & 1 == 0) && h.cfa <= 3 && (9..=if enc == 1 { 15 } else { 14 }).contains(&h.bits),
        1 => h.cfa == 0 && enc == 0 && h.bits == 8,
        _ => false,
    };
    if !fits || [h.w, h.h, h.tw, h.th].contains(&0) || h.tw > h.w || h.th > h.h || h.levels > 3 {
        return Err("unsupported CR3 raw header".into());
    }
    Ok(h)
}

struct Track {
    hdr: Cmp1,
    off: usize,
    size: usize,
}

// The first sample of a track: offset and size.
fn first_sample(b: &[u8], stbl: Range) -> Result<(usize, usize), String> {
    let stsz = find(b, stbl, b"stsz")?.ok_or(TRUNC)?;
    let n = be(b, stsz.0 + 4, 4)?;
    let n = if n != 0 { n } else { be(b, stsz.0 + 12, 4)? };
    let off = match find(b, stbl, b"co64")? {
        Some(r) => be(b, r.0 + 8, 8)?,
        None => be(b, find(b, stbl, b"stco")?.ok_or(TRUNC)?.0 + 8, 4)?,
    };
    Ok((usize::try_from(off).map_err(|_| TRUNC)?, usize::try_from(n).map_err(|_| TRUNC)?))
}

// The sample of the Canon timed metadata (CTMD) track.
fn ctmd(b: &[u8], trak: Range) -> Result<Option<&[u8]>, String> {
    let Some(stbl) = path(b, trak, &[b"mdia", b"minf", b"stbl"])? else { return Ok(None) };
    let Some(stsd) = find(b, stbl, b"stsd")? else { return Ok(None) };
    if find(b, (stsd.0 + 8, stsd.1), b"CTMD")?.is_none() {
        return Ok(None);
    }
    let (off, n) = first_sample(b, stbl)?;
    Ok(b.get(off..off.checked_add(n).ok_or(TRUNC)?))
}

fn track(b: &[u8], trak: Range) -> Result<Option<Track>, String> {
    let Some(stbl) = path(b, trak, &[b"mdia", b"minf", b"stbl"])? else { return Ok(None) };
    let Some(stsd) = find(b, stbl, b"stsd")? else { return Ok(None) };
    let Some(craw) = find(b, (stsd.0 + 8, stsd.1), b"CRAW")? else { return Ok(None) };
    // The CMP1 box follows the visual sample entry fields; find it by its type and a fitting size.
    let c = &b[craw.0..craw.1];
    let Some(p) = (4..c.len().saturating_sub(3)).find(|p| &c[*p..p + 4] == b"CMP1" && be(c, p - 4, 4).is_ok_and(|s| s >= 8 && s as usize <= c.len() - (p - 4))) else { return Ok(None) };
    let size = be(c, p - 4, 4)? as usize;
    let hdr = cmp1(&c[p + 4..p - 4 + size])?;
    let (off, size) = first_sample(b, stbl)?;
    Ok(Some(Track { hdr, off, size }))
}

fn rd(t: &[u8], le: bool, o: usize, n: usize) -> Option<usize> {
    let s = t.get(o..o.checked_add(n)?)?;
    Some(if le { s.iter().rev().fold(0, |a, v| (a << 8) | usize::from(*v)) } else { s.iter().fold(0, |a, v| (a << 8) | usize::from(*v)) })
}

// The IFD0 entry `tag` of TIFF type `ty` (2 ASCII, 3 SHORT) in the TIFF block `t`: byte order, count, value offset.
fn tiff_entry(t: &[u8], tag: u16, ty: usize) -> Option<(bool, usize, usize)> {
    let le = match t.get(0..2)? {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let ifd = rd(t, le, 4, 4)?;
    for i in 0..rd(t, le, ifd, 2)? {
        let e = ifd + 2 + i * 12;
        if rd(t, le, e, 2)? == usize::from(tag) && rd(t, le, e + 2, 2)? == ty {
            let n = rd(t, le, e + 4, 4)?;
            let bytes = n.checked_mul(if ty == 3 { 2 } else { 1 })?;
            return Some((le, n, if bytes <= 4 { e + 8 } else { rd(t, le, e + 8, 4)? }));
        }
    }
    None
}

// At most `max` SHORT values of `tag` in IFD0 of the TIFF block `t`.
fn tiff_shorts(t: &[u8], tag: u16, max: usize) -> Option<Vec<u16>> {
    let (le, n, o) = tiff_entry(t, tag, 3)?;
    (0..n.min(max)).map(|k| rd(t, le, o + 2 * k, 2).map(|v| v as u16)).collect()
}

// The ASCII value of `tag` in IFD0 of the TIFF block `t`, up to the first NUL.
fn tiff_ascii(t: &[u8], tag: u16) -> Option<String> {
    let (_, n, o) = tiff_entry(t, tag, 2)?;
    let s = t.get(o..o.checked_add(n)?)?;
    Some(String::from_utf8_lossy(s.split(|c| *c == 0).next()?).trim().to_string())
}

/// Decodes the largest CRX raw track of a CR3 file.
pub(crate) fn decode(b: &[u8]) -> Result<Mosaic, String> {
    if !is_cr3(b) {
        return Err("not a CR3 file".into());
    }
    let moov = find(b, (0, b.len()), b"moov")?.ok_or("the CR3 file has no movie box")?;
    let (mut cmt1, mut cmt3, mut meta) = (None, None, None);
    let mut best: Option<Track> = None;
    for (t, r) in boxes(b, moov)? {
        if &t == b"uuid" && b.get(r.0..r.0 + 16) == Some(&CANON_UUID[..]) {
            cmt1 = find(b, (r.0 + 16, r.1), b"CMT1")?.map(|r| &b[r.0..r.1]);
            cmt3 = find(b, (r.0 + 16, r.1), b"CMT3")?.map(|r| &b[r.0..r.1]);
        } else if &t == b"trak" {
            if let Some(k) = track(b, r)? {
                // Bayer tracks first, then the largest.
                let rank = |t: &Track| (t.hdr.planes == 4, t.hdr.w as u64 * t.hdr.h as u64);
                if best.as_ref().is_none_or(|x| rank(&k) > rank(x)) {
                    best = Some(k);
                }
            } else if meta.is_none() {
                meta = ctmd(b, r)?;
            }
        }
    }
    let t = best.ok_or("the CR3 file has no supported raw track")?;
    let sample = b.get(t.off..t.off.checked_add(t.size).ok_or(TRUNC)?).ok_or(TRUNC)?;
    let full = crx(&t.hdr, sample)?;
    let orientation = cmt1.and_then(|c| tiff_shorts(c, 274, 1)).and_then(|v| v.first().copied()).map_or(1, u32::from);
    let model = cmt1.and_then(|c| tiff_ascii(c, 272)).unwrap_or_default();
    if t.hdr.planes == 1 {
        let raw = full.iter().map(|v| v.saturating_mul(257)).collect();
        return Ok(Mosaic { w: t.hdr.w, h: t.hdr.h, raw, cfa: [1; 4], orientation, wb: None, mono: true, model });
    }
    let colors = cmt3.and_then(|c| tiff_shorts(c, 0x4001, 8192)).or_else(|| meta.and_then(ctmd_color_data));
    let wb = colors.as_deref().and_then(as_shot_wb);
    let (fw, fh) = (t.hdr.w, t.hdr.h);
    let cfa0 = [0, 1, 2, 3].map(|p| [0u8, 1, 1, 2][p ^ t.hdr.cfa]);
    // MakerNote SensorInfo: sensor size at 1 and 2, inclusive left, top, right, bottom borders at 5..=8.
    let crop = cmt3.and_then(|c| tiff_shorts(c, 0xE0, 64)).filter(|s| s.len() >= 9).map(|s| s.iter().map(|v| usize::from(*v)).collect::<Vec<_>>());
    let [x0, y0, w, h] = match crop {
        Some(s) if s[1] == fw && s[2] == fh && s[5] < s[7] && s[6] < s[8] && s[7] < fw && s[8] < fh => [s[5], s[6], s[7] - s[5] + 1, s[8] - s[6] + 1],
        _ => [0, 0, fw, fh],
    };
    let raw = if [x0, y0, w, h] == [0, 0, fw, fh] { full } else { (0..h).flat_map(|r| full[(y0 + r) * fw + x0..][..w].to_vec()).collect() };
    let cfa = [0, 1, 2, 3].map(|i| cfa0[(((y0 + i / 2) & 1) << 1) | ((x0 + i % 2) & 1)]);
    Ok(Mosaic { w, h, raw, cfa, orientation, wb, mono: false, model })
}

/// The ColorData (MakerNote tag 0x4001) in a CTMD sample: records of a little-endian size and type; types 7
/// to 9 hold blocks of a size, a tag and a TIFF, and the MakerNote block (tag 0x927C) carries the ColorData.
fn ctmd_color_data(s: &[u8]) -> Option<Vec<u16>> {
    let le = |o: usize, n: usize| s.get(o..o.checked_add(n)?).map(|v| v.iter().rev().fold(0usize, |a, x| (a << 8) | usize::from(*x)));
    let mut p = 0usize;
    while let (Some(size), Some(typ)) = (le(p, 4), le(p + 4, 2)) {
        let end = p.checked_add(size).filter(|e| size >= 12 && *e <= s.len())?;
        if (7..=9).contains(&typ) {
            let mut q = p + 12;
            while q + 8 <= end {
                let (n, tag) = (le(q, 4)?, le(q + 4, 4)?);
                let e = q.checked_add(n).filter(|e| n >= 8 && *e <= end)?;
                if tag == 0x927C {
                    if let Some(v) = tiff_shorts(&s[q + 8..e], 0x4001, 8192) {
                        return Some(v);
                    }
                }
                q = e;
            }
        }
        p = end;
    }
    None
}

/// As-shot white balance from Canon ColorData (CR2 and CR3): WB_RGGBLevelsAsShot sits at an offset that depends
/// on the ColorData version, told apart by the array length. Unknown versions and implausible levels give `None`.
pub(crate) fn as_shot_wb(cd: &[u16]) -> Option<[f32; 3]> {
    let at = match cd.len() {
        582 => 0x19,
        653 => 0x22,
        5120 | 1816 | 1820 | 1824 => 0x47,
        2024 | 3656 => 0x55,
        3778 | 3973 => 0x69,
        // dcraw: the other versions of more than 500 values.
        n if n > 500 => 0x3F,
        _ => return None,
    };
    let l: Vec<f32> = cd.get(at..at + 4)?.iter().map(|v| f32::from(*v)).collect();
    let g = (l[1] + l[2]) / 2.0;
    // Levels are positive signed 16-bit values with both greens alike.
    if l.iter().any(|v| *v <= 0.0 || *v >= 32768.0) || (l[1] - l[2]).abs() > 0.05 * g {
        return None;
    }
    let wb = [l[0] / g, 1.0, l[3] / g];
    let lo = wb.iter().copied().fold(f32::MAX, f32::min);
    Some(wb.map(|v| v / lo))
}

// ---- CRX bitstream ----

struct BitReader<'a> {
    b: &'a [u8],
    p: usize,
    acc: u64,
    n: u32,
}

impl<'a> BitReader<'a> {
    fn new(b: &'a [u8]) -> Self {
        BitReader { b, p: 0, acc: 0, n: 0 }
    }
    // Bits past the end read as zero.
    fn refill(&mut self) {
        while self.n <= 56 {
            let v = self.b.get(self.p).copied().unwrap_or(0);
            self.p = self.p.saturating_add(1);
            self.acc |= u64::from(v) << (56 - self.n);
            self.n += 8;
        }
    }
    fn bits(&mut self, n: u32) -> u32 {
        if n == 0 {
            return 0;
        }
        if self.n < n {
            self.refill();
        }
        let v = (self.acc >> (64 - n)) as u32;
        self.acc <<= n;
        self.n -= n;
        v
    }
    // The count of zero bits before the next one bit, which is consumed.
    fn zeros(&mut self) -> Result<u32, String> {
        let mut z = 0u32;
        loop {
            self.refill();
            if self.acc != 0 {
                let lz = self.acc.leading_zeros();
                self.acc = self.acc.checked_shl(lz + 1).unwrap_or(0);
                self.n -= lz + 1;
                return Ok(z.saturating_add(lz));
            }
            if self.p > self.b.len() + 8 {
                return Err("the CR3 raw data is truncated".into());
            }
            z = z.saturating_add(self.n);
            self.n = 0;
        }
    }
    // An adaptive Golomb-Rice code with parameter `k`; 41 or more zeros escape to a 21-bit value.
    fn golomb(&mut self, k: u32) -> Result<u32, String> {
        let z = self.zeros()?;
        Ok(if z >= 41 { self.bits(21) } else if k > 0 { (z << k) | self.bits(k) } else { z })
    }
}

const J: [u32; 32] = [0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 9, 10, 11, 12, 13, 14, 15];
// The K cap of the uncapped updates, which keeps shifts in range on hostile data.
const KMAX: u32 = 31;

fn predict_k(k: u32, code: u32, max: u32) -> u32 {
    let q = code >> k;
    (k - u32::from(code < (1u32 << k) >> 1) + u32::from(q > 2) + u32::from(q > 5)).min(max)
}

fn signed(code: u32) -> i32 {
    -((code & 1) as i32) ^ (code >> 1) as i32
}

/// One subband: lines of `w` coefficients. `partial` selects the median-predicted coding (the
/// lowest subband of a plane that supports it), otherwise lines code zero runs without a reference value.
struct Lines<'a> {
    br: BitReader<'a>,
    w: usize,
    h: usize,
    partial: bool,
    empty: bool,
    line: usize,
    k: u32,
    s: usize,
    prev: Vec<i32>,
    cur: Vec<i32>,
    kb: Vec<i32>,
    // Rounded (near-lossless) median coding: the tolerance mask and its bit length; 0 codes exactly.
    round: i32,
    rbits: u32,
}

impl<'a> Lines<'a> {
    fn new(data: &'a [u8], w: usize, h: usize, partial: bool) -> Self {
        Lines { br: BitReader::new(data), w, h, partial, empty: data.is_empty(), line: 0, k: 0, s: 0, prev: vec![0; w + 2], cur: vec![0; w + 2], kb: vec![0; w], round: 0, rbits: 0 }
    }

    /// Median-predicted lines coded with the rounding `mask` (1 to 3).
    fn rounded(mut self, mask: u32) -> Self {
        self.round = mask as i32;
        self.rbits = 32 - mask.leading_zeros();
        self
    }

    // A run of equal symbols at most `len` long.
    fn run(&mut self, len: usize) -> Result<usize, String> {
        if self.br.bits(1) == 0 {
            return Ok(0);
        }
        let mut n = 1usize;
        while self.br.bits(1) == 1 {
            n += 1 << J[self.s];
            if n > len {
                return Ok(len);
            }
            if self.s < 31 {
                self.s += 1;
            }
            if n == len {
                return Ok(n);
            }
        }
        n += self.br.bits(J[self.s]) as usize;
        self.s = self.s.saturating_sub(1);
        if n > len {
            return Err(BAD.into());
        }
        Ok(n)
    }

    fn next(&mut self) -> Result<&[i32], String> {
        if self.line >= self.h {
            return Err(BAD.into());
        }
        if self.w == 0 || self.empty {
            self.cur.fill(0);
        } else if self.partial && self.round > 0 {
            self.line_rounded()?;
        } else if self.partial {
            self.line_partial()?;
        } else if self.line == 0 {
            self.top_noref()?;
        } else {
            self.line_noref()?;
        }
        self.line += 1;
        std::mem::swap(&mut self.prev, &mut self.cur);
        Ok(&self.prev[1..=self.w])
    }

    fn symbol(&mut self, x: usize, median: bool, ahead: bool) -> Result<(), String> {
        let (a, b, c) = (self.cur[x], self.prev[x + 1], self.prev[x]);
        let pred = if median {
            let d = b.wrapping_sub(c);
            let neg = d < 0;
            [a.wrapping_add(d), a.wrapping_add(d), a, b][(usize::from((c < a) ^ neg) << 1) | usize::from((a < b) ^ neg)]
        } else {
            b
        };
        let mut code = self.br.golomb(self.k)?;
        self.cur[x + 1] = pred.wrapping_add(signed(code));
        if ahead {
            code = code.wrapping_add(self.prev[x + 2].wrapping_sub(b).wrapping_shl(1).unsigned_abs()) >> 1;
        }
        self.k = predict_k(self.k, code, 15);
        Ok(())
    }

    fn line_partial(&mut self) -> Result<(), String> {
        let w = self.w;
        let mut x = 0;
        if self.line == 0 {
            self.prev.fill(0);
            self.cur[0] = 0;
            while w - x > 1 {
                if self.cur[x] == 0 {
                    for _ in 0..self.run(w - x)? {
                        self.cur[x + 1] = self.cur[x];
                        x += 1;
                    }
                    if x == w {
                        break;
                    }
                }
                // The prediction is the left value; the top line reads no previous line.
                let code = self.br.golomb(self.k)?;
                self.cur[x + 1] = self.cur[x].wrapping_add(signed(code));
                self.k = predict_k(self.k, code, 15);
                x += 1;
            }
            if x + 1 == w {
                let code = self.br.golomb(self.k)?;
                self.cur[x + 1] = self.cur[x].wrapping_add(signed(code));
                self.k = predict_k(self.k, code, 15);
            }
        } else {
            self.cur[0] = self.prev[1];
            while w - x > 1 {
                if self.cur[x] != self.prev[x + 1] || self.cur[x] != self.prev[x + 2] {
                    self.symbol(x, true, true)?;
                } else {
                    for _ in 0..self.run(w - x)? {
                        self.cur[x + 1] = self.cur[x];
                        x += 1;
                    }
                    if x == w {
                        break;
                    }
                    self.symbol(x, false, true)?;
                }
                x += 1;
            }
            if x + 1 == w {
                self.symbol(x, true, false)?;
            }
        }
        self.cur[w + 1] = self.cur[w].wrapping_add(1);
        Ok(())
    }

    // A rounded residual: `code` steps of twice the mask, negative steps one lower.
    fn rounded_residual(&mut self) -> Result<(u32, i32), String> {
        let code = self.br.golomb(self.k)?;
        let s = signed(code);
        Ok((code, self.round.wrapping_mul(2).wrapping_mul(s).wrapping_add(s >> 31)))
    }

    // A rounded symbol after the median (or, without `median`, the left) prediction; `ahead` also
    // adapts K to the rounded step to the value above and to the right.
    fn symbol_rounded(&mut self, x: usize, median: bool, ahead: bool) -> Result<(), String> {
        let (a, b, c) = (self.cur[x], self.prev[x + 1], self.prev[x]);
        let pred = if median {
            let d = b.wrapping_sub(c);
            let neg = d < 0;
            [a.wrapping_add(d), a.wrapping_add(d), a, b][(usize::from((c < a) ^ neg) << 1) | usize::from((a < b) ^ neg)]
        } else {
            a
        };
        let (code, r) = self.rounded_residual()?;
        self.cur[x + 1] = pred.wrapping_add(r);
        let code = if ahead {
            let t = self.prev[x + 2].wrapping_sub(b);
            let step = if t > 0 { t.wrapping_add(self.round - 1) >> self.rbits } else { -(t.wrapping_neg().wrapping_add(self.round) >> self.rbits) };
            code.wrapping_add(step.wrapping_mul(2).unsigned_abs()) >> 1
        } else {
            code
        };
        self.k = predict_k(self.k, code, 15);
        Ok(())
    }

    // Rounded median coding: runs repeat the left value where the neighbours differ by no more than the mask.
    fn line_rounded(&mut self) -> Result<(), String> {
        let (w, m) = (self.w, self.round);
        let mut x = 0;
        if self.line == 0 {
            self.prev.fill(0);
            self.cur[0] = 0;
            while w - x > 1 {
                if self.cur[x].unsigned_abs() <= m as u32 {
                    for _ in 0..self.run(w - x)? {
                        self.cur[x + 1] = self.cur[x];
                        x += 1;
                    }
                    if x == w {
                        break;
                    }
                }
                let (code, r) = self.rounded_residual()?;
                self.cur[x + 1] = self.cur[x].wrapping_add(r);
                self.k = predict_k(self.k, code, 15);
                x += 1;
            }
            if x + 1 == w {
                let (code, r) = self.rounded_residual()?;
                self.cur[x + 1] = self.cur[x].wrapping_add(r);
                self.k = predict_k(self.k, code, 15);
            }
        } else {
            self.prev[0] = self.prev[1];
            self.cur[0] = self.prev[1];
            let mut reached = false;
            while w - x > 1 {
                let near = |a: i32, b: i32| a.wrapping_sub(b).unsigned_abs() <= m as u32;
                if !near(self.prev[x + 2], self.prev[x + 1]) {
                    self.symbol_rounded(x, true, true)?;
                    reached = true;
                } else if reached || !near(self.prev[x], self.cur[x]) {
                    self.symbol_rounded(x, true, true)?;
                    reached = false;
                } else {
                    for _ in 0..self.run(w - x)? {
                        self.cur[x + 1] = self.cur[x];
                        x += 1;
                    }
                    if x == w {
                        break;
                    }
                    self.symbol_rounded(x, false, true)?;
                    reached = false;
                }
                x += 1;
            }
            if x + 1 == w {
                self.symbol_rounded(x, true, false)?;
            }
        }
        self.cur[w + 1] = self.cur[w].wrapping_add(1);
        Ok(())
    }

    // A regular symbol; `nonzero` codes the symbol after an interrupted zero run, which cannot be zero.
    fn code_noref(&mut self, x: usize, nonzero: bool, max: u32) -> Result<(), String> {
        let code = self.br.golomb(self.k)?;
        self.cur[x + 1] = signed(code.wrapping_add(u32::from(nonzero)));
        self.k = predict_k(self.k, code, max);
        Ok(())
    }

    fn top_noref(&mut self) -> Result<(), String> {
        let w = self.w;
        self.cur.fill(0);
        self.prev.fill(0);
        let mut x = 0;
        while w - x > 1 {
            if self.cur[x] != 0 {
                self.code_noref(x, false, KMAX)?;
            } else {
                for _ in 0..self.run(w - x)? {
                    self.kb[x] = 0;
                    x += 1;
                }
                if x == w {
                    break;
                }
                self.code_noref(x, true, KMAX)?;
            }
            self.kb[x] = self.k as i32;
            x += 1;
        }
        if x + 1 == w {
            self.code_noref(x, false, KMAX)?;
            self.kb[x] = self.k as i32;
        }
        Ok(())
    }

    // The K of the next line also follows the K stored for the position above and to the right.
    fn adjust_k(&mut self, x: usize) {
        self.k = if self.kb[x + 1] - self.k as i32 <= 1 { self.k.min(15) } else { (self.k + 1).min(KMAX) };
    }

    fn line_noref(&mut self) -> Result<(), String> {
        let w = self.w;
        let mut x = 0;
        while x + 1 < w {
            if self.prev[x + 2] | self.prev[x + 1] | self.cur[x] != 0 {
                self.code_noref(x, false, KMAX)?;
                self.adjust_k(x);
            } else {
                for _ in 0..self.run(w - x)? {
                    self.cur[x + 1] = 0;
                    self.kb[x] = 0;
                    x += 1;
                }
                if x + 1 >= w {
                    if x + 1 == w {
                        self.code_noref(x, true, 15)?;
                        self.kb[x] = self.k as i32;
                    }
                    x += 1;
                    continue;
                }
                self.code_noref(x, true, KMAX)?;
                self.adjust_k(x);
            }
            self.kb[x] = self.k as i32;
            x += 1;
        }
        if x + 1 == w {
            self.code_noref(x, false, 15)?;
            self.kb[x] = self.k as i32;
        }
        Ok(())
    }
}

// ---- CRX image ----

enum Quant {
    // A scale index; with `upd` each line starts with an update of it.
    Line { q: i32, upd: bool },
    // Version 0x200: the tile's QP table scaled by `mult` / 8, plus `base`.
    Table { base: i32, mult: i32 },
}

struct Band {
    off: usize,
    len: usize,
    quant: Quant,
}

struct Comp {
    off: usize,
    partial: bool,
    // The rounding mask of the median-coded band.
    round: u32,
    bands: Vec<Band>,
}

/// Which sides of a tile have neighbouring tiles.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Edges {
    left: bool,
    right: bool,
    top: bool,
    bottom: bool,
}

struct Tile {
    off: usize,
    // Bytes of QP data at the start of the tile data.
    qp: usize,
    skip: usize,
    w: usize,
    h: usize,
    edges: Edges,
    comps: Vec<Comp>,
}

/// The tile, plane and band headers; `plane` and `tile` are the plane and the regular tile sizes.
fn headers(h: &Cmp1, d: &[u8], (cols, rows): (usize, usize), (pw, ph): (usize, usize), (ptw, pth): (usize, usize)) -> Result<Vec<Tile>, String> {
    let nb = 3 * h.levels + 1;
    let u = |o: usize, n: usize| be(d, o, n).map(|v| v as usize);
    let (mut p, mut tile_off, mut tiles) = (0usize, 0usize, Vec::new());
    for t in 0..cols * rows {
        let (sign, size) = (u(p, 2)?, u(p + 2, 2)?);
        if !((sign == 0xFF01 && size == 8) || (sign == 0xFF11 && (size == 8 || size == 16))) || u(p + 8, 2)? != t {
            return Err(BAD.into());
        }
        let tail = u(p + 10, 2)?;
        if (size == 8 && tail != 0) || (size == 16 && (tail != 0x4000 || u(p + 18, 2)? != 0)) {
            return Err(BAD.into());
        }
        let (qp, extra) = if size == 16 { (u(p + 12, 4)?, u(p + 16, 2)?) } else { (0, 0) };
        let (col, row) = (t % cols, t / cols);
        let w = if col + 1 == cols { pw - col * ptw } else { ptw };
        let th = if row + 1 == rows { ph - row * pth } else { pth };
        let edges = Edges { left: col > 0, right: col + 1 < cols, top: row > 0, bottom: row + 1 < rows };
        let mut tile = Tile { off: tile_off, qp, skip: qp.checked_add(extra).ok_or(BAD)?, w, h: th, edges, comps: Vec::new() };
        tile_off = tile_off.checked_add(u(p + 4, 4)?).ok_or(BAD)?;
        p += size + 4;
        let mut comp_off = 0usize;
        for c in 0..h.planes {
            let (sign, size, flags) = (u(p, 2)?, u(p + 2, 2)?, *d.get(p + 8).ok_or(TRUNC)?);
            if !(sign == 0xFF02 || sign == 0xFF12) || size != 8 || usize::from(flags >> 4) != c || u(p + 9, 3)? != 0 {
                return Err(BAD.into());
            }
            let mut comp = Comp { off: comp_off, partial: flags & 8 != 0, round: u32::from((flags >> 1) & 3), bands: Vec::new() };
            comp_off = comp_off.checked_add(u(p + 4, 4)?).ok_or(BAD)?;
            p += 12;
            let mut band_off = 0usize;
            for s in 0..nb {
                let (sign, size, bsize) = (u(p, 2)?, u(p + 2, 2)?, u(p + 4, 4)?);
                if usize::from(*d.get(p + 8).ok_or(TRUNC)? >> 4) != s {
                    return Err(BAD.into());
                }
                let band = if sign == 0xFF03 && size == 8 {
                    let bits = u(p + 8, 4)?;
                    Band { off: band_off, len: bsize.checked_sub(bits & 0x7FFFF).ok_or(BAD)?, quant: Quant::Line { q: ((bits >> 19) & 0xFF) as i32, upd: bits & 0x800_0000 != 0 } }
                } else if sign == 0xFF13 && size == 16 && u(p + 8, 2)? & 0xFFF == 0 && u(p + 18, 2)? == 0 {
                    let quant = Quant::Table { base: u(p + 12, 4)? as u32 as i32, mult: u(p + 10, 2)? as i32 };
                    Band { off: band_off, len: bsize.checked_sub(u(p + 16, 2)?).ok_or(BAD)?, quant }
                } else {
                    return Err(BAD.into());
                };
                band_off = band_off.checked_add(bsize).ok_or(BAD)?;
                comp.bands.push(band);
                p += size + 4;
            }
            tile.comps.push(comp);
        }
        tiles.push(tile);
    }
    Ok(tiles)
}

const Q_STEP: [i32; 6] = [0x28, 0x2D, 0x33, 0x39, 0x40, 0x48];

fn q_scale(q: i32) -> i32 {
    let q = q.clamp(0, 6 * 26);
    let s = Q_STEP[(q % 6) as usize];
    if q / 6 < 6 { s >> (6 - q / 6) } else { s << (q / 6 - 6) }
}

/// Coefficients a tile lends past its far edge, per level from the finest: [high band, low band]. Level
/// `l` must rebuild its samples up to the tile edge plus the low coefficients the finer level borrows, and
/// a sample at `r` needs the low and high coefficients up to `(r + 1) / 2`.
fn overlap(levels: usize, size: usize) -> Vec<[usize; 2]> {
    let (mut n, mut extra, mut out) = (size, 0usize, Vec::new());
    for _ in 0..levels {
        let last = (n + extra) / 2;
        out.push([last + 1 - n / 2, last + 1 - n.div_ceil(2)]);
        (n, extra) = (n.div_ceil(2), last + 1 - n.div_ceil(2));
    }
    out
}

/// One subband: its size and the coefficients borrowed from neighbouring tiles at each side.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Geom {
    w: usize,
    h: usize,
    x0: usize,
    x1: usize,
    y0: usize,
    y1: usize,
    // QP columns cover 8 plane columns, `1 << shift` coefficients of this band.
    shift: u32,
}

/// The subbands of a `w` x `h` tile in file order (LL, then HL, LH and HH from the coarsest level) and the
/// size each inverse level rebuilds, from the coarsest. High bands lend one coefficient to a tile on the
/// left or top; both band kinds lend `overlap` coefficients to the right and bottom.
fn geometry(levels: usize, w: usize, h: usize, e: Edges) -> (Vec<Geom>, Vec<(usize, usize)>) {
    let (ax, ay) = (axis(levels, w, e.left, e.right), axis(levels, h, e.top, e.bottom));
    let mut geo = Vec::new();
    for l in (0..levels).rev() {
        let shift = 2u32.saturating_sub(l as u32);
        let g = |x: (usize, usize, usize), y: (usize, usize, usize)| Geom { w: x.0, h: y.0, x0: x.1, x1: x.2, y0: y.1, y1: y.2, shift };
        let (hx, lx, hy, ly) = ((ax[l][0], ax[l][1], ax[l][2]), (ax[l][3], 0, ax[l][4]), (ay[l][0], ay[l][1], ay[l][2]), (ay[l][3], 0, ay[l][4]));
        if l + 1 == levels {
            geo.push(Geom { shift: 3u32.saturating_sub(levels as u32), ..g(lx, ly) });
        }
        geo.extend([g(hx, ly), g(lx, hy), g(hx, hy)]);
    }
    // Each level rebuilds the low band of the next finer one; the finest rebuilds the tile.
    let outs = (0..levels).rev().map(|l| if l == 0 { (w, h) } else { (ax[l - 1][3], ay[l - 1][3]) }).collect();
    (geo, outs)
}

/// One tile axis of `n` samples, per level from the finest: high count, high coefficients borrowed before
/// and after, low count, low coefficients borrowed after. A low band below the coarsest level spans all the
/// samples the coarser level can rebuild from its bands, which can exceed `overlap` by one.
fn axis(levels: usize, n: usize, before: bool, after: bool) -> Vec<[usize; 5]> {
    let ov = overlap(levels, n);
    let mut nom = vec![n];
    (0..levels).for_each(|l| nom.push(nom[l].div_ceil(2)));
    let b = usize::from(before);
    let mut out: Vec<[usize; 5]> = (0..levels).map(|l| if after { ov[l][0] } else { 0 }).enumerate().map(|(l, eh)| [nom[l] / 2 + eh + b, b, eh, 0, 0]).collect();
    let mut low = nom[levels] + if after { ov[levels - 1][1] } else { 0 };
    for l in (0..levels).rev() {
        out[l][3] = low;
        out[l][4] = low.saturating_sub(nom[l + 1]);
        if l > 0 && after {
            low = 2 * low.min(out[l][0] - b) - 1;
        } else if l > 0 {
            low = nom[l];
        }
    }
    out
}

/// A QP-derived scale table of one level: `w` x `h` entries.
struct QStep {
    w: usize,
    h: usize,
    t: Vec<i32>,
}

fn qp_code(br: &mut BitReader, k: u32) -> Result<u32, String> {
    let z = br.zeros()?;
    Ok(if z >= 23 { br.bits(8) } else if k > 0 { (z << k) | br.bits(k) } else { z })
}

/// The QP table of a tile: one value per 8 plane columns and 2 plane rows, coded like a median-predicted
/// band without runs, K capped at 7, values offset by 4.
fn qp_table(d: &[u8], w: usize, h: usize) -> Result<Vec<i32>, String> {
    let mut br = BitReader::new(d);
    let (mut prev, mut cur) = (vec![0i32; w + 2], vec![0i32; w + 2]);
    let (mut k, mut out) = (0u32, Vec::with_capacity(w * h));
    for r in 0..h {
        if r == 0 {
            cur[0] = 0;
            for x in 0..w {
                let code = qp_code(&mut br, k)?;
                cur[x + 1] = cur[x].wrapping_add(signed(code));
                k = predict_k(k, code, 7);
            }
        } else {
            cur[0] = prev[1];
            let mut dh = prev[1].wrapping_sub(prev[0]);
            for x in 0..w {
                let (a, b) = (cur[x], prev[x + 1]);
                let neg = dh < 0;
                let pred = [a.wrapping_add(dh), a.wrapping_add(dh), a, b][(usize::from((prev[x] < a) ^ neg) << 1) | usize::from((a < b) ^ neg)];
                let code = qp_code(&mut br, k)?;
                cur[x + 1] = pred.wrapping_add(signed(code));
                if x + 1 < w {
                    dh = prev[x + 2].wrapping_sub(prev[x + 1]);
                    k = predict_k(k, code.wrapping_add(dh.wrapping_mul(2).unsigned_abs()) >> 1, 7);
                } else {
                    k = predict_k(k, code, 7);
                }
            }
        }
        cur[w + 1] = cur[w].wrapping_add(1);
        out.extend(cur[1..=w].iter().map(|v| v.wrapping_add(4)));
        std::mem::swap(&mut prev, &mut cur);
    }
    Ok(out)
}

/// Scale tables per level from the coarsest: the finest level uses the QP table, coarser ones average its
/// rows in pairs and in fours (rounding toward zero).
fn q_steps(levels: usize, qp: &[i32], w: usize, h: usize) -> Vec<QStep> {
    // `n` QP rows per entry.
    let level = |n: usize| {
        let rows = h.div_ceil(n);
        let t = (0..rows)
            .flat_map(|r| (0..w).map(move |c| q_scale((0..n).map(|i| qp[(n * r + i).min(h - 1) * w + c]).fold(0i32, i32::wrapping_add) / n as i32)))
            .collect();
        QStep { w, h: rows, t }
    };
    [4, 2, 1].into_iter().skip(3 - levels).map(level).collect()
}

enum Deq<'a> {
    None,
    Line(i32, bool),
    Table { base: i32, mult: i32, q: &'a QStep, g: Geom },
}

/// A whole subband of `g.w` x `g.h` coefficients, dequantized by `deq`.
fn subband(data: &[u8], g: Geom, partial: bool, round: u32, deq: Deq) -> Result<Vec<i32>, String> {
    let (w, h) = (g.w, g.h);
    let mut out = Vec::with_capacity(w * h);
    let mut lines = Lines::new(data, w, h, partial);
    if partial && round > 0 {
        lines = lines.rounded(round);
    }
    let (mut q, mut qk) = (if let Deq::Line(q, _) = deq { q } else { 0 }, 0u32);
    let mut scale = vec![1i32; w];
    for r in 0..h {
        if let Deq::Line(_, true) = deq {
            if !lines.empty {
                let code = qp_code(&mut lines.br, qk)?;
                q = q.wrapping_add(signed(code));
                qk = predict_k(qk, code, KMAX);
                if qk > 7 {
                    return Err(BAD.into());
                }
            }
        }
        let line = lines.next()?;
        match deq {
            Deq::None => out.extend_from_slice(line),
            Deq::Line(..) => {
                let s = q_scale(q);
                out.extend(line.iter().map(|v| v.wrapping_mul(s)));
            }
            Deq::Table { base, mult, q, g } => {
                let t = &q.t[r.saturating_sub(g.y0).min(q.h - 1) * q.w..][..q.w];
                let (start, end) = (g.x0, w - g.x1);
                let last = (end.saturating_sub(start + 1)) >> g.shift;
                for (i, s) in scale.iter_mut().enumerate() {
                    let c = if i < start { 0 } else if i >= end { last } else { (i - start) >> g.shift };
                    let v = i64::from(base) + ((i64::from(t[c.min(q.w - 1)]) * i64::from(mult)) >> 3);
                    *s = v.clamp(1, 0x16_8000) as i32;
                }
                out.extend(line.iter().zip(&scale).map(|(v, s)| v.wrapping_mul(*s)));
            }
        }
    }
    Ok(out)
}

/// Inverse reversible 5/3 lifting of one line to `out.len()` samples: low coefficients at even, high at odd
/// positions. With `before`, `hi` starts with the coefficient left of the line; coefficients past the end
/// come from a neighbouring tile, and missing ones mirror at the image edges.
fn inv53(lo: &[i32], hi: &[i32], before: bool, out: &mut [i32]) {
    let n = out.len();
    if hi.is_empty() {
        out[0] = lo[0];
        return;
    }
    let off = usize::from(before);
    let h = |j: usize| hi[(j + off).saturating_sub(1).min(hi.len() - 1)];
    // ev(k) = x[2k]; `h(k)` is the high coefficient k - 1.
    let ev = |k: usize| lo[k].wrapping_sub(h(k).wrapping_add(h(k + 1)).wrapping_add(2) >> 2);
    let (mut cur, nl) = (ev(0), lo.len());
    for k in 0..n.div_ceil(2) {
        out[2 * k] = cur;
        if 2 * k + 1 < n {
            let next = if k + 1 < nl { ev(k + 1) } else { cur };
            out[2 * k + 1] = h(k + 1).wrapping_add(cur.wrapping_add(next) >> 1);
            cur = next;
        }
    }
}

/// One inverse level to `w` x `h`: rows of LL with HL and of LH with HH, then the columns. `wl` and `wh`
/// are the low and high band widths.
fn idwt(b: [&[i32]; 4], wl: usize, wh: usize, (w, h): (usize, usize), e: Edges) -> Vec<i32> {
    let [ll, hl, lh, hh] = b;
    let (rl, rh) = (ll.len() / wl.max(1), lh.len() / wl.max(1));
    let mut rows = vec![0i32; w * (rl + rh)];
    for r in 0..rl + rh {
        let (lo, hi) = if r < rl { (&ll[r * wl..][..wl], &hl[r * wh..][..wh]) } else { (&lh[(r - rl) * wl..][..wl], &hh[(r - rl) * wh..][..wh]) };
        inv53(lo, hi, e.left, &mut rows[r * w..][..w]);
    }
    let mut out = vec![0i32; w * h];
    let (mut lo, mut hi, mut col) = (vec![0; rl], vec![0; rh], vec![0; h]);
    for c in 0..w {
        (0..rl).for_each(|r| lo[r] = rows[r * w + c]);
        (0..rh).for_each(|r| hi[r] = rows[(rl + r) * w + c]);
        inv53(&lo, &hi, e.top, &mut col);
        (0..h).for_each(|r| out[r * w + c] = col[r]);
    }
    out
}

fn plane_tile(h: &Cmp1, data: &[u8], tile: &Tile, comp: &Comp, qs: Option<&[QStep]>) -> Result<Vec<i32>, String> {
    let base = tile.off.checked_add(tile.skip).and_then(|v| v.checked_add(comp.off)).ok_or(BAD)?;
    let slice = |b: &Band| base.checked_add(b.off).and_then(|o| data.get(o..o.checked_add(b.len)?)).ok_or(TRUNC);
    if h.levels == 0 {
        let g = Geom { w: tile.w, h: tile.h, ..Geom::default() };
        return subband(slice(&comp.bands[0])?, g, comp.partial, comp.round, Deq::None);
    }
    let (geo, outs) = geometry(h.levels, tile.w, tile.h, tile.edges);
    let band = |i: usize, level: usize| -> Result<Vec<i32>, String> {
        let (b, g) = (&comp.bands[i], geo[i]);
        let deq = match b.quant {
            Quant::Line { q, upd } => Deq::Line(q, upd),
            Quant::Table { base, mult } => Deq::Table { base, mult, q: qs.and_then(|q| q.get(level)).ok_or(BAD)?, g },
        };
        subband(slice(b)?, g, i == 0 && comp.partial, comp.round, deq)
    };
    let mut ll = band(0, 0)?;
    for (c, out) in outs.iter().enumerate() {
        let k = 1 + 3 * c;
        let (b1, b2, b3) = (band(k, c)?, band(k + 1, c)?, band(k + 2, c)?);
        let (wl, wh) = (geo[k + 1].w, geo[k].w);
        // The rebuilt level must match the low band size of the next finer one.
        if ll.len() != wl * geo[k].h {
            return Err(BAD.into());
        }
        ll = idwt([&ll, &b1, &b2, &b3], wl, wh, *out, tile.edges);
    }
    Ok(ll)
}

/// The mosaic (`h.w` x `h.h`) from a CRX raw sample: four planes of a Bayer quad, or one gray plane.
fn crx(h: &Cmp1, s: &[u8]) -> Result<Vec<u16>, String> {
    let n = h.w.checked_mul(h.h).filter(|n| *n <= 1 << 30).ok_or("the CR3 raw image is too large")?;
    // CRX stores at least 1 bit per sample: a small file cannot claim a huge sensor and force the allocation.
    if n > s.len().saturating_mul(8) {
        return Err(TRUNC.into());
    }
    let div = if h.planes == 4 { 2 } else { 1 };
    let (pw, ph, ptw, pth) = (h.w / div, h.h / div, h.tw / div, h.th / div);
    let (cols, rows) = (pw.div_ceil(ptw), ph.div_ceil(pth));
    // Every tile header with its plane headers takes more than 12 bytes.
    if cols.checked_mul(rows).is_none_or(|t| t.saturating_mul(12) > h.mdat_hdr) || h.mdat_hdr > s.len() {
        return Err(TRUNC.into());
    }
    let tiles = headers(h, &s[..h.mdat_hdr], (cols, rows), (pw, ph), (ptw, pth))?;
    let data = &s[h.mdat_hdr..];
    let (median, maxv) = (1i32 << (h.median_bits - 1), (1i32 << h.bits) - 1);
    let mut out = vec![0u16; n];
    // Encoding 3 codes a color transform of the four planes; they combine once all are decoded.
    let mut planes = if h.enc == 3 { vec![0i16; 4 * pw * ph] } else { Vec::new() };
    for (t, tile) in tiles.iter().enumerate() {
        let (x0, y0) = ((t % cols) * ptw, (t / cols) * pth);
        let qs = if h.levels > 0 && tile.qp > 0 {
            let (qw, qh) = (tile.w.div_ceil(8), tile.h.div_ceil(2));
            let d = tile.off.checked_add(tile.qp).and_then(|e| data.get(tile.off..e)).ok_or(TRUNC)?;
            Some(q_steps(h.levels, &qp_table(d, qw, qh)?, qw, qh))
        } else {
            None
        };
        for (p, comp) in tile.comps.iter().enumerate() {
            let v = plane_tile(h, data, tile, comp, qs.as_deref())?;
            let pos = p ^ h.cfa;
            for y in 0..tile.h {
                let line = &v[y * tile.w..][..tile.w];
                if h.enc == 3 {
                    planes[(p * ph + y0 + y) * pw + x0..][..tile.w].iter_mut().zip(line).for_each(|(o, v)| *o = *v as i16);
                } else if h.planes == 1 {
                    out[(y0 + y) * h.w + x0..][..tile.w].iter_mut().zip(line).for_each(|(o, v)| *o = median.wrapping_add(*v).clamp(0, maxv) as u16);
                } else {
                    // Encoding 1 holds signed values without the median offset; negative ones clip to 0.
                    let (add, top) = if h.enc == 1 { (0, (1 << (h.bits - 1)) - 1) } else { (median, maxv) };
                    let row = (2 * (y0 + y) + (pos >> 1)) * h.w + 2 * x0 + (pos & 1);
                    for (x, v) in line.iter().enumerate() {
                        out[row + 2 * x] = add.wrapping_add(*v).clamp(0, top) as u16;
                    }
                }
            }
        }
    }
    if h.enc == 3 {
        let (mb, plane) = (h.median_bits, pw * ph);
        let (median, maxv) = ((1i32 << (mb - 1)) << 10, (1i32 << mb) - 1);
        for i in 0..plane {
            let [p0, p1, p2, p3] = [0, 1, 2, 3].map(|p| i32::from(planes[p * plane + i]));
            let g = median + (p0 << 10) - 168 * p1 - 585 * p3;
            let g = if g < 0 { -(((g.abs() + 512) >> 9) & !1) } else { ((g + 512) >> 9) & !1 };
            let rgb = [(median + (p0 << 10) + 1510 * p3 + 512) >> 10, (p2 + g + 1) >> 1, (g - p2 + 1) >> 1, (median + (p0 << 10) + 1927 * p1 + 512) >> 10];
            let (y, x) = (i / pw, i % pw);
            for (c, v) in rgb.iter().enumerate() {
                let pos = c ^ h.cfa;
                out[(2 * y + (pos >> 1)) * h.w + 2 * x + (pos & 1)] = (*v).clamp(0, maxv) as u16;
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
#[path = "raw_cr3_tests.rs"]
mod tests;
