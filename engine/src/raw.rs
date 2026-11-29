//! Camera raw files: DNG and the TIFF-based raws (CR2, NEF, ARW, PEF, ORF) whose sensor data is
//! uncompressed or lossless JPEG, developed to 16-bit sRGB with the Camera Raw Filter controls.

use std::collections::{HashMap, HashSet};

use crate::doc::{Document, TILE};
use crate::filters::{self, Ctx, Filter, Plane};
use crate::raw_codecs;

const TRUNC: &str = "the raw file is truncated";

#[path = "raw_fuji.rs"]
mod fuji;

/// The developed image: sRGB-encoded RGB, 0..65535, white balance as shot.
pub struct Raw {
    pub w: usize,
    pub h: usize,
    pub rgb: Vec<u16>,
}

#[derive(Clone, Copy)]
struct Entry {
    typ: u16,
    count: usize,
    off: usize,
}
type Ifd = HashMap<u16, Entry>;

struct Tiff<'a> {
    b: &'a [u8],
    le: bool,
}

fn type_size(t: u16) -> usize {
    match t {
        3 | 8 => 2,
        4 | 9 | 11 | 13 => 4,
        5 | 10 | 12 => 8,
        _ => 1,
    }
}

impl<'a> Tiff<'a> {
    fn bytes(&self, o: usize, n: usize) -> Result<&'a [u8], String> {
        self.b.get(o..o.checked_add(n).ok_or(TRUNC)?).ok_or_else(|| TRUNC.into())
    }
    fn u16(&self, o: usize) -> Result<u16, String> {
        let s: [u8; 2] = self.bytes(o, 2)?.try_into().unwrap();
        Ok(if self.le { u16::from_le_bytes(s) } else { u16::from_be_bytes(s) })
    }
    fn u32(&self, o: usize) -> Result<u32, String> {
        let s: [u8; 4] = self.bytes(o, 4)?.try_into().unwrap();
        Ok(if self.le { u32::from_le_bytes(s) } else { u32::from_be_bytes(s) })
    }

    fn ifd(&self, o: usize) -> Result<(Ifd, usize), String> {
        let n = self.u16(o)? as usize;
        let mut m = Ifd::new();
        for i in 0..n {
            let e = o + 2 + i * 12;
            let (tag, typ, count) = (self.u16(e)?, self.u16(e + 2)?, self.u32(e + 4)? as usize);
            let size = type_size(typ).saturating_mul(count);
            let off = if size <= 4 { e + 8 } else { self.u32(e + 8)? as usize };
            m.insert(tag, Entry { typ, count, off });
        }
        Ok((m, self.u32(o + 2 + n * 12)? as usize))
    }

    fn nums(&self, e: Entry) -> Result<Vec<f64>, String> {
        let s = type_size(e.typ);
        self.bytes(e.off, s.saturating_mul(e.count))?;
        (0..e.count)
            .map(|i| {
                let o = e.off + i * s;
                Ok(match e.typ {
                    1 | 7 => f64::from(self.b[o]),
                    6 => f64::from(self.b[o] as i8),
                    3 => f64::from(self.u16(o)?),
                    8 => f64::from(self.u16(o)? as i16),
                    4 | 13 => f64::from(self.u32(o)?),
                    9 => f64::from(self.u32(o)? as i32),
                    5 => f64::from(self.u32(o)?) / f64::from(self.u32(o + 4)?.max(1)),
                    10 => f64::from(self.u32(o)? as i32) / f64::from((self.u32(o + 4)? as i32).max(1)),
                    11 => f64::from(f32::from_bits(self.u32(o)?)),
                    12 => {
                        let v = u64::from(self.u32(o)?) | (u64::from(self.u32(o + 4)?) << 32);
                        let v = if self.le { v } else { v.rotate_left(32) };
                        f64::from_bits(v)
                    }
                    t => return Err(format!("unsupported TIFF value type {t}")),
                })
            })
            .collect()
    }

    fn tag(&self, ifd: &Ifd, k: u16) -> Option<Vec<f64>> {
        ifd.get(&k).and_then(|e| self.nums(*e).ok()).filter(|v| !v.is_empty())
    }
    fn one(&self, ifd: &Ifd, k: u16) -> Option<f64> {
        self.tag(ifd, k).map(|v| v[0])
    }
}

/// Every IFD of the file: the main chain, SubIFDs and the EXIF IFD (index 0 is IFD0).
fn ifds(t: &Tiff, first: usize) -> Result<Vec<Ifd>, String> {
    let (mut out, mut seen, mut todo) = (Vec::new(), HashSet::new(), vec![(first, true)]);
    while let Some((o, chain)) = todo.pop() {
        if o == 0 || !seen.insert(o) || out.len() > 64 {
            continue;
        }
        let (ifd, next) = t.ifd(o)?;
        for k in [330u16, 34665] {
            for v in t.tag(&ifd, k).unwrap_or_default().into_iter().rev() {
                todo.push((v as usize, false));
            }
        }
        if chain {
            todo.insert(0, (next, true));
        }
        out.push(ifd);
    }
    Ok(out)
}

// ---- Lossless JPEG (ITU T.81 process 14) ----

struct Bits<'a> {
    b: &'a [u8],
    p: usize,
    acc: u64,
    n: u32,
    end: bool,
}

impl Bits<'_> {
    fn fill(&mut self) {
        while self.n <= 56 {
            let mut v = 0;
            if !self.end && self.p < self.b.len() {
                v = self.b[self.p];
                if v == 0xFF {
                    if self.b.get(self.p + 1) == Some(&0) {
                        self.p += 2;
                    } else {
                        (v, self.end) = (0, true);
                    }
                } else {
                    self.p += 1;
                }
            }
            self.acc = (self.acc << 8) | u64::from(v);
            self.n += 8;
        }
    }
    fn bits(&mut self, s: u32) -> u32 {
        if self.n < s {
            self.fill();
        }
        self.n -= s;
        ((self.acc >> self.n) & ((1u64 << s) - 1)) as u32
    }
    // Skips to the data after the next RSTn marker.
    fn restart(&mut self) {
        (self.acc, self.n) = (0, 0);
        while self.p + 1 < self.b.len() && !(self.b[self.p] == 0xFF && (0xD0..=0xD7).contains(&self.b[self.p + 1])) {
            self.p += 1;
        }
        self.p += 2;
        self.end = false;
    }
}

struct Huff {
    maxcode: [i32; 17],
    mincode: [i32; 17],
    valptr: [usize; 17],
    vals: Vec<u8>,
}

impl Huff {
    fn new(counts: &[u8], vals: &[u8]) -> Huff {
        let mut h = Huff { maxcode: [-1; 17], mincode: [0; 17], valptr: [0; 17], vals: vals.to_vec() };
        let (mut code, mut k) = (0i32, 0usize);
        for l in 1..=16 {
            let n = counts[l - 1] as usize;
            (h.valptr[l], h.mincode[l]) = (k, code);
            code += n as i32;
            k += n;
            h.maxcode[l] = if n > 0 { code - 1 } else { -1 };
            code <<= 1;
        }
        h
    }
    fn diff(&self, br: &mut Bits) -> Result<i32, String> {
        let mut code = 0i32;
        for l in 1..=16 {
            code = (code << 1) | br.bits(1) as i32;
            if code <= self.maxcode[l] {
                let s = *self.vals.get(self.valptr[l] + (code - self.mincode[l]) as usize).ok_or("invalid lossless JPEG table")? as u32;
                return Ok(match s {
                    0 => 0,
                    16 => 32768,
                    s if s < 16 => {
                        let v = br.bits(s) as i32;
                        if v < 1 << (s - 1) { v - (1 << s) + 1 } else { v }
                    }
                    _ => return Err("invalid lossless JPEG code".into()),
                });
            }
        }
        Err("invalid lossless JPEG code".into())
    }
}

/// A decoded lossless JPEG: `h` rows of `w` interleaved samples (frame width x components).
pub(crate) struct Ljpeg {
    pub w: usize,
    pub h: usize,
    pub data: Vec<u16>,
}

pub(crate) fn ljpeg(b: &[u8]) -> Result<Ljpeg, String> {
    if !b.starts_with(&[0xFF, 0xD8]) {
        return Err("not a lossless JPEG stream".into());
    }
    let be = |o: usize| -> Result<usize, String> { Ok(usize::from(u16::from_be_bytes(b.get(o..o + 2).ok_or(TRUNC)?.try_into().unwrap()))) };
    let (mut i, mut tables, mut restart) = (2usize, [None, None, None, None], 0usize);
    let (mut prec, mut fw, mut fh, mut ids) = (0u32, 0usize, 0usize, Vec::new());
    loop {
        while i < b.len() && b[i] != 0xFF {
            i += 1;
        }
        while i < b.len() && b[i] == 0xFF {
            i += 1;
        }
        let m = *b.get(i).ok_or(TRUNC)?;
        i += 1;
        if m == 0xD9 {
            return Err("the lossless JPEG stream has no scan".into());
        }
        if (0xD0..=0xD8).contains(&m) || m == 0x01 {
            continue;
        }
        let len = be(i)?;
        let seg = b.get(i + 2..i + len.max(2)).ok_or(TRUNC)?;
        match m {
            0xC3 => {
                if seg.len() < 6 {
                    return Err(TRUNC.into());
                }
                (prec, fh, fw) = (u32::from(seg[0]), be(i + 3)?, be(i + 5)?);
                ids = (0..usize::from(seg[5])).map(|k| seg.get(6 + 3 * k).copied().unwrap_or(0)).collect();
            }
            0xC0..=0xCF if m != 0xC4 && m != 0xC8 && m != 0xCC => return Err("only lossless JPEG raw data is supported".into()),
            0xC4 => {
                let mut p = 0;
                while p + 17 <= seg.len() {
                    let total: usize = seg[p + 1..p + 17].iter().map(|v| usize::from(*v)).sum();
                    let vals = seg.get(p + 17..p + 17 + total).ok_or(TRUNC)?;
                    tables[usize::from(seg[p] & 3)] = Some(Huff::new(&seg[p + 1..p + 17], vals));
                    p += 17 + total;
                }
            }
            0xDD => restart = be(i + 2)?,
            0xDA => {
                let ns = usize::from(*seg.first().ok_or(TRUNC)?);
                if prec < 2 || prec > 16 || fw == 0 || fh == 0 || ns != ids.len() || ns == 0 || seg.len() < 4 + 2 * ns {
                    return Err("unsupported lossless JPEG frame".into());
                }
                let mut td = Vec::new();
                for k in 0..ns {
                    let t = tables[usize::from(seg[2 + 2 * k] >> 4)].as_ref().ok_or("the lossless JPEG stream lacks a Huffman table")?;
                    td.push(t);
                }
                let (psv, pt) = (seg[1 + 2 * ns], u32::from(seg[3 + 2 * ns] & 15));
                if pt >= prec {
                    return Err("unsupported lossless JPEG frame".into());
                }
                let w = fw.checked_mul(ns).filter(|w| w.checked_mul(fh).is_some_and(|n| n <= 1 << 30)).ok_or("the lossless JPEG frame is too large")?;
                let mut out = vec![0u16; w * fh];
                let mut br = Bits { b: &b[i + len..], p: 0, acc: 0, n: 0, end: false };
                let init = 1i32 << (prec - pt - 1);
                let (mut rst, mut since) = ((0usize, 0usize), 0usize);
                for row in 0..fh {
                    for col in 0..fw {
                        if restart > 0 && since == restart {
                            br.restart();
                            (rst, since) = ((row, col), 0);
                        }
                        since += 1;
                        for (c, t) in td.iter().enumerate() {
                            let k = row * w + col * ns + c;
                            let pred = if row == rst.0 {
                                if col == rst.1 { init } else { i32::from(out[k - ns]) }
                            } else if col == 0 {
                                i32::from(out[k - w])
                            } else {
                                let (ra, rb, rc) = (i32::from(out[k - ns]), i32::from(out[k - w]), i32::from(out[k - w - ns]));
                                match psv {
                                    2 => rb,
                                    3 => rc,
                                    4 => ra + rb - rc,
                                    5 => ra + ((rb - rc) >> 1),
                                    6 => rb + ((ra - rc) >> 1),
                                    7 => (ra + rb) >> 1,
                                    _ => ra,
                                }
                            };
                            out[k] = (pred + t.diff(&mut br)?) as u16;
                        }
                    }
                }
                if pt > 0 {
                    out.iter_mut().for_each(|v| *v <<= pt);
                }
                return Ok(Ljpeg { w, h: fh, data: out });
            }
            _ => {}
        }
        i += len;
    }
}

// ---- Sensor data ----

// `rows` rows of `n` samples, `bps` bits each: 8 and 16 in the file's byte order, others packed MSB first per row.
fn unpack(b: &[u8], n: usize, rows: usize, bps: usize, le: bool, out: &mut [u16]) {
    match bps {
        8 => out.iter_mut().zip(b).for_each(|(o, v)| *o = u16::from(*v)),
        16 => out.iter_mut().zip(b.chunks_exact(2)).for_each(|(o, v)| *o = if le { u16::from_le_bytes([v[0], v[1]]) } else { u16::from_be_bytes([v[0], v[1]]) }),
        _ => {
            let stride = (n * bps).div_ceil(8);
            for r in 0..rows {
                let Some(row) = b.get(r * stride..(r + 1) * stride) else { return };
                let (mut acc, mut have, mut p) = (0u64, 0usize, 0usize);
                for o in &mut out[r * n..(r + 1) * n] {
                    while have < bps {
                        acc = (acc << 8) | u64::from(row[p]);
                        (have, p) = (have + 8, p + 1);
                    }
                    have -= bps;
                    *o = ((acc >> have) & ((1 << bps) - 1)) as u16;
                }
            }
        }
    }
}

// The data of MakerNote tag `tag`, from the EXIF MakerNote.
fn makernote<'a>(t: &Tiff<'a>, tag: u16) -> Result<Option<&'a [u8]>, String> {
    let all = ifds(t, t.u32(4)? as usize)?;
    Ok(all.iter().find_map(|i| i.get(&37500)).and_then(|e| raw_codecs::makernote_tag(t.b, e.off, t.le, tag)))
}

// Compressed NEF, PEF, ARW2 and ORF strips; None for the layouts `samples` reads itself.
fn compressed(t: &Tiff, ifd: &Ifd, w: usize, h: usize, bps: usize, comp: u32) -> Result<Option<Vec<u16>>, String> {
    let orf = comp == 1 && matches!(t.u16(2), Ok(0x4F52 | 0x5352));
    if !matches!(comp, 34713 | 65535 | 32767 | 1) || (comp == 32767 && bps != 8) || (comp == 1 && !orf) {
        return Ok(None);
    }
    let off = t.one(ifd, 273).ok_or("the raw image has no data")? as usize;
    let count = t.tag(ifd, 279).map_or(usize::MAX, |c| c.iter().map(|v| *v as usize).sum());
    let data = t.b.get(off..).ok_or(TRUNC)?;
    let strip = &data[..count.min(data.len())];
    Ok(Some(match comp {
        34713 => match makernote(t, 0x96)?.or(makernote(t, 0x8C)?) {
            Some(meta) => raw_codecs::nikon(strip, w, h, bps as u32, meta, t.le)?,
            None => return Ok(None),
        },
        65535 => raw_codecs::pentax(strip, w, h, makernote(t, 0x220)?, t.le)?,
        32767 => {
            if count < w.saturating_mul(h) {
                return Err("Sony ARW version 1 compression is not supported".into());
            }
            let all = ifds(t, t.u32(4)? as usize)?;
            let curve = all.iter().find_map(|i| t.tag(i, 0x7010)).filter(|c| c.len() >= 4).map(|c| [c[0] as u16, c[1] as u16, c[2] as u16, c[3] as u16]);
            raw_codecs::sony_arw2(strip, w, h, curve)?
        }
        // Olympus marks its compressed data only by a strip shorter than the unpacked samples.
        _ if count < w.saturating_mul(h).saturating_mul(bps) / 8 => raw_codecs::olympus(data, w, h)?,
        _ => return Ok(None),
    }))
}

// An RW2 raw IFD: the 0x55 magic and the raw data offset (tag 0x118 is MinSampleValue in other TIFFs).
fn is_rw2(t: &Tiff, ifd: &Ifd) -> bool {
    t.u16(2) == Ok(0x55) && ifd.contains_key(&0x118)
}

// Panasonic RW2: sensor size in tags 2 and 3, borders (top, left, bottom, right) in tags 4 to 7, data at tag 0x118.
fn rw2(t: &Tiff, ifd: &Ifd) -> Result<(usize, usize, Vec<u16>), String> {
    if t.one(ifd, 0x2D).is_some_and(|v| v >= 5.0) || t.one(ifd, 0x0A).is_some_and(|v| v != 12.0) {
        return Err("only 12-bit Panasonic raw data up to raw format 4 is supported".into());
    }
    let (w, h) = (t.one(ifd, 2).unwrap_or(0.0) as usize, t.one(ifd, 3).unwrap_or(0.0) as usize);
    let v = raw_codecs::panasonic(t.b.get(t.one(ifd, 0x118).unwrap_or(0.0) as usize..).ok_or(TRUNC)?, w, h)?;
    let at = |k: u16, d: usize| t.one(ifd, k).map_or(d, |v| v as usize);
    // The crop starts on the red site of CFAPattern tag 9 (1 RGGB, 2 GRBG, 3 GBRG, 4 BGGR), so the result is RGGB.
    let (dx, dy) = match t.one(ifd, 9).map(|v| v as u32) {
        Some(2) => (1, 0),
        Some(3) => (0, 1),
        Some(4) => (1, 1),
        _ => (0, 0),
    };
    let (w, h, v) = raw_codecs::crop(&v, w, h, [at(4, 0) + dy, at(5, 0) + dx, at(6, h), at(7, w)])?;
    if w < 2 || h < 2 { Err("unsupported raw image layout".into()) } else { Ok((w, h, v)) }
}

/// The raw IFD's samples, `w * h * spp`, from its strips or tiles (uncompressed, lossless JPEG or a camera codec).
fn samples(t: &Tiff, ifd: &Ifd, w: usize, h: usize, spp: usize) -> Result<Vec<u16>, String> {
    let bps = t.one(ifd, 258).unwrap_or(16.0) as usize;
    let comp = t.one(ifd, 259).unwrap_or(1.0) as u32;
    if let Some(v) = if spp == 1 { compressed(t, ifd, w, h, bps, comp)? } else { None } {
        return Ok(v);
    }
    if !(comp == 1 || comp == 7) || bps == 0 || bps > 16 {
        return Err(format!("raw data with compression {comp} at {bps} bits is not supported"));
    }
    let n = w.checked_mul(h).and_then(|n| n.checked_mul(spp)).filter(|n| *n <= 1 << 30).ok_or("the raw image is too large")?;
    let mut out = vec![0u16; n];
    let tiled = ifd.contains_key(&322);
    let (bw, bh) = if tiled { (t.one(ifd, 322).unwrap_or(0.0) as usize, t.one(ifd, 323).unwrap_or(0.0) as usize) } else { (w, t.one(ifd, 278).map_or(h, |r| (r as usize).min(h))) };
    let (offs, counts) = if tiled { (t.tag(ifd, 324), t.tag(ifd, 325)) } else { (t.tag(ifd, 273), t.tag(ifd, 279)) };
    let (offs, counts) = (offs.ok_or("the raw image has no data")?, counts.unwrap_or_default());
    let blen = bw.checked_mul(bh).and_then(|n| n.checked_mul(spp)).filter(|n| *n > 0 && *n <= 1 << 30).ok_or("invalid raw tile size")?;
    let across = w.div_ceil(bw);
    let mut block = vec![0u16; blen];
    for (k, off) in offs.iter().enumerate() {
        let (x0, y0) = if tiled { ((k % across) * bw, (k / across) * bh) } else { (0, k * bh) };
        if y0 >= h {
            break;
        }
        let rows = if tiled { bh } else { bh.min(h - y0) };
        let avail = t.b.len().saturating_sub(*off as usize);
        let len = counts.get(k).map_or(avail, |c| (*c as usize).min(avail));
        let data = t.bytes(*off as usize, len)?;
        let bn = bw * spp;
        block.fill(0);
        if comp == 7 {
            let j = ljpeg(data)?;
            block.iter_mut().zip(&j.data).for_each(|(o, v)| *o = *v);
        } else {
            unpack(data, bn, rows, bps, t.le, &mut block[..bn * rows]);
        }
        for r in 0..rows.min(h - y0) {
            let cols = bw.min(w - x0) * spp;
            let d = ((y0 + r) * w + x0) * spp;
            out[d..d + cols].copy_from_slice(&block[r * bn..r * bn + cols]);
        }
    }
    Ok(out)
}

// ---- Color ----

type M3 = [[f64; 3]; 3];
const XYZ_FROM_SRGB: M3 = [[0.4124564, 0.3575761, 0.1804375], [0.2126729, 0.7151522, 0.0721750], [0.0193339, 0.1191920, 0.9503041]];
// XYZ (D50) to linear sRGB with Bradford adaptation, for the DNG ForwardMatrix.
const SRGB_FROM_XYZ50: M3 = [[3.1338561, -1.6168667, -0.4906146], [-0.9787684, 1.9161415, 0.0334540], [0.0719453, -0.2289914, 1.4052427]];

fn mul(a: &M3, b: &M3) -> M3 {
    let mut o = [[0.0; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            o[i][j] = (0..3).map(|k| a[i][k] * b[k][j]).sum();
        }
    }
    o
}

fn inv(m: &M3) -> Option<M3> {
    let c = |i: usize, j: usize| m[(i + 1) % 3][(j + 1) % 3] * m[(i + 2) % 3][(j + 2) % 3] - m[(i + 1) % 3][(j + 2) % 3] * m[(i + 2) % 3][(j + 1) % 3];
    let det: f64 = (0..3).map(|j| m[0][j] * c(0, j)).sum();
    if det.abs() < 1e-12 {
        return None;
    }
    let mut o = [[0.0; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            o[j][i] = c(i, j) / det;
        }
    }
    Some(o)
}

fn m3(v: &[f64]) -> Option<M3> {
    (v.len() >= 9).then(|| [[v[0], v[1], v[2]], [v[3], v[4], v[5]], [v[6], v[7], v[8]]])
}

/// The sensor plane after black and white levels: 0..1 per sample, `spp` samples per px.
struct Sensor {
    w: usize,
    h: usize,
    spp: usize,
    v: Vec<f32>,
    // None for LinearRaw.
    cfa: Option<Cfa>,
}

/// A square color filter pattern, 2x2 (Bayer) or 6x6 (X-Trans): color per position, 0 R, 1 G, 2 B.
#[derive(Clone, Debug, PartialEq)]
struct Cfa {
    n: usize,
    p: Vec<u8>,
}

impl Cfa {
    fn at(&self, y: usize, x: usize) -> usize {
        self.p[(y % self.n) * self.n + x % self.n] as usize
    }
}

impl From<[u8; 4]> for Cfa {
    fn from(p: [u8; 4]) -> Cfa {
        Cfa { n: 2, p: p.to_vec() }
    }
}

/// White balance multipliers (smallest 1) and the matrix from balanced camera RGB to linear sRGB.
struct Develop {
    wb: [f32; 3],
    m: M3,
    gain: f32,
}

fn encode_lut() -> Vec<u16> {
    (0..=65535u32)
        .map(|i| {
            let l = f64::from(i) / 65535.0;
            let e = if l <= 0.0031308 { 12.92 * l } else { 1.055 * l.powf(1.0 / 2.4) - 0.055 };
            (e * 65535.0 + 0.5) as u16
        })
        .collect()
}

// Same-color mean demosaic (3x3 for Bayer; 5x5 for 6x6 patterns, shifted inside the image at the borders
// so it always spans a full 3x3 X-Trans cell) and the color pipeline, to sRGB-encoded u16.
fn render(s: &Sensor, d: &Develop) -> Vec<u16> {
    let (w, h) = (s.w, s.h);
    let lut = encode_lut();
    let mut out = vec![0u16; w * h * 3];
    let m = d.m.map(|r| r.map(|v| v as f32));
    for y in 0..h {
        for x in 0..w {
            let mut cam = [0f32; 3];
            match &s.cfa {
                None => cam.copy_from_slice(&s.v[(y * w + x) * s.spp..][..3]),
                Some(p) => {
                    let (mut sum, mut cnt) = ([0f32; 3], [0f32; 3]);
                    let own = p.at(y, x);
                    let span = |v: usize, len: usize| if p.n == 2 { v.saturating_sub(1)..(v + 2).min(len) } else { let lo = v.saturating_sub(2).min(len.saturating_sub(5)); lo..(lo + 5).min(len) };
                    for yy in span(y, h) {
                        for xx in span(x, w) {
                            let c = p.at(yy, xx);
                            if c != own || (yy == y && xx == x) {
                                sum[c] += s.v[yy * w + xx];
                                cnt[c] += 1.0;
                            }
                        }
                    }
                    for c in 0..3 {
                        cam[c] = if c == own { s.v[y * w + x] } else if cnt[c] > 0.0 { sum[c] / cnt[c] } else { 0.0 };
                    }
                }
            }
            let cam = [0, 1, 2].map(|c| (cam[c] * d.gain * d.wb[c]).clamp(0.0, 1.0));
            for c in 0..3 {
                let l = (m[c][0] * cam[0] + m[c][1] * cam[1] + m[c][2] * cam[2]).clamp(0.0, 1.0);
                out[(y * w + x) * 3 + c] = lut[(l * 65535.0 + 0.5) as usize];
            }
        }
    }
    out
}

fn cfa_of(t: &Tiff, ifd: &Ifd) -> Result<Option<Cfa>, String> {
    let dim = t.tag(ifd, 33421).unwrap_or(vec![2.0, 2.0]);
    let n = dim.first().copied().unwrap_or(0.0);
    match t.tag(ifd, 33422) {
        None => Ok(None),
        Some(p) if dim.len() >= 2 && (n == 2.0 || n == 6.0) && dim[1] == n && p.len() >= (n * n) as usize && p[..(n * n) as usize].iter().all(|v| *v <= 2.0) => {
            Ok(Some(Cfa { n: n as usize, p: p[..(n * n) as usize].iter().map(|v| *v as u8).collect() }))
        }
        Some(_) => Err("only 2x2 Bayer and 6x6 X-Trans color filter patterns are supported".into()),
    }
}

// ---- DNG ----

fn dng(t: &Tiff, all: &[Ifd]) -> Result<(Sensor, Develop, Option<[usize; 4]>), String> {
    let ifd0 = &all[0];
    let raw = all
        .iter()
        .filter(|i| t.one(i, 254).unwrap_or(0.0) == 0.0 && matches!(t.one(i, 262).map(|v| v as u32), Some(32803 | 34892)))
        .max_by_key(|i| (t.one(i, 256).unwrap_or(0.0) * t.one(i, 257).unwrap_or(0.0)) as u64)
        .ok_or("the DNG file has no raw image")?;
    let (fw, fh) = (t.one(raw, 256).unwrap_or(0.0) as usize, t.one(raw, 257).unwrap_or(0.0) as usize);
    let linear = t.one(raw, 262) == Some(34892.0);
    let spp = t.one(raw, 277).unwrap_or(1.0) as usize;
    let cfa = if linear { None } else { Some(cfa_of(t, raw)?.unwrap_or_else(|| [0, 1, 1, 2].into())) };
    if (linear && spp != 3) || (!linear && spp != 1) || fw == 0 || fh == 0 {
        return Err("only Bayer and three-channel linear DNG images are supported".into());
    }
    let full = samples(t, raw, fw, fh, spp)?;
    // ActiveArea: top, left, bottom, right.
    let area = t.tag(raw, 50829).filter(|a| a.len() >= 4).map_or([0, 0, fh, fw], |a| [a[0] as usize, a[1] as usize, (a[2] as usize).min(fh), (a[3] as usize).min(fw)]);
    let (w, h) = (area[3].saturating_sub(area[1]), area[2].saturating_sub(area[0]));
    if w == 0 || h == 0 || (cfa.is_some() && (w < 2 || h < 2)) {
        return Err("the DNG active area is empty".into());
    }
    let lin = t.tag(raw, 50712);
    let bps = t.one(raw, 258).unwrap_or(16.0) as u32;
    let bdim = t.tag(raw, 50713).filter(|d| d.len() >= 2).map_or([1, 1], |d| [(d[0] as usize).max(1), (d[1] as usize).max(1)]);
    let black = t.tag(raw, 50714).unwrap_or(vec![0.0]);
    let (dh, dv) = (t.tag(raw, 50715).unwrap_or_default(), t.tag(raw, 50716).unwrap_or_default());
    let white = t.tag(raw, 50717).unwrap_or(vec![((1u64 << bps) - 1) as f64]);
    let mut v = vec![0f32; w * h * spp];
    for y in 0..h {
        for x in 0..w {
            for s in 0..spp {
                let mut r = f64::from(full[((y + area[0]) * fw + x + area[1]) * spp + s]);
                if let Some(l) = &lin {
                    r = l[(r as usize).min(l.len() - 1)];
                }
                let bi = ((y % bdim[0]) * bdim[1] + x % bdim[1]) * spp + s;
                let b = black.get(bi).or(black.first()).copied().unwrap_or(0.0) + dh.get(x).copied().unwrap_or(0.0) + dv.get(y).copied().unwrap_or(0.0);
                let wl = white.get(s).or(white.first()).copied().unwrap_or(65535.0);
                v[(y * w + x) * spp + s] = ((r - b) / (wl - b).max(1.0)) as f32;
            }
        }
    }
    drop(full);
    // A daylight calibration is preferred over a tungsten or fluorescent one.
    let daylight = |i: Option<f64>| !matches!(i.map(|v| v as u32), Some(2 | 3 | 12..=17 | 24));
    let second = ifd0.contains_key(&50722) && (daylight(t.one(ifd0, 50779)) || !daylight(t.one(ifd0, 50778)));
    let pick = |a: u16, b: u16| t.tag(ifd0, if second && ifd0.contains_key(&b) { b } else { a }).and_then(|v| m3(&v));
    let neutral = t.tag(ifd0, 50728).filter(|n| n.len() >= 3 && n.iter().all(|v| *v > 0.0)).unwrap_or(vec![1.0; 3]);
    let inv_n = [0, 1, 2].map(|c| 1.0 / neutral[c]);
    let lo = inv_n.iter().copied().fold(f64::MAX, f64::min);
    let wb = inv_n.map(|v| (v / lo) as f32);
    let m = if let Some(fm) = pick(50964, 50965) {
        mul(&SRGB_FROM_XYZ50, &fm)
    } else if let Some(cm) = pick(50721, 50722) {
        let mut c = mul(&cm, &XYZ_FROM_SRGB);
        for r in &mut c {
            let s: f64 = r.iter().sum();
            if s.abs() > 1e-9 {
                r.iter_mut().for_each(|v| *v /= s);
            }
        }
        inv(&c).ok_or("the DNG color matrix cannot be inverted")?
    } else {
        [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    };
    let gain = 2f64.powf(t.one(ifd0, 50730).unwrap_or(0.0).clamp(-10.0, 10.0)) as f32;
    // DefaultCropOrigin / DefaultCropSize (x, y), relative to the active area.
    let crop = match (t.tag(raw, 50719), t.tag(raw, 50720)) {
        (Some(o), Some(s)) if o.len() >= 2 && s.len() >= 2 => {
            let (x, y) = ((o[0].max(0.0) as usize).min(w - 1), (o[1].max(0.0) as usize).min(h - 1));
            Some([x, y, (s[0] as usize).clamp(1, w - x), (s[1] as usize).clamp(1, h - y)])
        }
        _ => None,
    };
    Ok((Sensor { w, h, spp, v, cfa }, Develop { wb, m, gain }, crop))
}

// ---- Other TIFF-based raws ----

// Sensor data without DNG color tags: black from the darkest 0.1 % of samples, white from the brightest,
// gray-world white balance and camera RGB taken as sRGB.
fn tiff_raw(t: &Tiff, all: &[Ifd]) -> Result<(Sensor, Develop, Option<[usize; 4]>), String> {
    // EXIF CFAPattern: columns and rows as two shorts, then the colors of a 2x2 pattern.
    let exif_cfa = all.iter().find_map(|i| t.tag(i, 41730)).filter(|p| p.len() == 8 && p[4..].iter().all(|v| *v <= 2.0)).map(|p| [p[4] as u8, p[5] as u8, p[6] as u8, p[7] as u8]);
    let mut found = None;
    let mut last_err = String::from("no supported raw image was found");
    let mut cands: Vec<&Ifd> = all.iter().filter(|i| i.contains_key(&50752) || t.one(i, 262) == Some(32803.0) || is_rw2(t, i) || (t.one(i, 259) == Some(1.0) && t.one(i, 258).is_some_and(|b| b > 8.0))).collect();
    cands.sort_by_key(|i| std::cmp::Reverse(if i.contains_key(&50752) { u64::MAX } else { (t.one(i, 256).unwrap_or(0.0) * t.one(i, 257).unwrap_or(0.0)) as u64 }));
    for ifd in cands {
        let r = if let Some(sl) = t.tag(ifd, 50752) {
            // CR2: one lossless JPEG stream holding vertical slices [count, width, last width].
            let off = t.one(ifd, 273).ok_or("the raw image has no data")? as usize;
            let j = ljpeg(t.b.get(off..).ok_or(TRUNC)?)?;
            let (n, sw, lw) = (sl[0] as usize, sl.get(1).copied().unwrap_or(0.0) as usize, sl.get(2).copied().unwrap_or(0.0) as usize);
            let w = if sl[0] > 0.0 { n.checked_mul(sw).and_then(|x| x.checked_add(lw)) } else { Some(j.w) };
            if w.is_none_or(|w| w == 0 || w.checked_mul(j.h) != Some(j.data.len())) {
                Err("unsupported CR2 slice layout".to_string())
            } else {
                let (w, h) = (w.unwrap_or(0), j.h);
                let mut v = vec![0u16; w * h];
                let mut k = 0;
                for s in 0..=n {
                    // The last (or only) slice fills the rest of the row.
                    let (x0, sw) = (s * sw, if s == n { w - s * sw } else { sw });
                    for y in 0..h {
                        v[y * w + x0..y * w + x0 + sw].copy_from_slice(&j.data[k..k + sw]);
                        k += sw;
                    }
                    if sl[0] == 0.0 {
                        break;
                    }
                }
                Ok((w, h, v))
            }
        } else if is_rw2(t, ifd) {
            rw2(t, ifd)
        } else {
            let (w, h) = (t.one(ifd, 256).unwrap_or(0.0) as usize, t.one(ifd, 257).unwrap_or(0.0) as usize);
            if w < 2 || h < 2 || t.one(ifd, 277).unwrap_or(1.0) != 1.0 { Err("unsupported raw image layout".to_string()) } else { samples(t, ifd, w, h, 1).map(|v| (w, h, v)) }
        };
        match r {
            Ok(r) => {
                // rw2() crops its mosaic to RGGB, whatever CFA pattern the file names.
                found = Some((r, if is_rw2(t, ifd) { Some([0, 1, 1, 2].into()) } else { cfa_of(t, ifd)? }));
                break;
            }
            Err(e) => last_err = e,
        }
    }
    let ((w, h, raw), cfa) = found.ok_or(last_err)?;
    let cfa = cfa.unwrap_or_else(|| exif_cfa.unwrap_or([0, 1, 1, 2]).into());
    let (s, d) = develop_bayer(w, h, raw, cfa);
    Ok((s, d, None))
}

fn develop_bayer(w: usize, h: usize, raw: Vec<u16>, cfa: Cfa) -> (Sensor, Develop) {
    let mut hist = vec![0u32; 65536];
    raw.iter().for_each(|v| hist[*v as usize] += 1);
    let (mut acc, mut black) = (0usize, 0usize);
    while black < 65535 && acc + hist[black] as usize <= raw.len() / 1000 {
        acc += hist[black] as usize;
        black += 1;
    }
    let white = (0..65536).rev().find(|i| hist[*i] > 0).unwrap_or(65535).max(black + 1);
    let v: Vec<f32> = raw.iter().map(|r| (*r as f32 - black as f32) / (white - black) as f32).collect();
    let (mut sum, mut cnt) = ([0f64; 3], [0f64; 3]);
    for (i, x) in v.iter().enumerate() {
        if *x < 0.95 {
            let c = cfa.at(i / w, i % w);
            sum[c] += f64::from(x.max(0.0));
            cnt[c] += 1.0;
        }
    }
    let mean = [0, 1, 2].map(|c| if cnt[c] > 0.0 && sum[c] > 0.0 { sum[c] / cnt[c] } else { 1.0 });
    let hi = mean.iter().copied().fold(0.0, f64::max);
    let wb = mean.map(|m| (hi / m) as f32);
    let id = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    (Sensor { w, h, spp: 1, v, cfa: Some(cfa) }, Develop { wb, m: id, gain: 1.0 })
}

// Rotates or mirrors RGB by TIFF orientation `o`.
fn orient(rgb: Vec<u16>, w: usize, h: usize, o: u32) -> (Vec<u16>, usize, usize) {
    if !(2..=8).contains(&o) {
        return (rgb, w, h);
    }
    let (ow, oh) = if o >= 5 { (h, w) } else { (w, h) };
    let mut out = vec![0u16; rgb.len()];
    for oy in 0..oh {
        for ox in 0..ow {
            let (x, y) = match o {
                2 => (w - 1 - ox, oy),
                3 => (w - 1 - ox, h - 1 - oy),
                4 => (ox, h - 1 - oy),
                5 => (oy, ox),
                6 => (oy, h - 1 - ox),
                7 => (w - 1 - oy, h - 1 - ox),
                _ => (w - 1 - oy, ox),
            };
            out[(oy * ow + ox) * 3..][..3].copy_from_slice(&rgb[(y * w + x) * 3..][..3]);
        }
    }
    (out, ow, oh)
}

/// Decodes a DNG, TIFF-based or CR3 camera raw to sRGB at the as-shot white balance.
pub fn decode(b: &[u8]) -> Result<Raw, String> {
    if b.starts_with(fuji::MAGIC) {
        let (s, d, o) = fuji::sensor(b)?;
        let (rgb, w, h) = orient(render(&s, &d), s.w, s.h, o);
        return Ok(Raw { w, h, rgb });
    }
    if crate::raw_cr3::is_cr3(b) {
        let m = crate::raw_cr3::decode(b)?;
        let (s, d) = develop_bayer(m.w, m.h, m.raw, m.cfa.into());
        let (rgb, w, h) = orient(render(&s, &d), m.w, m.h, m.orientation);
        return Ok(Raw { w, h, rgb });
    }
    let le = match b.get(0..2) {
        Some(b"II") => true,
        Some(b"MM") => false,
        _ => return Err("not a TIFF-based raw file".into()),
    };
    let t = Tiff { b, le };
    // 42 is TIFF; ORF writes 0x4F52 or 0x5352, RW2 0x55.
    if !matches!(t.u16(2)?, 42 | 0x4F52 | 0x5352 | 0x55) {
        return Err("not a TIFF-based raw file".into());
    }
    let all = ifds(&t, t.u32(4)? as usize)?;
    if all.is_empty() {
        return Err("the raw file has no images".into());
    }
    let (s, d, crop) = if all[0].contains_key(&50706) { dng(&t, &all)? } else { tiff_raw(&t, &all)? };
    let (mut rgb, mut w, mut h) = (render(&s, &d), s.w, s.h);
    drop(s);
    if let Some([x, y, cw, ch]) = crop {
        if [x, y, cw, ch] != [0, 0, w, h] {
            rgb = (0..ch).flat_map(|r| rgb[((y + r) * w + x) * 3..((y + r) * w + x + cw) * 3].to_vec()).collect();
            (w, h) = (cw, ch);
        }
    }
    let (rgb, w, h) = orient(rgb, w, h, t.one(&all[0], 274).unwrap_or(1.0) as u32);
    Ok(Raw { w, h, rgb })
}

fn camera_raw(json: &str) -> Result<Filter, String> {
    let params: serde_json::Value = serde_json::from_str(json).map_err(|e| format!("invalid develop settings: {e}"))?;
    Filter::parse(&serde_json::json!({ "kind": "tool.camera_raw", "params": params }).to_string())
}

// `scale`: plane px per image px; the vignette spans the whole image.
fn develop_plane(raw: &Raw, f: &Filter, p: &mut Plane, sample: impl Fn(usize, usize) -> Option<(usize, usize)>, scale: f64) -> Result<(), String> {
    for y in 0..p.h {
        for x in 0..p.w {
            if let Some((sx, sy)) = sample(x, y) {
                let s = &raw.rgb[(sy * raw.w + sx) * 3..][..3];
                let d = &mut p.data[(y * p.w + x) * 4..][..4];
                d.copy_from_slice(&[f32::from(s[0]) / 65535.0, f32::from(s[1]) / 65535.0, f32::from(s[2]) / 65535.0, 1.0]);
            }
        }
    }
    let blobs = HashMap::new();
    filters::apply(f, p, &Ctx { blobs: &blobs, cov: None, bounds: [0, 0, raw.w as i32, raw.h as i32], scale, mask: None })
}

/// Straight RGBA8 at `w` x `h` (nearest samples) with Camera Raw params `json` applied.
pub fn preview(raw: &Raw, json: &str, w: usize, h: usize) -> Result<Vec<u8>, String> {
    let f = camera_raw(json)?;
    let (w, h) = (w.clamp(1, 4096), h.clamp(1, 4096));
    let mut p = Plane { x: 0, y: 0, w, h, data: vec![0.0; w * h * 4] };
    develop_plane(raw, &f, &mut p, |x, y| Some(((x * raw.w / w).min(raw.w - 1), (y * raw.h / h).min(raw.h - 1))), w as f64 / raw.w as f64)?;
    Ok(p.data.iter().map(|v| (v.clamp(0.0, 1.0) * 255.0 + 0.5) as u8).collect())
}

/// A 16-bit document of the image with Camera Raw params `json` applied, in its layer 1.
pub fn develop(raw: &Raw, json: &str) -> Result<Document, String> {
    let f = camera_raw(json)?;
    let mut doc = Document::new(raw.w as u32, raw.h as u32, 16)?;
    let mut bytes = vec![0u8; TILE * TILE * 8];
    for ty in 0..raw.h.div_ceil(TILE) {
        for tx in 0..raw.w.div_ceil(TILE) {
            let (x0, y0) = (tx * TILE, ty * TILE);
            let mut p = Plane { x: x0 as i32, y: y0 as i32, w: TILE, h: TILE, data: vec![0.0; TILE * TILE * 4] };
            develop_plane(raw, &f, &mut p, |x, y| (x0 + x < raw.w && y0 + y < raw.h).then_some((x0 + x, y0 + y)), 1.0)?;
            for (o, v) in bytes.chunks_exact_mut(2).zip(&p.data) {
                o.copy_from_slice(&((v.clamp(0.0, 1.0) * 65535.0 + 0.5) as u16).to_le_bytes());
            }
            doc.set_tile_bytes("pixels", 1, tx as u32, ty as u32, &bytes)?;
        }
    }
    Ok(doc)
}

#[cfg(test)]
#[path = "raw_tests.rs"]
mod tests;
