//! Panasonic RW2 raw format 8: tiles of 2x2 quads, each sample a prefix-coded difference from the same channel of
//! the quad to its left, then an optional tone curve.
//! Ported from LibRaw src/decoders/pana8.cpp, Copyright (C) 2022-2026 Alex Tutubalin, LibRaw LLC, LGPL-2.1.

use super::{plane, size, TRUNC};

const CORRUPT: &str = "the Panasonic raw data is corrupt";

/// One compressed tile: file offset, place in the sensor and size, compressed length in bits.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Tile {
    pub off: usize,
    pub left: usize,
    pub top: usize,
    pub w: usize,
    pub h: usize,
    pub bits: usize,
}

/// The decoder parameters of RW2 tags 0x39 to 0x48.
#[derive(Clone, Debug, Default)]
pub(crate) struct Params {
    pub tag39: [u32; 6],
    pub tag3a: [u32; 6],
    pub tag3b: u32,
    pub initial: [u32; 4],
    // tag41 << 24 | code length << 16 | code
    pub huff: [u32; 17],
    pub tiles: Vec<Tile>,
}

/// Reads the parameters; `blob(tag)` is an UNDEFINED tag's bytes, `short(tag)` a SHORT tag's value, `le` the byte order.
pub(crate) fn params(blob: &dyn Fn(u16) -> Option<Vec<u8>>, short: &dyn Fn(u16) -> Option<u32>, le: bool) -> Result<Params, String> {
    let u16_at = |b: &[u8], o: usize| -> Result<u32, String> {
        let s: [u8; 2] = b.get(o..o + 2).ok_or(CORRUPT)?.try_into().unwrap();
        Ok(u32::from(if le { u16::from_le_bytes(s) } else { u16::from_be_bytes(s) }))
    };
    let u32_at = |b: &[u8], o: usize| -> Result<u32, String> {
        let s: [u8; 4] = b.get(o..o + 4).ok_or(CORRUPT)?.try_into().unwrap();
        Ok(if le { u32::from_le_bytes(s) } else { u32::from_be_bytes(s) })
    };
    // A count (at most `max`) and that many values of `unit` bytes, each read at `at(index offset)`.
    let list = |tag: u16, max: usize, unit: usize, wide: bool| -> Result<Vec<u32>, String> {
        let b = blob(tag).ok_or(CORRUPT)?;
        let n = (u16_at(&b, 0)? as usize).min(max);
        (0..n).map(|i| if wide { u32_at(&b, 2 + i * unit) } else { u16_at(&b, 2 + i * unit + unit - 2) }).collect()
    };
    let mut p = Params { tag3b: short(0x3B).ok_or(CORRUPT)?, ..Params::default() };
    for (i, v) in list(0x39, 6, 4, true)?.into_iter().enumerate() {
        p.tag39[i] = v;
    }
    // Pairs of shorts; only the second of each pair is kept.
    for (i, v) in list(0x3A, 6, 4, false)?.into_iter().enumerate() {
        p.tag3a[i] = v;
    }
    for i in 0..4 {
        p.initial[i] = short(0x3C + i as u16).unwrap_or(0);
    }
    let b40 = blob(0x40).ok_or(CORRUPT)?;
    let n40 = (u16_at(&b40, 0)? as usize).min(17);
    let t41 = blob(0x41).map_or(Ok(vec![]), |_| list(0x41, 17, 2, false))?;
    for i in 0..n40 {
        let (len, code) = (u16_at(&b40, 2 + 4 * i)?.min(16), u16_at(&b40, 4 + 4 * i)?.min(0xFFF));
        p.huff[i] = t41.get(i).copied().unwrap_or(0).min(64) << 24 | len << 16 | code;
    }
    let (tc, tr) = (short(0x42).ok_or(CORRUPT)? as usize, short(0x43).ok_or(CORRUPT)? as usize);
    let n = tc * tr;
    if tc == 0 || tr == 0 || tc > 5 || tr > 5 || n > 12 {
        return Err(CORRUPT.into());
    }
    let (offs, lefts, bits) = (list(0x44, 12, 4, true)?, list(0x45, 12, 4, true)?, list(0x46, 12, 4, true)?);
    let (ws, hs) = (list(0x47, 12, 2, false)?, list(0x48, 12, 2, false)?);
    if [offs.len(), lefts.len(), bits.len(), ws.len(), hs.len()].iter().any(|l| *l < n) {
        return Err(CORRUPT.into());
    }
    for t in 0..n {
        // The tiles above in the same column give the top.
        let top = (t % tc..t).step_by(tc).map(|k| hs[k] as usize).sum();
        p.tiles.push(Tile { off: offs[t] as usize, left: lefts[t] as usize, top, w: ws[t] as usize, h: hs[t] as usize, bits: bits[t] as usize });
    }
    Ok(p)
}

/// The tone curve value of `idx`; identity when tags 0x39 and 0x3A are empty.
pub(crate) fn gamma_curve(p: &Params, idx: u32) -> u32 {
    let v2 = if idx & 0x10000 != 0 { idx | 0xFFFF_0000 } else { idx & 0x1FFFF };
    let v3 = v2 as i32;
    let mut v4 = (v3 as u32).min(0xFFFF);
    if v4 & 0x8000_0000 != 0 {
        v4 = 0;
    }
    let a = |i: usize| p.tag3a[i] & 0xFFFF;
    let mut v5 = 0usize;
    if v4 >= a(1) {
        v5 = 1;
        if v4 >= a(2) {
            v5 = 2;
            if v4 >= a(3) {
                v5 = 3;
                if v4 >= a(4) {
                    v5 = if v4 >= a(5) { 5 } else { 4 };
                }
            }
        }
    }
    let (v6, v7) = (p.tag3a[v5], p.tag39[v5]);
    let mut v8 = v4.wrapping_sub(v6 & 0xFFFF);
    let v9 = v7 & 0x1F;
    if v9 == 31 {
        return (if v5 == 5 { 0xFFFF } else { (p.tag3a[v5 + 1] >> 16) & 0xFFFF }).min(p.tag3b);
    }
    if v7 & 0x10 == 0 {
        if v9 == 15 {
            return ((v6 >> 16) & 0xFFFF).min(p.tag3b);
        } else if v9 != 0 {
            v8 = (v8.wrapping_add(1 << (v9 - 1))) >> v9;
        }
    } else {
        v8 = v8.wrapping_shl(v7 & 0xF);
    }
    v8.wrapping_add((v6 >> 16) & 0xFFFF).min(p.tag3b)
}

// Prefix code match of the top bits of `x`: code index 0..=16, 17 when nothing matches.
struct Codes {
    mask: [u64; 17],
    code: [u64; 17],
}

impl Codes {
    fn new(huff: &[u32; 17]) -> Codes {
        let mut c = Codes { mask: [0; 17], code: [0; 17] };
        for (h, hc) in huff.iter().enumerate() {
            let len = (hc >> 16) & 0x1F;
            let ones = if len == 0 { 0 } else { (1u64 << len) - 1 };
            let code = u64::from(hc & 0xFFFF) & ones;
            if len > 0 {
                (c.mask[h], c.code[h]) = (ones << (64 - len), code << (64 - len));
            }
        }
        c
    }
    fn get(&self, x: u64) -> usize {
        (0..17).find(|i| x & self.mask[*i] == self.code[*i]).unwrap_or(17)
    }
}

// The tile's bits in stream order: each byte read from its lowest bit.
struct Bits<'a> {
    b: &'a [u8],
    end: usize,
}

impl Bits<'_> {
    fn bit(&self, k: usize) -> u64 {
        u64::from(self.b.get(k >> 3).map_or(0, |v| v >> (k & 7) & 1))
    }
    // The 64 bits from `pos`, the first in the top bit.
    fn peek(&self, pos: usize) -> u64 {
        if pos & 7 == 0 {
            let mut v = 0u64;
            for i in 0..8 {
                v = v << 8 | u64::from(self.b.get((pos >> 3) + i).map_or(0, |x| x.reverse_bits()));
            }
            return v;
        }
        (0..64).fold(0, |v, i| v << 1 | self.bit(pos + i))
    }
}

/// Decodes all tiles of a `w` x `h` sensor from `file`.
pub(crate) fn decode(file: &[u8], w: usize, h: usize, p: &Params) -> Result<Vec<u16>, String> {
    let n = size(w, h, file)?;
    for t in &p.tiles {
        let bytes = t.bits.div_ceil(8);
        if t.left.checked_add(t.w).is_none_or(|e| e > w) || t.top.checked_add(t.h).is_none_or(|e| e > h) || t.off.checked_add(bytes).is_none_or(|e| e > file.len()) {
            return Err(CORRUPT.into());
        }
    }
    let gamma: Option<Vec<u16>> = {
        let g: Vec<u16> = (0..0x10000).map(|i| gamma_curve(p, i) as u16).collect();
        g.iter().enumerate().any(|(i, v)| usize::from(*v) != i).then_some(g)
    };
    let codes = Codes::new(&p.huff);
    let mut out = plane(n);
    for t in &p.tiles {
        tile(&file[t.off..t.off + t.bits.div_ceil(8)], t, w, p, &codes, gamma.as_deref(), &mut out)?;
    }
    Ok(out)
}

fn tile(data: &[u8], t: &Tile, w: usize, p: &Params, codes: &Codes, gamma: Option<&[u16]>, out: &mut [u16]) -> Result<(), String> {
    let (hw, hh) = (t.w >> 1, t.h >> 1);
    if hw == 0 || hh == 0 {
        return Err(CORRUPT.into());
    }
    let br = Bits { b: data, end: data.len().div_ceil(8) * 64 };
    let datamax = i64::from(p.tag3b);
    let mut line_base = p.initial.map(|v| i64::from(v & 0xFFFF));
    let mut pos = 0usize;
    // One row pair: per quad (row 0 col 0, row 0 col 1, row 1 col 0, row 1 col 1).
    let mut quads = vec![[0i64; 4]; hw];
    for row in 0..hh {
        let mut cur = line_base;
        for (q, quad) in quads.iter_mut().enumerate() {
            for k in 0..4 {
                if pos >= br.end {
                    return Err(TRUNC.into());
                }
                let pixbits = br.peek(pos);
                let hi = codes.get(pixbits);
                if hi > 16 {
                    return Err(CORRUPT.into());
                }
                let hc = p.huff[hi];
                let (shift, len) = ((hc >> 24) & 0x1F, (hc >> 16) & 0x1F);
                let v38 = (pixbits << len) as i64;
                let d = hi as i32 - shift as i32;
                let mut v39 = (((v38 as u64) >> ((-d) & 63)) as u16 as i32).wrapping_shl((hc >> 24) & 63);
                if d <= 0 {
                    v39 &= 0xFFFF_0000u32 as i32;
                }
                let delta1 = if v38 < 0 {
                    i32::from(v39 as u16)
                } else if hi != 0 {
                    i32::from(v39 as u16) + (-1i32 << hi) + i32::from(shift == 0)
                } else {
                    0
                };
                let delta2 = if shift > 0 { 1i32 << (shift - 1) } else { 0 };
                let extra = if d <= 0 { 0 } else { d as usize };
                pos += len as usize + extra;
                // Codes come column by column: k 1 is row 1 col 0, k 2 row 0 col 1.
                let ch = [0, 2, 1, 3][k];
                quad[ch] = (cur[ch] + i64::from(delta1 + delta2)).clamp(0, datamax);
            }
            cur = *quad;
            if q == 0 {
                line_base = *quad;
            }
        }
        for (r, chs) in [(0usize, [0usize, 1]), (1, [2, 3])] {
            let y = t.top + 2 * row + r;
            for (q, quad) in quads.iter().enumerate() {
                for (dx, ch) in chs.iter().enumerate() {
                    let v = quad[*ch] as u16;
                    out[y * w + t.left + 2 * q + dx] = gamma.map_or(v, |g| g[usize::from(v)]);
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "raw_codecs_pana8_tests.rs"]
mod tests;
