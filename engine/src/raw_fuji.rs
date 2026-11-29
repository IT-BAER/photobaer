//! Fujifilm RAF: the container, uncompressed and packed sensor data, the lossless and lossy compressed
//! codec (X-Pro2 and later, Bayer and X-Trans line structures) and the 45-degree SuperCCD layouts,
//! turned into a sensor plane for `render`.

use std::borrow::Cow;

use super::{Camera, Cfa, Develop, Raw, Sensor, TRUNC, Tiff, color, orient, render, render_with, unpack};

#[path = "raw_fuji_xtrans.rs"]
mod xtrans;
pub(super) use xtrans::{demosaic, fits as xtrans_fits};

pub(super) const MAGIC: &[u8] = b"FUJIFILMCCD-RAW ";

fn get<'a>(b: &'a [u8], o: usize, n: usize) -> Result<&'a [u8], String> {
    b.get(o..o.checked_add(n).ok_or(TRUNC)?).ok_or_else(|| TRUNC.into())
}
fn be16(b: &[u8], o: usize) -> Result<usize, String> {
    Ok(usize::from(u16::from_be_bytes(get(b, o, 2)?.try_into().unwrap())))
}
fn be32(b: &[u8], o: usize) -> Result<usize, String> {
    Ok(u32::from_be_bytes(get(b, o, 4)?.try_into().unwrap()) as usize)
}

/// RAF sensor samples (cropped), levels, as-shot white balance and the CFA pattern at the crop origin.
struct Fuji {
    w: usize,
    h: usize,
    data: Vec<u16>,
    black: f32,
    white: f32,
    wb: Option<[f32; 3]>,
    cfa: Cfa,
    orient: u32,
    // SuperCCD: the data is a canvas rotated by 45 degrees, with this many columns along its first diagonal.
    diag: Option<usize>,
}

// Tags of the CFA header block (big-endian: count, then tag, length, data).
#[derive(Default)]
struct Meta {
    raw: Option<(usize, usize)>,
    crop_at: Option<(usize, usize)>,
    crop_size: Option<(usize, usize)>,
    // Image height and width of the SuperCCD layouts.
    size: Option<(usize, usize)>,
    rotated: bool,
    // Rotated layout with two raw rows per diagonal (bit 7 of the first byte of tag 0x130).
    layout: bool,
    xtrans: Option<Vec<u8>>,
    wb: Option<[usize; 4]>,
}

fn meta(m: &[u8]) -> Result<Meta, String> {
    let n = be32(m, 0)?;
    if n > 255 {
        return Err("invalid RAF header".into());
    }
    let (mut out, mut o) = (Meta::default(), 4);
    for _ in 0..n {
        let (tag, len) = (be16(m, o)?, be16(m, o + 2)?);
        let d = get(m, o + 4, len)?;
        let pair = || -> Result<(usize, usize), String> { Ok((be16(d, 0)?, be16(d, 2)?)) };
        match tag {
            0x100 => out.raw = Some(pair()?),
            0x110 => out.crop_at = Some(pair()?),
            0x111 => out.crop_size = Some(pair()?),
            0x121 => out.size = Some(pair()?),
            // Bit 3 of the second byte is clear on the 45-degree SuperCCD layouts.
            0x130 => (out.rotated, out.layout) = (d.get(1).is_some_and(|v| v & 8 == 0), d.first().is_some_and(|v| v & 0x80 != 0)),
            0x131 if len >= 36 => out.xtrans = Some(d[..36].to_vec()),
            0x2ff0 if len >= 8 => out.wb = Some([be16(d, 0)?, be16(d, 2)?, be16(d, 4)?, be16(d, 6)?]),
            _ => {}
        }
        o += 4 + len;
    }
    Ok(out)
}

// TIFF orientation from the EXIF of the embedded JPEG; 1 when absent.
fn orientation(jpeg: &[u8]) -> u32 {
    let mut i = 2;
    while jpeg.starts_with(&[0xFF, 0xD8]) && i + 4 <= jpeg.len() && jpeg[i] == 0xFF && jpeg[i + 1] != 0xDA {
        let len = usize::from(u16::from_be_bytes([jpeg[i + 2], jpeg[i + 3]]));
        if let Some(seg) = jpeg.get(i + 4..i + 2 + len).filter(|s| jpeg[i + 1] == 0xE1 && s.starts_with(b"Exif\0\0")) {
            let t = Tiff { b: &seg[6..], le: seg.get(6..8) == Some(b"II") };
            return t.u32(4).ok().and_then(|o| t.ifd(o as usize).ok()).and_then(|(ifd, _)| t.one(&ifd, 274)).map_or(1, |v| v as u32);
        }
        i += 2 + len.max(2);
    }
    1
}

fn parse(b: &[u8]) -> Result<Fuji, String> {
    parse_head(b)?.finish()
}

/// A RAF parsed up to its samples; `finish` decodes the compressed blocks not put from elsewhere.
struct Head<'a> {
    m: Meta,
    orient: u32,
    cfa: Cfa,
    black: f32,
    ifd_wb: Option<[f64; 3]>,
    w: usize,
    h: usize,
    bits: usize,
    samples: Samples<'a>,
}

enum Samples<'a> {
    Plain(Vec<u16>),
    Stream(Stream<'a>),
}

/// A compressed stream `d`: the byte offset and size of each block, and the columns of the blocks put.
struct Stream<'a> {
    hd: Header,
    d: Cow<'a, [u8]>,
    at: Vec<(usize, usize)>,
    cols: Vec<Option<Vec<u16>>>,
}

impl Head<'_> {
    fn into_owned(self) -> Head<'static> {
        let samples = match self.samples {
            Samples::Plain(v) => Samples::Plain(v),
            Samples::Stream(s) => Samples::Stream(Stream { hd: s.hd, d: Cow::Owned(s.d.into_owned()), at: s.at, cols: s.cols }),
        };
        Head { m: self.m, orient: self.orient, cfa: self.cfa, black: self.black, ifd_wb: self.ifd_wb, w: self.w, h: self.h, bits: self.bits, samples }
    }

    fn finish(self) -> Result<Fuji, String> {
        let Head { m, orient, cfa, black, ifd_wb, w, h, bits, samples } = self;
        let raw = match samples {
            Samples::Plain(v) => v,
            Samples::Stream(s) => {
                let mut out = vec![0u16; w * h];
                for (blk, cols) in s.cols.into_iter().enumerate() {
                    let cols = match cols {
                        Some(c) => c,
                        None => decode_block(&s.hd, &s.d, &s.d[s.at[blk].0..][..s.at[blk].1], &cfa, blk)?,
                    };
                    place(&s.hd, &mut out, blk, &cols);
                }
                out
            }
        };
        fuji_from(m, orient, cfa, black, ifd_wb, w, h, raw, bits)
    }
}

fn parse_head(b: &[u8]) -> Result<Head<'_>, String> {
    if !b.starts_with(MAGIC) {
        return Err("not a RAF file".into());
    }
    let orient = get(b, be32(b, 84)?, be32(b, 88)?).map_or(1, orientation);
    let m = meta(get(b, be32(b, 92)?, be32(b, 96)?)?)?;
    let sec = get(b, be32(b, 100)?, be32(b, 104)?)?;
    // Newer cameras put a TIFF with a FujiIFD (0xF000) in the CFA section; older ones the bare samples.
    let (mut le, mut dims, mut bps, mut data, mut black, mut ifd_wb) = (false, m.raw.map(|(h, w)| (w, h)), None, sec, 0f32, None);
    let tiff = sec.starts_with(b"II*\0") || sec.starts_with(b"MM\0*");
    if tiff {
        let t = Tiff { b: sec, le: sec[0] == b'I' };
        let (ifd0, _) = t.ifd(t.u32(4)? as usize)?;
        let (f, _) = t.ifd(t.one(&ifd0, 0xF000).ok_or("the RAF file has no raw image")? as usize)?;
        let num = |k: u16| t.one(&f, k).map(|v| v as usize);
        if let (Some(w), Some(h)) = (num(0xF001), num(0xF002)) {
            dims = Some((w, h));
        }
        let off = num(0xF007).ok_or("the RAF file has no raw image")?;
        data = get(sec, off, num(0xF008).unwrap_or(sec.len().saturating_sub(off)).min(sec.len().saturating_sub(off)))?;
        (le, bps) = (t.le, num(0xF003));
        if let Some(v) = t.tag(&f, 0xF00A) {
            black = (v.iter().sum::<f64>() / v.len() as f64) as f32;
        }
        ifd_wb = t.tag(&f, 0xF00E).filter(|v| v.len() >= 3).map(|v| [v[1], v[0], v[2]]);
    }
    let cfa = match &m.xtrans {
        // The tag lists the 6x6 pattern last position first.
        Some(x) if x.iter().all(|v| v & 3 <= 2) => Cfa { n: 6, p: x.iter().rev().map(|v| v & 3).collect() },
        Some(_) => return Err("invalid X-Trans pattern in the RAF file".into()),
        None => [0, 1, 1, 2].into(),
    };
    let (w, h, samples, bits) = if let Some(hd) = comp_header(data) {
        if hd.xtrans != (cfa.n == 6) {
            return Err("the RAF compression does not match its color filter".into());
        }
        let at = blocks(&hd, data)?;
        let (w, h, bits) = (hd.w, hd.h, hd.bits as usize);
        (w, h, Samples::Stream(Stream { cols: vec![None; at.len()], hd, d: Cow::Borrowed(data), at }), bits)
    } else {
        let (w, h) = dims.filter(|(w, h)| *w >= 2 && *h >= 2).ok_or("the RAF file has no raw size")?;
        let n = w.checked_mul(h).filter(|n| *n <= 1 << 28).ok_or("the raw image is too large")?;
        let packed = (data.len() * 8 / n).min(16);
        if packed < 16 && (!matches!(packed, 10 | 12 | 14) || bps.is_some_and(|b| b != packed)) {
            return Err("the RAF raw data size does not match its dimensions".into());
        }
        let mut raw = vec![0u16; n];
        // Bare sections (no TIFF) do not state their byte order.
        if packed == 16 && !tiff {
            le = little_endian(data);
        }
        match packed {
            16 => unpack(data, n, 1, 16, le, &mut raw),
            14 => unpack14(data, w, h, &mut raw),
            _ => unpack(data, w, h, packed, false, &mut raw),
        }
        let max = raw.iter().copied().max().unwrap_or(0);
        (w, h, Samples::Plain(raw), bps.unwrap_or((16 - max.leading_zeros() as usize).max(12)))
    };
    Ok(Head { m, orient, cfa, black, ifd_wb, w, h, bits, samples })
}

// The rest of `parse` once the samples are decoded.
#[allow(clippy::too_many_arguments)]
fn fuji_from(m: Meta, orient: u32, cfa: Cfa, black: f32, ifd_wb: Option<[f64; 3]>, w: usize, h: usize, raw: Vec<u16>, bits: usize) -> Result<Fuji, String> {
    let (w, h, raw, cfa, diag) = if m.rotated { superccd(&m, w, h, &raw)? } else { (w, h, raw, cfa, None) };
    let (mut fuji, mut wb) = (Fuji { w, h, data: raw, black, white: ((1u32 << bits.min(16)) - 1) as f32, wb: None, cfa, orient, diag }, None);
    if let Some([g, r, _, b]) = m.wb.filter(|v| v[0] > 0 && v[1] > 0 && v[3] > 0) {
        wb = Some([r as f64 / g as f64, 1.0, b as f64 / g as f64]);
    } else if let Some([r, g, b]) = ifd_wb.filter(|v| v.iter().all(|x| *x > 0.0)) {
        wb = Some([r / g, 1.0, b / g]);
    }
    fuji.wb = wb.map(|v| {
        let lo = v.iter().copied().fold(f64::MAX, f64::min);
        v.map(|x| (x / lo) as f32)
    });
    if let (Some((top, left)), Some((ch, cw)), None) = (m.crop_at, m.crop_size, diag) {
        if cw >= 2 && ch >= 2 && left + cw <= w && top + ch <= h && (cw, ch) != (w, h) {
            fuji.data = (0..ch).flat_map(|r| fuji.data[(top + r) * w + left..][..cw].to_vec()).collect();
            let n = fuji.cfa.n;
            fuji.cfa.p = (0..n * n).map(|i| fuji.cfa.at(i / n + top, i % n + left) as u8).collect();
            (fuji.w, fuji.h) = (cw, ch);
        }
    }
    Ok(fuji)
}

// Whether 16-bit samples read smoother (smaller steps between same-color neighbours) as little-endian.
fn little_endian(data: &[u8]) -> bool {
    let steps = |le: bool| -> u64 {
        let v: Vec<i64> = data.chunks_exact(2).take(1 << 16).map(|c| i64::from(if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })).collect();
        v.windows(3).map(|p| (p[2] - p[0]).unsigned_abs()).sum()
    };
    steps(true) <= steps(false)
}

// Fuji's 14-bit packing: rows of 14-bit samples, most significant bit first, stored in little-endian
// 32-bit words.
fn unpack14(data: &[u8], w: usize, h: usize, out: &mut [u16]) {
    let stride = (w * 14).div_ceil(8);
    let mut row = vec![0u8; stride];
    for r in 0..h {
        let Some(src) = data.get(r * stride..(r + 1) * stride) else { return };
        row.copy_from_slice(src);
        row.chunks_exact_mut(4).for_each(|c| c.reverse());
        unpack(&row, w, 1, 14, false, &mut out[r * w..(r + 1) * w]);
    }
}

// SuperCCD samples lie along diagonals: spread them over a canvas turned by 45 degrees whose rows and
// columns follow a Bayer pattern (`unrotate` turns the developed canvas back).
fn superccd(m: &Meta, w: usize, h: usize, raw: &[u16]) -> Result<(usize, usize, Vec<u16>, Cfa, Option<usize>), String> {
    let (ih, iw) = m.size.filter(|(ih, iw)| *ih >= 2 && *iw >= 4 && *ih <= h && *iw <= w).ok_or("invalid RAF header")?;
    let (top, left, lay) = ((h - ih) >> 2 << 1, (w - iw) >> 2 << 1, usize::from(m.layout));
    let fw = iw >> (1 - lay);
    let cw = (ih >> lay) + fw;
    let ch = cw - 1;
    if cw.checked_mul(ch).is_none_or(|n| n > 4 * raw.len()) {
        return Err("the raw image is too large".into());
    }
    let mut out = vec![0u16; cw * ch];
    let f = fw as isize;
    for row in 0..h - 2 * top {
        for col in 0..(fw << (1 - lay)).min(w - left) {
            let (y, x) = (row as isize, col as isize);
            let (r, c) = if m.layout { (f - 1 - x + (y >> 1), x + ((y + 1) >> 1)) } else { (f - 1 + y - (x >> 1), y + ((x + 1) >> 1)) };
            if r >= 0 && c >= 0 && (r as usize) < ch && (c as usize) < cw {
                out[r as usize * cw + c as usize] = raw[(row + top) * w + col + left];
            }
        }
    }
    Ok((cw, ch, out, if fw & 1 == 1 { [0, 1, 1, 2] } else { [1, 2, 0, 1] }.into(), Some(fw)))
}

/// Turns a developed SuperCCD canvas (`diag` from `sensor`) back by 45 degrees, bilinearly; other images
/// pass through.
pub(super) fn unrotate(rgb: Vec<u16>, w: usize, h: usize, diag: Option<usize>) -> (Vec<u16>, usize, usize) {
    let Some(fw) = diag.filter(|fw| *fw < h) else { return (rgb, w, h) };
    let step = 0.5f64.sqrt();
    let (ow, oh) = ((fw as f64 / step) as usize, ((h - fw) as f64 / step) as usize);
    let mut out = vec![0u16; ow * oh * 3];
    for row in 0..oh {
        for col in 0..ow {
            let (r, c) = (fw as f64 + (row as f64 - col as f64) * step, (row + col) as f64 * step);
            let (ur, uc) = (r.floor(), c.floor());
            if ur < 0.0 || ur as usize + 1 >= h || uc as usize + 1 >= w {
                continue;
            }
            let (fr, fc, i) = (r - ur, c - uc, (ur as usize * w + uc as usize) * 3);
            for k in 0..3 {
                let p = |o: usize| f64::from(rgb[i + o * 3 + k]);
                let v = (p(0) * (1.0 - fc) + p(1) * fc) * (1.0 - fr) + (p(w) * (1.0 - fc) + p(w + 1) * fc) * fr;
                out[(row * ow + col) * 3 + k] = (v + 0.5) as u16;
            }
        }
    }
    (out, ow, oh)
}

/// The sensor plane and develop settings of a RAF, its TIFF orientation and, for SuperCCD, the
/// diagonal for `unrotate`.
pub(super) fn sensor(b: &[u8]) -> Result<(Sensor, Develop, u32, Option<usize>), String> {
    Ok(sensor_of(parse(b)?))
}

fn sensor_of(f: Fuji) -> (Sensor, Develop, u32, Option<usize>) {
    let range = (f.white - f.black).max(1.0);
    let v: Vec<f32> = f.data.iter().map(|s| (f32::from(*s) - f.black) / range).collect();
    let wb = f.wb.unwrap_or_else(|| {
        // Gray world over the unclipped samples.
        let (mut sum, mut cnt) = ([0f64; 3], [0f64; 3]);
        for (i, x) in v.iter().enumerate() {
            if *x < 0.95 {
                let c = f.cfa.at(i / f.w, i % f.w);
                sum[c] += f64::from(x.max(0.0));
                cnt[c] += 1.0;
            }
        }
        let mean = [0, 1, 2].map(|c| if cnt[c] > 0.0 && sum[c] > 0.0 { sum[c] / cnt[c] } else { 1.0 });
        let hi = mean.iter().copied().fold(0.0, f64::max);
        mean.map(|m| (hi / m) as f32)
    });
    let id = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    (Sensor { w: f.w, h: f.h, spp: 1, v, cfa: Some(f.cfa) }, Develop { wb, m: id, gain: 1.0 }, f.orient, f.diag)
}

/// A RAF decoded in steps that can run elsewhere: the blocks of a compressed stream (`block_input`
/// through `raf_block`, then `put_block`), `develop` to the sensor plane, then the bands of output rows
/// of an X-Trans demosaic (`band_input` through `xtrans_band`, then `put_band`). `develop` and `finish`
/// compute what was not put, so the image equals `decode`'s.
pub struct Split {
    head: Option<Head<'static>>,
    model: String,
    dev: Option<Bands>,
}

impl Split {
    pub fn new(b: &[u8]) -> Result<Split, String> {
        if !b.starts_with(MAGIC) {
            return Err("not a RAF file".into());
        }
        // The RAF header names the model at byte 28.
        let model = b.get(28..60).map_or(String::new(), |m| String::from_utf8_lossy(m.split(|c| *c == 0).next().unwrap_or_default()).trim().to_string());
        Ok(Split { head: Some(parse_head(b)?.into_owned()), model, dev: None })
    }

    fn stream(&self) -> Option<&Stream<'static>> {
        match &self.head.as_ref()?.samples {
            Samples::Stream(s) => Some(s),
            Samples::Plain(_) => None,
        }
    }

    /// The compressed blocks still to decode (none after `develop`).
    pub fn blocks(&self) -> usize {
        self.stream().map_or(0, |s| s.at.len())
    }

    /// The stream header, block sizes and bases `raf_block` needs.
    pub fn block_head(&self) -> &[u8] {
        self.stream().map_or(&[][..], |s| &s.d[..s.at.first().map_or(0, |a| a.0)])
    }

    pub fn block_input(&self, i: usize) -> Result<&[u8], String> {
        let s = self.stream().filter(|s| i < s.at.len()).ok_or("no such RAF block")?;
        Ok(&s.d[s.at[i].0..][..s.at[i].1])
    }

    /// The color pattern of the stream (2x2 or 6x6) `raf_block` needs.
    pub fn block_pattern(&self) -> &[u8] {
        self.head.as_ref().map_or(&[][..], |h| &h.cfa.p)
    }

    /// Stores the `raf_block` result of block `i`.
    pub fn put_block(&mut self, i: usize, cols: &[u16]) -> Result<(), String> {
        let Some(Head { samples: Samples::Stream(s), .. }) = &mut self.head else { return Err("no such RAF block".into()) };
        if i >= s.at.len() {
            return Err("no such RAF block".into());
        }
        if cols.len() != s.hd.h * BLOCK.min(s.hd.w - i * BLOCK) {
            return Err("the RAF block has the wrong size".into());
        }
        s.cols[i] = Some(cols.to_vec());
        Ok(())
    }

    /// Decodes the blocks not put and makes the sensor plane the bands read.
    pub fn develop(&mut self) -> Result<(), String> {
        if let Some(head) = self.head.take() {
            let (s, mut d, orient, diag) = sensor_of(head.finish()?);
            // `sensor_of` already set the as-shot white balance.
            color(&mut d, &Camera { make: "Fujifilm".into(), model: std::mem::take(&mut self.model), wb: None });
            let bands = if s.cfa.as_ref().is_some_and(|p| p.n == 6) && xtrans::fits(s.w, s.h) { s.h.div_ceil(xtrans::BAND) } else { 0 };
            self.dev = Some(Bands { s, d, orient, diag, rgb: Vec::new(), done: vec![false; bands] });
        }
        Ok(())
    }

    fn dev(&self) -> Result<&Bands, String> {
        self.dev.as_ref().ok_or_else(|| "the RAF is not developed".into())
    }

    /// The sensor width and height (after `develop`).
    pub fn size(&self) -> Result<(usize, usize), String> {
        self.dev().map(|b| (b.s.w, b.s.h))
    }

    /// The X-Trans bands (none before `develop`).
    pub fn bands(&self) -> usize {
        self.dev.as_ref().map_or(0, |b| b.done.len())
    }

    /// The output rows `y0..y1` of band `i`.
    pub fn rows(&self, i: usize) -> Result<(usize, usize), String> {
        self.dev()?.rows(i)
    }

    /// The mosaic rows band `i` reads (for `xtrans_band`).
    pub fn band_input(&self, i: usize) -> Result<&[f32], String> {
        let b = self.dev()?;
        let (y0, y1) = b.rows(i)?;
        let (r0, r1) = xtrans::band_rows(b.s.h, y0, y1);
        Ok(&b.s.v[r0 * b.s.w..r1 * b.s.w])
    }

    /// The 6x6 pattern (0 red, 1 green, 2 blue) and white balance `xtrans_band` needs.
    pub fn pattern(&self) -> Result<(&[u8], [f32; 3]), String> {
        self.dev().map(|b| (b.s.cfa.as_ref().map_or(&[][..], |p| &p.p[..]), b.d.wb))
    }

    /// Stores the `xtrans_band` result of band `i`.
    pub fn put_band(&mut self, i: usize, data: &[f32]) -> Result<(), String> {
        let b = self.dev.as_mut().ok_or("the RAF is not developed")?;
        let (y0, y1) = b.rows(i)?;
        let (o, n) = (y0 * b.s.w * 3, (y1 - y0) * b.s.w * 3);
        if data.len() != n {
            return Err("the X-Trans band has the wrong size".into());
        }
        b.rgb.resize(b.s.w * b.s.h * 3, 0.0);
        b.rgb[o..o + n].copy_from_slice(data);
        b.done[i] = true;
        Ok(())
    }

    /// The developed image, decoding and demosaicing what was not put.
    pub fn finish(mut self) -> Result<Raw, String> {
        self.develop()?;
        let mut b = self.dev.take().ok_or("the RAF is not developed")?;
        let (w, h) = (b.s.w, b.s.h);
        let rgb = match &b.s.cfa {
            Some(p) if !b.done.is_empty() => {
                b.rgb.resize(w * h * 3, 0.0);
                for i in 0..b.done.len() {
                    if !b.done[i] {
                        let (y0, y1) = b.rows(i)?;
                        let (r0, r1) = xtrans::band_rows(h, y0, y1);
                        xtrans::demosaic_into(&b.s.v[r0 * w..r1 * w], w, h, p, b.d.wb, y0, y1, &mut b.rgb[y0 * w * 3..y1 * w * 3]);
                    }
                }
                render_with(&b.s, &b.d, Some(&b.rgb))
            }
            _ => render(&b.s, &b.d),
        };
        let (rgb, w, h) = unrotate(rgb, w, h, b.diag);
        let (rgb, w, h) = orient(rgb, w, h, b.orient);
        Ok(Raw { w, h, rgb })
    }
}

/// The developed sensor plane of a `Split` and its X-Trans bands (the demosaic allocated by the first).
struct Bands {
    s: Sensor,
    d: Develop,
    orient: u32,
    diag: Option<usize>,
    rgb: Vec<f32>,
    done: Vec<bool>,
}

impl Bands {
    fn rows(&self, i: usize) -> Result<(usize, usize), String> {
        if i >= self.done.len() {
            return Err("no such X-Trans band".into());
        }
        Ok((i * xtrans::BAND, ((i + 1) * xtrans::BAND).min(self.s.h)))
    }
}

/// Block `index` of a compressed RAF stream from `Split::block_head`, `block_input` and `block_pattern`:
/// its columns, all rows, for `put_block`.
pub fn raf_block(head: &[u8], bits: &[u8], pattern: &[u8], index: usize) -> Result<Vec<u16>, String> {
    let bad = || "invalid RAF block".to_string();
    let hd = comp_header(head).ok_or_else(bad)?;
    let n = match pattern.len() {
        4 => 2,
        36 => 6,
        _ => return Err(bad()),
    };
    if index >= hd.blocks || hd.xtrans != (n == 6) || pattern.iter().any(|c| *c > 2) || hd.w.checked_mul(hd.h).is_none_or(|n| n > 1 << 28) {
        return Err(bad());
    }
    let (at, stride) = bases_at(&hd);
    if be32(head, 16 + index * 4)? != bits.len() || (!hd.lossless && head.len() < at + hd.blocks * stride) {
        return Err(bad());
    }
    decode_block(&hd, head, bits, &Cfa { n, p: pattern.to_vec() }, index)
}

/// The demosaic of output rows `y0..y1` (band boundaries of `Split`) of a `w` x `h` X-Trans mosaic, from
/// its rows that `Split::band_input` gives; `cfa` the 6x6 pattern and `wb` the white balance of `Split::pattern`.
pub fn xtrans_band(rows: &[f32], w: usize, h: usize, cfa: &[u8], wb: [f32; 3], y0: usize, y1: usize) -> Result<Vec<f32>, String> {
    let bad = || "invalid X-Trans band".to_string();
    let edge = |y: usize| y % xtrans::BAND == 0 || y == h;
    if !xtrans::fits(w, h) || cfa.len() != 36 || cfa.iter().any(|c| *c > 2) || y0 >= y1 || y1 > h || !edge(y0) || !edge(y1) {
        return Err(bad());
    }
    w.checked_mul(h).and_then(|n| n.checked_mul(3)).ok_or_else(bad)?;
    let (r0, r1) = xtrans::band_rows(h, y0, y1);
    if (r1 - r0).checked_mul(w) != Some(rows.len()) {
        return Err(bad());
    }
    let mut out = vec![0f32; (y1 - y0) * w * 3];
    xtrans::demosaic_into(rows, w, h, &Cfa { n: 6, p: cfa.to_vec() }, wb, y0, y1, &mut out);
    Ok(out)
}

// ---- Compressed RAF (lossless and lossy) ----

const BLOCK: usize = 0x300;
const MIN_VALUE: i32 = 0x40;
// Line buffers per 6-row group: 5 red, 8 green, 5 blue; the first two of each color hold the previous group.
const R0: usize = 0;
const G0: usize = 5;
const B0: usize = 13;
const LINES: usize = 18;

/// The 16-byte big-endian header in front of the compressed data.
struct Header {
    xtrans: bool,
    lossless: bool,
    bits: u32,
    h: usize,
    w: usize,
    blocks: usize,
}

fn comp_header(d: &[u8]) -> Option<Header> {
    let h = get(d, 0, 16).ok()?;
    let u = |o: usize| usize::from(u16::from_be_bytes([h[o], h[o + 1]]));
    let (rows, rounded, w, blocks, lines) = (u(5), u(7), u(9), usize::from(h[13]), u(14));
    // Byte 2 is 1 for lossless and 0 for lossy streams.
    let ok = u(0) == 0x4953 && h[2] <= 1 && matches!(h[3], 0 | 16) && matches!(h[4], 12 | 14 | 16) && u(11) == BLOCK;
    let ok = ok && rows >= 6 && rows % 6 == 0 && lines == rows / 6 && blocks > 0 && rounded == blocks * BLOCK && w > (blocks - 1) * BLOCK && w <= rounded;
    ok.then_some(Header { xtrans: h[3] == 16, lossless: h[2] == 1, bits: u32::from(h[4]), h: rows, w, blocks })
}

fn log2ceil(v: i32) -> u32 {
    if v <= 0 { 0 } else { (32 - (v as u32 - 1).leading_zeros()).max(1) }
}

/// A quantization table: the thresholds that sort neighbour differences into classes -4..=4, and the step
/// (2 * base + 1) between coded sample values.
struct Qt {
    qp: [i32; 4],
    base: i32,
    // Lossy flat-area tables apply while the summed neighbour differences stay at or below this.
    max_grad: i32,
    mult: i32,
    total: i32,
    bits: u32,
}

impl Qt {
    fn new(qp: [i32; 4], base: i32, max_grad: i32, mult: i32, max: i32) -> Qt {
        let total = (max + 2 * base) / (2 * base + 1) + 1;
        Qt { qp, base, max_grad, mult, total, bits: log2ceil(total) }
    }
    /// The table for a line with quantization base `base` (0 for lossless data).
    fn main(max: i32, base: i32) -> Qt {
        let mut qp = [base, 3 * base + 0x12, 5 * base + 0x43, 7 * base + 0x114];
        if qp[1] > max || qp[1] < base + 1 {
            qp[1] = base + 1;
        }
        if qp[2] < qp[1] || qp[2] > max {
            qp[2] = qp[1];
        }
        if qp[3] < qp[2] || qp[3] > max {
            qp[3] = qp[2];
        }
        Qt::new(qp, base, 0, 9, max)
    }
    /// The three fixed tables of lossy data for flat areas.
    fn flat(max: i32) -> Vec<Qt> {
        [(0x12, 0x43, 0x114), (0x15, 0x48, 0x11B), (0x18, 0x4D, 0x122)]
            .into_iter()
            .zip(0..)
            .map(|((a, b, c), k)| {
                let q1 = if max >= a { a } else { k + 1 };
                let q2 = if max >= b { b } else { q1 };
                Qt::new([k, q1, q2, if max >= c { c } else { q2 }], k, 5 + k, 3, max)
            })
            .collect()
    }
    fn q(&self, d: i32) -> i32 {
        let a = d.abs();
        let c = if a >= self.qp[3] {
            4
        } else if a >= self.qp[2] {
            3
        } else if a >= self.qp[1] {
            2
        } else if a > self.qp[0] {
            1
        } else {
            0
        };
        if d < 0 { -c } else { c }
    }
}

fn max_diff(total: i32) -> i32 {
    ((total + 0x20) >> 6).max(2)
}

struct Params {
    xtrans: bool,
    lw: usize,
    max: i32,
    // Unary prefixes at or above `max_bits - table bits - 1` escape to a plain value.
    max_bits: i32,
    flat: Vec<Qt>,
}

impl Params {
    fn new(xtrans: bool, bits: u32, lossless: bool) -> Params {
        let max = (1i32 << bits) - 1;
        let flat = if lossless { Vec::new() } else { Qt::flat(max) };
        Params { xtrans, lw: if xtrans { BLOCK * 2 / 3 } else { BLOCK / 2 }, max, max_bits: 4 * log2ceil(max + 1) as i32, flat }
    }
}

/// Adaptive (sum, count) pairs per gradient class, for the main table and the three flat tables.
#[derive(Clone, Copy)]
struct Grads {
    main: [(i32, i32); 41],
    flat: [[(i32, i32); 5]; 3],
}

/// The decoding state of one block: line buffers, the current main table and the gradient sets.
struct Block {
    buf: Vec<u16>,
    main: Qt,
    even: [Grads; 3],
    odd: [Grads; 3],
}

impl Block {
    fn new(p: &Params) -> Block {
        let main = Qt::main(p.max, 0);
        let mut flat = [[(0, 1); 5]; 3];
        for (f, q) in flat.iter_mut().zip(&p.flat) {
            *f = [(max_diff(q.total), 1); 5];
        }
        let g = Grads { main: [(max_diff(main.total), 1); 41], flat };
        Block { buf: vec![0u16; LINES * (p.lw + 2)], main, even: [g; 3], odd: [g; 3] }
    }
    // Lossy data switches the main table per 6-row group; a new base resets its gradients.
    fn base(&mut self, p: &Params, base: i32, first: bool) {
        if first || base != self.main.base {
            self.main = Qt::main(p.max, base);
            let g = [(max_diff(self.main.total), 1); 41];
            self.even.iter_mut().chain(self.odd.iter_mut()).for_each(|s| s.main = g);
        }
    }
}

/// The entropy side of the codec: yields the signed difference coded for one sample.
trait Coder {
    // `k` low bits follow the unary prefix; `pred` is the prediction, negated when `neg`.
    fn diff(&mut self, p: &Params, q: &Qt, k: u32, line: usize, pos: usize, pred: i32, neg: bool) -> Result<i32, String>;
}

struct BitIn<'a> {
    b: &'a [u8],
    pos: usize,
    bit: u32,
}

impl BitIn<'_> {
    fn bit(&mut self) -> Result<i32, String> {
        let v = (*self.b.get(self.pos).ok_or(TRUNC)? >> (7 - self.bit)) & 1;
        self.bit += 1;
        if self.bit == 8 {
            (self.bit, self.pos) = (0, self.pos + 1);
        }
        Ok(i32::from(v))
    }
    fn read(&mut self, n: u32) -> Result<i32, String> {
        (0..n).try_fold(0, |a, _| Ok((a << 1) | self.bit()?))
    }
}

impl Coder for BitIn<'_> {
    fn diff(&mut self, p: &Params, q: &Qt, k: u32, _: usize, _: usize, _: i32, _: bool) -> Result<i32, String> {
        let mut zeros = 0;
        while self.bit()? == 0 {
            zeros += 1;
        }
        let code = if zeros < p.max_bits - q.bits as i32 - 1 { (zeros << k) + self.read(k)? } else { self.read(q.bits)? + 1 };
        if code >= q.total {
            return Err("the compressed RAF data is corrupt".into());
        }
        Ok(if code & 1 == 1 { -1 - code / 2 } else { code / 2 })
    }
}

fn bit_diff(v1: i32, v2: i32) -> u32 {
    let mut k = 0;
    if v2 < v1 {
        while k <= 14 {
            k += 1;
            if (v2 << k) >= v1 {
                break;
            }
        }
    }
    k
}

// The table and gradient set for a sample whose summed neighbour differences are `sum`: a flat table of
// lossy data when the line's base allows it, else the main one.
fn pick<'a>(p: &'a Params, main: &'a Qt, g: &'a mut Grads, sum: i32) -> (&'a Qt, &'a mut [(i32, i32)]) {
    for (i, t) in p.flat.iter().enumerate() {
        if main.base > i as i32 && sum <= t.max_grad {
            return (t, &mut g.flat[i]);
        }
    }
    (main, &mut g.main)
}

#[allow(clippy::too_many_arguments)]
fn sample<C: Coder>(c: &mut C, p: &Params, q: &Qt, g: &mut (i32, i32), buf: &mut [u16], line: usize, pos: usize, pred: i32, grad: i32) -> Result<(), String> {
    let d = c.diff(p, q, bit_diff(g.0, g.1), line, pos, pred, grad < 0)?;
    g.0 += d.abs();
    if g.1 == MIN_VALUE {
        (g.0, g.1) = (g.0 >> 1, g.1 >> 1);
    }
    g.1 += 1;
    let m = 2 * q.base + 1;
    let mut v = if grad < 0 { pred - d * m } else { pred + d * m };
    if v < -q.base {
        v += q.total * m;
    } else if v > q.base + p.max {
        v -= q.total * m;
    }
    buf[line * (p.lw + 2) + 1 + pos] = v.clamp(0, p.max) as u16;
    Ok(())
}

// X-Trans positions that are interpolated, not coded: every even one on the lines of the rows with two
// pixels of a color per six (first red and blue lines, third and sixth green), alternating even ones on
// the other red and blue lines.
fn interpolated(p: &Params, line: usize, pos: usize) -> bool {
    p.xtrans
        && match line {
            2 | 9 | 12 | 15 => true,
            3 | 17 => pos & 3 == 0,
            4 | 16 => pos & 3 == 2,
            _ => false,
        }
}

fn even<C: Coder>(c: &mut C, p: &Params, main: &Qt, buf: &mut [u16], line: usize, pos: usize, g: &mut Grads) -> Result<(), String> {
    let w2 = p.lw + 2;
    let i = line * w2 + 1 + pos;
    let (rb, rc, rd, rf) = (i32::from(buf[i - w2]), i32::from(buf[i - w2 - 1]), i32::from(buf[i - w2 + 1]), i32::from(buf[i - 2 * w2]));
    let (cb, fb, db) = ((rc - rb).abs(), (rf - rb).abs(), (rd - rb).abs());
    let interp = if cb > fb && cb > db {
        rf + rd + 2 * rb
    } else if db > cb && db > fb {
        rf + rc + 2 * rb
    } else {
        rd + rc + 2 * rb
    };
    if interpolated(p, line, pos) {
        buf[i] = (interp >> 2) as u16;
        return Ok(());
    }
    let (q, set) = pick(p, main, g, fb + cb);
    let grad = q.mult * q.q(rb - rf) + q.q(rc - rb);
    sample(c, p, q, &mut set[grad.unsigned_abs() as usize], buf, line, pos, interp >> 2, grad)
}

fn odd<C: Coder>(c: &mut C, p: &Params, main: &Qt, buf: &mut [u16], line: usize, pos: usize, g: &mut Grads) -> Result<(), String> {
    let w2 = p.lw + 2;
    let i = line * w2 + 1 + pos;
    let (ra, rb, rc, rd, rg) = (i32::from(buf[i - 1]), i32::from(buf[i - w2]), i32::from(buf[i - w2 - 1]), i32::from(buf[i - w2 + 1]), i32::from(buf[i + 1]));
    let (q, set) = pick(p, main, g, (rc - ra).abs() + (rb - rc).abs());
    let grad = q.mult * q.q(rb - rc) + q.q(rc - ra);
    let interp = if (rb > rc && rb > rd) || (rb < rc && rb < rd) { (rg + ra + 2 * rb) >> 2 } else { (ra + rg) >> 1 };
    sample(c, p, q, &mut set[grad.unsigned_abs() as usize], buf, line, pos, interp, grad)
}

// The edge padding of each new line of the color holding `line` repeats the line above it.
fn extend(p: &Params, buf: &mut [u16], line: usize) {
    let w2 = p.lw + 2;
    let (first, last) = if line < G0 { (R0 + 2, G0 - 1) } else if line < B0 { (G0 + 2, B0 - 1) } else { (B0 + 2, LINES - 1) };
    for l in first..=last {
        buf[l * w2] = buf[(l - 1) * w2 + 1];
        buf[l * w2 + p.lw + 1] = buf[(l - 1) * w2 + p.lw];
    }
}

/// Codes one 6-row group into the line buffers: six passes over a (line, line, gradient set) triple,
/// odd positions trailing the even ones.
fn group<C: Coder>(c: &mut C, p: &Params, st: &mut Block) -> Result<(), String> {
    let passes = [(R0 + 2, G0 + 2, 0), (G0 + 3, B0 + 2, 1), (R0 + 3, G0 + 4, 2), (G0 + 5, B0 + 3, 0), (R0 + 4, G0 + 6, 1), (G0 + 7, B0 + 4, 2)];
    let Block { buf, main, even: ge, odd: go } = st;
    for (a, b, gi) in passes {
        let (mut e, mut o) = (0, 1);
        while e < p.lw || o < p.lw {
            if e < p.lw {
                even(c, p, main, buf, a, e, &mut ge[gi])?;
                even(c, p, main, buf, b, e, &mut ge[gi])?;
                e += 2;
            }
            if e > 8 {
                odd(c, p, main, buf, a, o, &mut go[gi])?;
                odd(c, p, main, buf, b, o, &mut go[gi])?;
                o += 2;
            }
        }
        extend(p, buf, a);
        extend(p, buf, b);
    }
    Ok(())
}

// The line buffer and position holding pixel `x` of row `r` (0..6) within a block.
fn slot(p: &Params, cfa: &Cfa, r: usize, x: usize) -> (usize, usize) {
    let line = match cfa.at(r, x) {
        0 => R0 + 2 + r / 2,
        2 => B0 + 2 + r / 2,
        _ => G0 + 2 + r,
    };
    (line, if p.xtrans { (((x * 2 / 3) & !1) | ((x % 3) & 1)) + (x % 3) / 2 } else { x / 2 })
}

// Moves the decoded group into the previous-group lines and clears the new ones.
fn advance(p: &Params, buf: &mut [u16]) {
    let w2 = p.lw + 2;
    for (dst, src) in [(R0, R0 + 3), (R0 + 1, R0 + 4), (G0, G0 + 6), (G0 + 1, G0 + 7), (B0, B0 + 3), (B0 + 1, B0 + 4)] {
        buf.copy_within(src * w2..(src + 1) * w2, dst * w2);
    }
    for (first, n) in [(R0 + 2, 3), (G0 + 2, 6), (B0 + 2, 3)] {
        buf[first * w2..(first + n) * w2].fill(0);
        buf[first * w2] = buf[(first - 1) * w2 + 1];
        buf[first * w2 + p.lw + 1] = buf[(first - 1) * w2 + p.lw];
    }
}

#[cfg(test)]
fn decompress(hd: &Header, d: &[u8], cfa: &Cfa) -> Result<Vec<u16>, String> {
    let mut out = vec![0u16; hd.w * hd.h];
    for (blk, (o, n)) in blocks(hd, d)?.into_iter().enumerate() {
        place(hd, &mut out, blk, &decode_block(hd, d, &d[o..o + n], cfa, blk)?);
    }
    Ok(out)
}

// Block sizes, then (lossy) one quantization base per 6-row group and block, each padded to 16 bytes:
// where the bases start and the stride of a block's bases.
fn bases_at(hd: &Header) -> (usize, usize) {
    (16 + (hd.blocks * 4).div_ceil(16) * 16, (hd.h / 6).div_ceil(16) * 16)
}

/// The byte offset and size of each block of compressed stream `d`.
fn blocks(hd: &Header, d: &[u8]) -> Result<Vec<(usize, usize)>, String> {
    let n = hd.w.checked_mul(hd.h).filter(|n| *n <= 1 << 28).ok_or("the raw image is too large")?;
    if d.len().saturating_mul(8) < n {
        return Err(TRUNC.into());
    }
    let (mut off, stride) = bases_at(hd);
    if !hd.lossless {
        off += get(d, off, hd.blocks * stride)?.len();
    }
    (0..hd.blocks)
        .map(|blk| {
            let size = be32(d, 16 + blk * 4)?;
            get(d, off, size)?;
            off += size;
            Ok((off - size, size))
        })
        .collect()
}

/// Columns `blk * BLOCK..` (all rows, `BLOCK` wide or to the edge) of the stream whose header, block
/// sizes and bases start `head`, from the block's bytes `bits`.
fn decode_block(hd: &Header, head: &[u8], bits: &[u8], cfa: &Cfa, blk: usize) -> Result<Vec<u16>, String> {
    let p = Params::new(hd.xtrans, hd.bits, hd.lossless);
    let (at, stride) = bases_at(hd);
    let lines = hd.h / 6;
    let bases = if hd.lossless { &[][..] } else { get(head, at, hd.blocks * stride)? };
    let mut bits = BitIn { b: bits, pos: 0, bit: 0 };
    let bw = BLOCK.min(hd.w - blk * BLOCK);
    let mut out = vec![0u16; hd.h * bw];
    let mut st = Block::new(&p);
    for g in 0..lines {
        if !hd.lossless {
            st.base(&p, i32::from(bases[blk * stride + g]), g == 0);
        }
        group(&mut bits, &p, &mut st)?;
        for r in 0..6 {
            let row = &mut out[(g * 6 + r) * bw..][..bw];
            for (x, v) in row.iter_mut().enumerate() {
                let (line, pos) = slot(&p, cfa, r, x);
                *v = st.buf[line * (p.lw + 2) + 1 + pos];
            }
        }
        advance(&p, &mut st.buf);
    }
    Ok(out)
}

// Copies the `decode_block` columns of block `blk` into the image.
fn place(hd: &Header, out: &mut [u16], blk: usize, cols: &[u16]) {
    let bw = BLOCK.min(hd.w - blk * BLOCK);
    for (row, src) in out.chunks_exact_mut(hd.w).zip(cols.chunks_exact(bw)) {
        row[blk * BLOCK..][..bw].copy_from_slice(src);
    }
}

#[cfg(test)]
#[path = "raw_fuji_tests.rs"]
mod tests;
