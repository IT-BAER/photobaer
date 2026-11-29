//! Canon CR3: the ISO BMFF container and the CRX codec (lossless full RAW and single-tile C-RAW),
//! decoded to a Bayer mosaic that raw.rs develops.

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
    levels: usize,
    mdat_hdr: usize,
    median_bits: u32,
}

fn cmp1(c: &[u8]) -> Result<Cmp1, String> {
    if c.len() < 40 {
        return Err(TRUNC.into());
    }
    let u = |o: usize, n: usize| be(c, o, n).map(|v| v as usize);
    let (bits, planes, enc, levels) = (u32::from(c[24]), usize::from(c[25] >> 4), c[26] >> 4, usize::from(c[26] & 15));
    let mut h = Cmp1 { version: u(4, 2)? as u32, w: u(8, 4)?, h: u(12, 4)?, tw: u(16, 4)?, th: u(20, 4)?, bits, planes, cfa: usize::from(c[25] & 15), levels, mdat_hdr: u(28, 4)?, median_bits: bits };
    // Extended header: a separate median bit depth for the planes.
    if c[32] >> 7 == 1 && planes == 4 && c.get(56).is_some_and(|v| (v >> 6) & 1 == 1) {
        if let Some(m) = c.get(84).map(|v| u32::from(*v)).filter(|m| (1..=16).contains(m)) {
            h.median_bits = m;
        }
    }
    if !(h.version == 0x100 || h.version == 0x200) || h.mdat_hdr == 0 {
        return Err("unsupported CR3 raw header".into());
    }
    if enc != 0 {
        return Err(format!("CR3 raw encoding {enc} is not supported"));
    }
    if planes != 4 {
        return Err("only Bayer CR3 raw images are supported".into());
    }
    let odd = [h.w, h.h, h.tw, h.th].iter().any(|v| v & 1 == 1 || *v == 0);
    if odd || h.cfa > 3 || !(9..=14).contains(&h.bits) || h.tw > h.w || h.th > h.h || h.levels > 3 {
        return Err("unsupported CR3 raw header".into());
    }
    Ok(h)
}

struct Track {
    hdr: Cmp1,
    off: usize,
    size: usize,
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
    let stsz = find(b, stbl, b"stsz")?.ok_or(TRUNC)?;
    let n = be(b, stsz.0 + 4, 4)?;
    let n = if n != 0 { n } else { be(b, stsz.0 + 12, 4)? };
    let off = match find(b, stbl, b"co64")? {
        Some(r) => be(b, r.0 + 8, 8)?,
        None => be(b, find(b, stbl, b"stco")?.ok_or(TRUNC)?.0 + 8, 4)?,
    };
    Ok(Some(Track { hdr, off: usize::try_from(off).map_err(|_| TRUNC)?, size: usize::try_from(n).map_err(|_| TRUNC)? }))
}

// SHORT values of `tag` in IFD0 of the TIFF block `t`.
fn tiff_shorts(t: &[u8], tag: u16) -> Option<Vec<u16>> {
    let le = match t.get(0..2)? {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let rd = |o: usize, n: usize| -> Option<usize> {
        let s = t.get(o..o.checked_add(n)?)?;
        Some(if le { s.iter().rev().fold(0, |a, v| (a << 8) | usize::from(*v)) } else { s.iter().fold(0, |a, v| (a << 8) | usize::from(*v)) })
    };
    let ifd = rd(4, 4)?;
    for i in 0..rd(ifd, 2)? {
        let e = ifd + 2 + i * 12;
        if rd(e, 2)? == usize::from(tag) && rd(e + 2, 2)? == 3 {
            let n = rd(e + 4, 4)?.min(64);
            let o = if n <= 2 { e + 8 } else { rd(e + 8, 4)? };
            return (0..n).map(|k| rd(o + 2 * k, 2).map(|v| v as u16)).collect();
        }
    }
    None
}

/// Decodes the largest CRX raw track of a CR3 file.
pub(crate) fn decode(b: &[u8]) -> Result<Mosaic, String> {
    if !is_cr3(b) {
        return Err("not a CR3 file".into());
    }
    let moov = find(b, (0, b.len()), b"moov")?.ok_or("the CR3 file has no movie box")?;
    let (mut cmt1, mut cmt3) = (None, None);
    let mut best: Option<Track> = None;
    for (t, r) in boxes(b, moov)? {
        if &t == b"uuid" && b.get(r.0..r.0 + 16) == Some(&CANON_UUID[..]) {
            cmt1 = find(b, (r.0 + 16, r.1), b"CMT1")?.map(|r| &b[r.0..r.1]);
            cmt3 = find(b, (r.0 + 16, r.1), b"CMT3")?.map(|r| &b[r.0..r.1]);
        } else if &t == b"trak" {
            if let Some(k) = track(b, r)? {
                let area = |t: &Track| t.hdr.w as u64 * t.hdr.h as u64;
                if best.as_ref().is_none_or(|x| area(&k) > area(x)) {
                    best = Some(k);
                }
            }
        }
    }
    let t = best.ok_or("the CR3 file has no supported raw track")?;
    let sample = b.get(t.off..t.off.checked_add(t.size).ok_or(TRUNC)?).ok_or(TRUNC)?;
    let full = crx(&t.hdr, sample)?;
    let (fw, fh) = (t.hdr.w, t.hdr.h);
    let cfa0 = [0, 1, 2, 3].map(|p| [0u8, 1, 1, 2][p ^ t.hdr.cfa]);
    // MakerNote SensorInfo: sensor size at 1 and 2, inclusive left, top, right, bottom borders at 5..=8.
    let crop = cmt3.and_then(|c| tiff_shorts(c, 0xE0)).filter(|s| s.len() >= 9).map(|s| s.iter().map(|v| usize::from(*v)).collect::<Vec<_>>());
    let [x0, y0, w, h] = match crop {
        Some(s) if s[1] == fw && s[2] == fh && s[5] < s[7] && s[6] < s[8] && s[7] < fw && s[8] < fh => [s[5], s[6], s[7] - s[5] + 1, s[8] - s[6] + 1],
        _ => [0, 0, fw, fh],
    };
    let raw = if [x0, y0, w, h] == [0, 0, fw, fh] { full } else { (0..h).flat_map(|r| full[(y0 + r) * fw + x0..][..w].to_vec()).collect() };
    let cfa = [0, 1, 2, 3].map(|i| cfa0[(((y0 + i / 2) & 1) << 1) | ((x0 + i % 2) & 1)]);
    let orientation = cmt1.and_then(|c| tiff_shorts(c, 274)).and_then(|v| v.first().copied()).map_or(1, u32::from);
    Ok(Mosaic { w, h, raw, cfa, orientation })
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
}

impl<'a> Lines<'a> {
    fn new(data: &'a [u8], w: usize, h: usize, partial: bool) -> Self {
        Lines { br: BitReader::new(data), w, h, partial, empty: data.is_empty(), line: 0, k: 0, s: 0, prev: vec![0; w + 2], cur: vec![0; w + 2], kb: vec![0; w] }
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

struct Band {
    off: usize,
    len: usize,
    q: i32,
    // Each line starts with a quantization update.
    qupd: bool,
}

struct Comp {
    off: usize,
    partial: bool,
    bands: Vec<Band>,
}

struct Tile {
    off: usize,
    skip: usize,
    w: usize,
    h: usize,
    comps: Vec<Comp>,
}

fn headers(h: &Cmp1, d: &[u8], cols: usize, rows: usize, pw: usize, ph: usize) -> Result<Vec<Tile>, String> {
    let (ptw, pth, nb) = (h.tw / 2, h.th / 2, 3 * h.levels + 1);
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
        let skip = if size == 16 { u(p + 12, 4)? + u(p + 16, 2)? } else { 0 };
        if size == 16 && h.levels > 0 && u(p + 12, 4)? > 0 {
            return Err("CR3 raw data with per-tile quantization is not supported".into());
        }
        let (col, row) = (t % cols, t / cols);
        let w = if col + 1 == cols { pw - col * ptw } else { ptw };
        let th = if row + 1 == rows { ph - row * pth } else { pth };
        let mut tile = Tile { off: tile_off, skip, w, h: th, comps: Vec::new() };
        tile_off = tile_off.checked_add(u(p + 4, 4)?).ok_or(BAD)?;
        p += size + 4;
        let mut comp_off = 0usize;
        for c in 0..4 {
            let (sign, size, flags) = (u(p, 2)?, u(p + 2, 2)?, *d.get(p + 8).ok_or(TRUNC)?);
            if !(sign == 0xFF02 || sign == 0xFF12) || size != 8 || usize::from(flags >> 4) != c || u(p + 9, 3)? != 0 {
                return Err(BAD.into());
            }
            if (flags >> 1) & 3 != 0 {
                return Err("CR3 raw data with rounded bits is not supported".into());
            }
            let mut comp = Comp { off: comp_off, partial: flags & 8 != 0, bands: Vec::new() };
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
                    Band { off: band_off, len: bsize.checked_sub(bits & 0x7FFFF).ok_or(BAD)?, q: ((bits >> 19) & 0xFF) as i32, qupd: bits & 0x800_0000 != 0 }
                } else if sign == 0xFF13 && size == 16 && u(p + 8, 2)? & 0xFFF == 0 && u(p + 18, 2)? == 0 {
                    if h.levels > 0 {
                        return Err("CR3 raw data with per-tile quantization is not supported".into());
                    }
                    Band { off: band_off, len: bsize.checked_sub(u(p + 16, 2)?).ok_or(BAD)?, q: 0, qupd: false }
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

/// A whole subband, dequantized when `levels > 0`.
fn subband(data: &[u8], b: &Band, w: usize, h: usize, partial: bool, dequant: bool) -> Result<Vec<i32>, String> {
    let mut out = Vec::with_capacity(w * h);
    let mut lines = Lines::new(data, w, h, partial);
    let (mut q, mut qk) = (b.q, 0u32);
    for _ in 0..h {
        if dequant && b.qupd && !lines.empty {
            let z = lines.br.zeros()?;
            let code = if z >= 23 { lines.br.bits(8) } else if qk > 0 { (z << qk) | lines.br.bits(qk) } else { z };
            q = q.wrapping_add(signed(code));
            qk = predict_k(qk, code, KMAX);
            if qk > 7 {
                return Err(BAD.into());
            }
        }
        let line = lines.next()?;
        if dequant {
            let s = q_scale(q);
            out.extend(line.iter().map(|v| v.wrapping_mul(s)));
        } else {
            out.extend_from_slice(line);
        }
    }
    Ok(out)
}

/// Inverse reversible 5/3 lifting with symmetric extension: low samples at even, high at odd positions.
fn inv53(lo: &[i32], hi: &[i32], out: &mut [i32]) {
    let n = out.len();
    if n == 1 {
        out[0] = lo[0];
        return;
    }
    let (nl, nh) = (n.div_ceil(2), n / 2);
    for i in 0..nl {
        let (a, b) = (hi[i.saturating_sub(1)], hi[i.min(nh - 1)]);
        out[2 * i] = lo[i].wrapping_sub(a.wrapping_add(b).wrapping_add(2) >> 2);
    }
    for i in 0..nh {
        let e = out[2 * (i + 1).min(nl - 1)];
        out[2 * i + 1] = hi[i].wrapping_add(out[2 * i].wrapping_add(e) >> 1);
    }
}

/// One inverse level: LL and HL rows and LH and HH rows horizontally, then the columns, to `w` x `h`.
fn idwt(ll: &[i32], hl: &[i32], lh: &[i32], hh: &[i32], w: usize, h: usize) -> Vec<i32> {
    let (wl, wh, hl_, hh_) = (w.div_ceil(2), w / 2, h.div_ceil(2), h / 2);
    let mut rows = vec![0i32; w * h];
    for r in 0..h {
        let (lo, hi) = if r < hl_ { (&ll[r * wl..][..wl], &hl[r * wh..][..wh]) } else { (&lh[(r - hl_) * wl..][..wl], &hh[(r - hl_) * wh..][..wh]) };
        inv53(lo, hi, &mut rows[r * w..][..w]);
    }
    let mut out = vec![0i32; w * h];
    let (mut lo, mut hi, mut col) = (vec![0; hl_], vec![0; hh_], vec![0; h]);
    for c in 0..w {
        (0..hl_).for_each(|r| lo[r] = rows[r * w + c]);
        (0..hh_).for_each(|r| hi[r] = rows[(hl_ + r) * w + c]);
        inv53(&lo, &hi, &mut col);
        (0..h).for_each(|r| out[r * w + c] = col[r]);
    }
    out
}

fn plane_tile(h: &Cmp1, data: &[u8], tile: &Tile, comp: &Comp) -> Result<Vec<i32>, String> {
    let base = tile.off.checked_add(tile.skip).and_then(|v| v.checked_add(comp.off)).ok_or(BAD)?;
    let slice = |b: &Band| base.checked_add(b.off).and_then(|o| data.get(o..o.checked_add(b.len)?)).ok_or(TRUNC);
    if h.levels == 0 {
        return subband(slice(&comp.bands[0])?, &comp.bands[0], tile.w, tile.h, comp.partial, false);
    }
    // Level sizes from the finest (the tile) to the coarsest.
    let mut dims = vec![(tile.w, tile.h)];
    for _ in 0..h.levels {
        let (w, h) = dims[dims.len() - 1];
        dims.push((w.div_ceil(2), h.div_ceil(2)));
    }
    let (w0, h0) = dims[h.levels];
    let mut ll = subband(slice(&comp.bands[0])?, &comp.bands[0], w0, h0, comp.partial, true)?;
    for l in (0..h.levels).rev() {
        let (w, hh) = dims[l];
        let (wl, wh, hl, hh2) = (w.div_ceil(2), w / 2, hh.div_ceil(2), hh / 2);
        let k = 1 + 3 * (h.levels - 1 - l);
        let bands = &comp.bands[k..k + 3];
        let b1 = subband(slice(&bands[0])?, &bands[0], wh, hl, false, true)?;
        let b2 = subband(slice(&bands[1])?, &bands[1], wl, hh2, false, true)?;
        let b3 = subband(slice(&bands[2])?, &bands[2], wh, hh2, false, true)?;
        ll = idwt(&ll, &b1, &b2, &b3, w, hh);
    }
    Ok(ll)
}

/// The Bayer mosaic (`h.w` x `h.h`) from a CRX raw sample.
fn crx(h: &Cmp1, s: &[u8]) -> Result<Vec<u16>, String> {
    let n = h.w.checked_mul(h.h).filter(|n| *n <= 1 << 30).ok_or("the CR3 raw image is too large")?;
    // CRX stores at least 1 bit per sample: a small file cannot claim a huge sensor and force the allocation.
    if n > s.len().saturating_mul(8) {
        return Err(TRUNC.into());
    }
    let (pw, ph) = (h.w / 2, h.h / 2);
    let (cols, rows) = (pw.div_ceil(h.tw / 2), ph.div_ceil(h.th / 2));
    // Every tile header with its plane headers takes more than 12 bytes.
    if cols.checked_mul(rows).is_none_or(|t| t.saturating_mul(12) > h.mdat_hdr) || h.mdat_hdr > s.len() {
        return Err(TRUNC.into());
    }
    if h.levels > 0 && cols * rows > 1 {
        return Err("C-RAW images with several tiles are not supported".into());
    }
    let tiles = headers(h, &s[..h.mdat_hdr], cols, rows, pw, ph)?;
    let data = &s[h.mdat_hdr..];
    let (median, maxv) = (1i32 << (h.median_bits - 1), (1i32 << h.bits) - 1);
    let mut out = vec![0u16; n];
    for (t, tile) in tiles.iter().enumerate() {
        let (x0, y0) = ((t % cols) * (h.tw / 2), (t / cols) * (h.th / 2));
        for (p, comp) in tile.comps.iter().enumerate() {
            let v = plane_tile(h, data, tile, comp)?;
            let pos = p ^ h.cfa;
            for y in 0..tile.h {
                let row = (2 * (y0 + y) + (pos >> 1)) * h.w + 2 * x0 + (pos & 1);
                for x in 0..tile.w {
                    out[row + 2 * x] = median.wrapping_add(v[y * tile.w + x]).clamp(0, maxv) as u16;
                }
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
#[path = "raw_cr3_tests.rs"]
mod tests;
