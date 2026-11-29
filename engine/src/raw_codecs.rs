//! Sensor data of camera raws: Nikon NEF, Pentax PEF, Olympus ORF, Sony ARW and Panasonic RW2 codecs and the
//! packed layouts dcraw reads. Each decoder turns the stored bytes into `w * h` samples in row order.

const TRUNC: &str = "the raw file is truncated";

// Every codec here stores at least 1 bit per sample, so a small file cannot claim a huge sensor and force the allocation.
fn size(w: usize, h: usize, data: &[u8]) -> Result<usize, String> {
    let n = w.checked_mul(h).filter(|n| *n > 0 && *n <= 1 << 30).ok_or("invalid raw image size")?;
    if n > data.len().saturating_mul(8) {
        return Err(TRUNC.into());
    }
    Ok(n)
}

#[cfg(test)]
thread_local! {
    // The largest output plane a decoder requested on this thread.
    pub(crate) static PEAK: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

// The zeroed output plane; every decoder allocates through here after `size` bounded `n`.
fn plane(n: usize) -> Vec<u16> {
    #[cfg(test)]
    PEAK.with(|p| p.set(p.get().max(n)));
    vec![0; n]
}

fn get2(b: &[u8], o: usize, le: bool) -> Result<u16, String> {
    let s: [u8; 2] = b.get(o..o.checked_add(2).ok_or(TRUNC)?).ok_or(TRUNC)?.try_into().unwrap();
    Ok(if le { u16::from_le_bytes(s) } else { u16::from_be_bytes(s) })
}

fn get4(b: &[u8], o: usize, le: bool) -> Option<u32> {
    let s: [u8; 4] = b.get(o..o.checked_add(4)?)?.try_into().ok()?;
    Some(if le { u32::from_le_bytes(s) } else { u32::from_be_bytes(s) })
}

// MSB-first bits without JPEG byte stuffing; reads past the end give zeros and fail `check`.
struct Msb<'a> {
    b: &'a [u8],
    p: usize,
    acc: u64,
    n: u32,
}

impl<'a> Msb<'a> {
    fn new(b: &'a [u8]) -> Self {
        Msb { b, p: 0, acc: 0, n: 0 }
    }
    fn peek(&mut self, k: u32) -> u32 {
        while self.n < k {
            self.acc = (self.acc << 8) | u64::from(self.b.get(self.p).copied().unwrap_or(0));
            (self.p, self.n) = (self.p + 1, self.n + 8);
        }
        ((self.acc >> (self.n - k)) & ((1u64 << k) - 1)) as u32
    }
    fn bits(&mut self, k: u32) -> u32 {
        let v = self.peek(k);
        self.n -= k;
        v
    }
    fn check(&self) -> Result<(), String> {
        if self.p * 8 - self.n as usize > self.b.len() * 8 { Err(TRUNC.into()) } else { Ok(()) }
    }
}

// Prefix code lookup over `max` bits: (code length, value), length 0 for unused codes.
struct Huff {
    max: u32,
    lut: Vec<(u8, u8)>,
}

impl Huff {
    // dcraw tree: code counts for lengths 1..16, then the values in code order.
    fn tree(t: &[u8; 32]) -> Huff {
        let max = (1..=16u32).rev().find(|l| t[*l as usize - 1] > 0).unwrap_or(1);
        let mut lut = vec![(0u8, 0u8); 1 << max];
        let (mut code, mut k) = (0usize, 16usize);
        for l in 1..=max {
            for _ in 0..t[l as usize - 1] {
                let (start, span) = (code << (max - l), 1usize << (max - l));
                if let (Some(v), true) = (t.get(k), start + span <= lut.len()) {
                    lut[start..start + span].fill((l as u8, *v));
                }
                (code, k) = (code + 1, k + 1);
            }
            code <<= 1;
        }
        Huff { max, lut }
    }
    fn get(&self, br: &mut Msb) -> Result<u8, String> {
        let (len, v) = self.lut[br.peek(self.max) as usize];
        if len == 0 {
            return Err("invalid Huffman code in the raw data".into());
        }
        br.n -= u32::from(len);
        Ok(v)
    }
}

// ---- Nikon ----

pub(crate) const NIKON_TREE: [[u8; 32]; 6] = [
    // 12-bit lossy
    [0, 1, 5, 1, 1, 1, 1, 1, 1, 2, 0, 0, 0, 0, 0, 0, 5, 4, 3, 6, 2, 7, 1, 0, 8, 9, 11, 10, 12, 0, 0, 0],
    // 12-bit lossy after split
    [0, 1, 5, 1, 1, 1, 1, 1, 1, 2, 0, 0, 0, 0, 0, 0, 0x39, 0x5a, 0x38, 0x27, 0x16, 5, 4, 3, 2, 1, 0, 11, 12, 12, 0, 0],
    // 12-bit lossless
    [0, 1, 4, 2, 3, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 4, 6, 3, 7, 2, 8, 1, 9, 0, 10, 11, 12, 0, 0, 0],
    // 14-bit lossy
    [0, 1, 4, 3, 1, 1, 1, 1, 1, 2, 0, 0, 0, 0, 0, 0, 5, 6, 4, 7, 8, 3, 9, 2, 1, 0, 10, 11, 12, 13, 14, 0],
    // 14-bit lossy after split
    [0, 1, 5, 1, 1, 1, 1, 1, 1, 1, 2, 0, 0, 0, 0, 0, 8, 0x5c, 0x4b, 0x3a, 0x29, 7, 6, 5, 4, 3, 2, 1, 0, 13, 14, 0],
    // 14-bit lossless
    [0, 1, 4, 2, 2, 3, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 7, 6, 8, 5, 9, 4, 10, 3, 11, 12, 2, 0, 1, 13, 14, 0],
];

/// Nikon compression 34713. `meta` is the MakerNote tag 0x96 data (version bytes, vertical predictors,
/// curve, split row at byte 562); `le` is the file's byte order.
pub(crate) fn nikon(data: &[u8], w: usize, h: usize, bps: u32, meta: &[u8], le: bool) -> Result<Vec<u16>, String> {
    if bps != 12 && bps != 14 {
        return Err(format!("Nikon compressed raw data at {bps} bits is not supported"));
    }
    let n = size(w, h, data)?;
    let (ver0, ver1) = (*meta.first().ok_or(TRUNC)?, *meta.get(1).ok_or(TRUNC)?);
    let o = if ver0 == 0x49 || ver1 == 0x58 { 2 + 2110 } else { 2 };
    let mut tree = usize::from(ver0 == 0x46) * 2 + usize::from(bps == 14) * 3;
    let mut vpred = [[get2(meta, o, le)?, get2(meta, o + 2, le)?], [get2(meta, o + 4, le)?, get2(meta, o + 6, le)?]];
    let max = 1usize << bps;
    let csize = usize::from(get2(meta, o + 8, le)?);
    let step = if csize > 1 { max / (csize - 1) } else { 0 };
    let mut curve: Vec<u16> = (0..=0xFFFF).collect();
    let mut split = 0;
    if ver0 == 0x44 && ver1 == 0x20 && step > 0 {
        for i in 0..csize {
            curve[i * step] = get2(meta, o + 10 + 2 * i, le)?;
        }
        for i in 0..max {
            let (b, r) = (i - i % step, i % step);
            curve[i] = ((u32::from(curve[b]) * (step - r) as u32 + u32::from(curve[b + step]) * r as u32) / step as u32) as u16;
        }
        split = usize::from(get2(meta, 562, le)?);
    } else if ver0 != 0x46 && csize <= 0x4001 {
        for i in 0..csize {
            curve[i] = get2(meta, o + 10 + 2 * i, le)?;
        }
    }
    let mut huff = Huff::tree(&NIKON_TREE[tree]);
    let (mut br, mut out, mut hpred) = (Msb::new(data), plane(n), [0u16; 2]);
    for row in 0..h {
        if split > 0 && row == split {
            tree += 1;
            huff = Huff::tree(&NIKON_TREE[tree]);
        }
        for col in 0..w {
            let v = huff.get(&mut br)?;
            let (len, shl) = (u32::from(v & 15), u32::from(v >> 4));
            if shl > len {
                return Err("invalid Nikon Huffman table".into());
            }
            let mut diff = if len == 0 { 0 } else { ((((br.bits(len - shl) << 1) + 1) << shl) >> 1) as i32 };
            if len > 0 && diff & (1 << (len - 1)) == 0 {
                diff -= (1 << len) - i32::from(shl == 0);
            }
            if col < 2 {
                vpred[row & 1][col] = vpred[row & 1][col].wrapping_add(diff as u16);
                hpred[col] = vpred[row & 1][col];
            } else {
                hpred[col & 1] = hpred[col & 1].wrapping_add(diff as u16);
            }
            out[row * w + col] = curve[(hpred[col & 1] as i16).clamp(0, 0x3FFF) as usize];
        }
        br.check()?;
    }
    Ok(out)
}

// ---- Pentax ----

pub(crate) const PENTAX_TREE: [u8; 32] = [0, 2, 3, 1, 1, 1, 1, 1, 1, 2, 0, 0, 0, 0, 0, 0, 3, 4, 2, 5, 1, 6, 0, 7, 8, 9, 10, 11, 12, 0, 0, 0];

// MakerNote tag 0x220: category count, 12 skipped bytes, then per category a 12-bit left-aligned code and its length.
fn pentax_huff(t: &[u8], le: bool) -> Result<Huff, String> {
    let dep = (usize::from(get2(t, 0, le)?) + 12) & 15;
    let mut lut = vec![(0u8, 0u8); 4096];
    for c in 0..dep {
        let code = usize::from(get2(t, 14 + 2 * c, le)?);
        let len = *t.get(14 + 2 * dep + c).ok_or(TRUNC)?;
        if len == 0 || len > 12 {
            return Err("invalid Pentax Huffman table".into());
        }
        let hi = (code + (4096 >> len) - 1) & 4095;
        if code <= hi {
            lut[code..=hi].fill((len, c as u8));
        }
    }
    Ok(Huff { max: 12, lut })
}

/// Pentax compression 65535: the MakerNote tag 0x220 table when present, else the default table.
pub(crate) fn pentax(data: &[u8], w: usize, h: usize, table: Option<&[u8]>, le: bool) -> Result<Vec<u16>, String> {
    let n = size(w, h, data)?;
    let huff = match table {
        Some(t) => pentax_huff(t, le)?,
        None => Huff::tree(&PENTAX_TREE),
    };
    let (mut br, mut out, mut vpred, mut hpred) = (Msb::new(data), plane(n), [[0u16; 2]; 2], [0u16; 2]);
    for row in 0..h {
        for col in 0..w {
            let len = u32::from(huff.get(&mut br)?);
            let diff = match len {
                0 => 0,
                16 => -32768,
                1..=15 => {
                    let v = br.bits(len) as i32;
                    if v & (1 << (len - 1)) == 0 { v - (1 << len) + 1 } else { v }
                }
                _ => return Err("invalid Pentax Huffman table".into()),
            };
            if col < 2 {
                vpred[row & 1][col] = vpred[row & 1][col].wrapping_add(diff as u16);
                hpred[col] = vpred[row & 1][col];
            } else {
                hpred[col & 1] = hpred[col & 1].wrapping_add(diff as u16);
            }
            out[row * w + col] = hpred[col & 1];
        }
        br.check()?;
    }
    Ok(out)
}

// ---- Olympus ----

/// The 12-bit Olympus codec: 7 header bytes, then per sample an adaptive code of the prediction residual.
pub(crate) fn olympus(data: &[u8], w: usize, h: usize) -> Result<Vec<u16>, String> {
    let n = size(w, h, data)?;
    let mut br = Msb::new(data.get(7..).ok_or(TRUNC)?);
    let mut out = plane(n);
    for row in 0..h {
        let mut acarry = [[0i32; 3]; 2];
        for col in 0..w {
            let carry = &mut acarry[col & 1];
            let i = if carry[2] < 3 { 2 } else { 0 };
            let mut nbits = 2 + i;
            while (carry[0] as u16 as u32) >> (nbits + i) != 0 {
                nbits += 1;
            }
            let s = br.bits(3);
            let (low, sign) = ((s & 3) as i32, if s & 4 != 0 { -1 } else { 0 });
            // The count of leading zeros of the next 12 bits; 12 escapes to an explicit value.
            let p = br.peek(12);
            let mut high = if p == 0 { 12 } else { p.leading_zeros() - 20 };
            br.n -= (high + 1).min(12);
            if high == 12 {
                high = br.bits(16 - nbits) >> 1;
            }
            carry[0] = ((high << nbits) | br.bits(nbits)) as i32;
            let diff = (carry[0] ^ sign) + carry[1];
            carry[1] = (diff * 3 + carry[1]) >> 5;
            carry[2] = if carry[0] > 16 { 0 } else { carry[2] + 1 };
            let at = |r: usize, c: usize| i32::from(out[r * w + c]);
            let pred = if row < 2 && col < 2 {
                0
            } else if row < 2 {
                at(row, col - 2)
            } else if col < 2 {
                at(row - 2, col)
            } else {
                let (wv, nv, nw) = (at(row, col - 2), at(row - 2, col), at(row - 2, col - 2));
                if (wv < nw && nw < nv) || (nv < nw && nw < wv) {
                    if (wv - nw).abs() > 32 || (nv - nw).abs() > 32 { wv + nv - nw } else { (wv + nv) >> 1 }
                } else if (wv - nw).abs() > (nv - nw).abs() {
                    wv
                } else {
                    nv
                }
            };
            out[row * w + col] = pred.wrapping_add((diff << 2) | low) as u16;
        }
        br.check()?;
    }
    Ok(out)
}

// ---- Sony ----

/// Sony ARW2 (compression 32767, 8 bits per sample): rows of `w` bytes, 16-byte blocks of 16 same-color
/// samples (max, min, their indexes, 7-bit deltas), mapped through the tag 0x7010 tone curve when present.
pub(crate) fn sony_arw2(data: &[u8], w: usize, h: usize, curve: Option<[u16; 4]>) -> Result<Vec<u16>, String> {
    let n = size(w, h, data)?;
    let data = data.get(..n).ok_or(TRUNC)?;
    let mut lut: Vec<u16> = (0..4096).collect();
    if let Some(c) = curve {
        let mut sc = [0usize, 0, 0, 0, 0, 4095];
        for k in 0..4 {
            sc[k + 1] = usize::from(c[k] >> 2 & 0xFFF);
        }
        for i in 0..5 {
            for j in sc[i] + 1..=sc[i + 1] {
                lut[j] = lut[j - 1].wrapping_add(1 << i);
            }
        }
    }
    let mut out = plane(n);
    for row in 0..h {
        let d = &data[row * w..(row + 1) * w];
        let (mut col, mut dp) = (0usize, 0usize);
        while col + 30 < w {
            let b = |o: usize| u32::from(d.get(dp + o).copied().unwrap_or(0));
            let val = b(0) | b(1) << 8 | b(2) << 16 | b(3) << 24;
            let (max, min) = (val & 0x7FF, val >> 11 & 0x7FF);
            let (imax, imin) = ((val >> 22 & 15) as usize, (val >> 26 & 15) as usize);
            let mut sh = 0;
            while sh < 4 && (0x80 << sh) as i32 <= max as i32 - min as i32 {
                sh += 1;
            }
            let mut bit = 30;
            for i in 0..16 {
                let pix = if i == imax {
                    max
                } else if i == imin {
                    min
                } else {
                    let s = b(bit >> 3) | b((bit >> 3) + 1) << 8;
                    let v = ((((s >> (bit & 7)) & 0x7F) << sh) + min).min(0x7FF);
                    bit += 7;
                    v
                };
                out[row * w + col] = lut[(pix << 1) as usize];
                col += 2;
            }
            col -= if col & 1 == 1 { 1 } else { 31 };
            dp += 16;
        }
    }
    Ok(out)
}

// ARW1 prefix codes as (length << 8 | difference category), each spanning 2^(15 - length) 15-bit slots in order.
pub(crate) const SONY_ARW1: [u16; 18] = [0xF11, 0xF10, 0xE0F, 0xD0E, 0xC0D, 0xB0C, 0xA0B, 0x90A, 0x809, 0x708, 0x607, 0x506, 0x405, 0x304, 0x303, 0x300, 0x202, 0x201];

/// Sony ARW1: one running sum coded column by column from the right, each column's even rows before its odd rows.
/// The stream holds `extra` rows below the image (8 for compression 32767, 16 for the DSLR-A100).
pub(crate) fn sony_arw1(data: &[u8], w: usize, h: usize, extra: usize) -> Result<Vec<u16>, String> {
    let n = size(w, h, data)?;
    let mut lut = vec![(0u8, 0u8); 1 << 15];
    let mut k = 0;
    for t in SONY_ARW1 {
        let span = 0x8000 >> (t >> 8);
        lut[k..k + span].fill(((t >> 8) as u8, t as u8));
        k += span;
    }
    let huff = Huff { max: 15, lut };
    let (rows, mut br, mut out, mut sum) = (h + extra, Msb::new(data), plane(n), 0i32);
    for col in (0..w).rev() {
        let mut row = 0;
        while row < rows + 1 {
            if row == rows {
                row = 1;
            }
            let len = u32::from(huff.get(&mut br)?);
            let diff = match len {
                0 => 0,
                16 => -32768,
                _ => {
                    let v = br.bits(len) as i32;
                    if v & (1 << (len - 1)) == 0 { v - (1 << len) + 1 } else { v }
                }
            };
            sum += diff;
            if sum >> 12 != 0 {
                return Err("the Sony ARW1 raw data is corrupt".into());
            }
            if row < h {
                out[row * w + col] = sum as u16;
            }
            row += 2;
        }
        br.check()?;
    }
    Ok(out)
}

// ---- Panasonic ----

// Each 0x4000-byte chunk is read with its last PANA_SPLIT bytes first.
pub(crate) const PANA_SPLIT: usize = 0x2008;

struct Pana<'a> {
    data: &'a [u8],
    buf: Vec<u8>,
    vbits: u32,
    start: usize,
    next: usize,
    short: bool,
}

impl Pana<'_> {
    fn pos(&self, k: usize) -> usize {
        self.start + if k < PANA_SPLIT { 0x4000 - PANA_SPLIT + k } else { k - PANA_SPLIT }
    }
    fn bits(&mut self, nbits: u32) -> u32 {
        if self.vbits == 0 {
            (self.start, self.next) = (self.next, self.next + 0x4000);
            for k in 0..0x4000 {
                self.buf[k] = self.data.get(self.pos(k)).copied().unwrap_or(0);
            }
        }
        self.vbits = self.vbits.wrapping_sub(nbits) & 0x1FFFF;
        let (byte, sh) = (((self.vbits >> 3) ^ 0x3FF0) as usize, self.vbits & 7);
        if self.pos(byte) >= self.data.len() || (sh + nbits > 8 && byte + 1 < 0x4000 && self.pos(byte + 1) >= self.data.len()) {
            self.short = true;
        }
        ((u32::from(self.buf[byte]) | u32::from(self.buf[byte + 1]) << 8) >> sh) & ((1 << nbits) - 1)
    }
}

/// Panasonic RW2 12-bit data (raw formats up to 4): blocks of 14 samples in 128 bits.
pub(crate) fn panasonic(data: &[u8], w: usize, h: usize) -> Result<Vec<u16>, String> {
    let n = size(w, h, data)?;
    let mut pb = Pana { data, buf: vec![0; 0x4001], vbits: 0, start: 0, next: 0, short: false };
    let (mut out, mut pred, mut nonz, mut sh) = (plane(n), [0i32; 2], [0i32; 2], 0u32);
    for row in 0..h {
        for col in 0..w {
            let i = col % 14;
            if i == 0 {
                (pred, nonz) = ([0; 2], [0; 2]);
            }
            if i % 3 == 2 {
                sh = 4 >> (3 - pb.bits(2));
            }
            let c = i & 1;
            if nonz[c] != 0 {
                let j = pb.bits(8) as i32;
                if j != 0 {
                    pred[c] -= 0x80 << sh;
                    if pred[c] < 0 || sh == 4 {
                        pred[c] &= !(-1i32 << sh);
                    }
                    pred[c] += j << sh;
                }
            } else {
                nonz[c] = pb.bits(8) as i32;
                if nonz[c] != 0 || i > 11 {
                    pred[c] = nonz[c] << 4 | pb.bits(4) as i32;
                }
            }
            out[row * w + col] = pred[col & 1] as u16;
        }
        if pb.short {
            return Err(TRUNC.into());
        }
    }
    Ok(out)
}

// Samples per 16-byte packet of the packed Panasonic formats 5 and 7 at `bps` bits.
fn pana_per_packet(bps: u32) -> Result<usize, String> {
    match bps {
        12 => Ok(10),
        14 => Ok(9),
        _ => Err(format!("Panasonic raw data at {bps} bits is not supported")),
    }
}

/// Panasonic raw format 5: 16-byte packets of `bps`-bit samples, LSB first, in the 0x4000-byte chunk order of
/// format 4; packets run on across rows.
pub(crate) fn panasonic_v5(data: &[u8], w: usize, h: usize, bps: u32) -> Result<Vec<u16>, String> {
    let per = pana_per_packet(bps)?;
    let n = size(w, h, data)?;
    let (mut out, mut k) = (plane(n), 0usize);
    let at = |s: usize| {
        let (c, r) = (s / 0x4000 * 0x4000, s % 0x4000);
        data.get(c + if r < PANA_SPLIT { 0x4000 - PANA_SPLIT + r } else { r - PANA_SPLIT }).copied()
    };
    for row in 0..h {
        for col in (0..w).step_by(per) {
            let mut b = [0u8; 16];
            for (i, v) in b.iter_mut().enumerate() {
                *v = at(k + i).ok_or(TRUNC)?;
            }
            k += 16;
            let p = u128::from_le_bytes(b);
            for i in 0..per.min(w - col) {
                out[row * w + col + i] = (p >> (i as u32 * bps) & ((1 << bps) - 1)) as u16;
            }
        }
    }
    Ok(out)
}

/// Panasonic raw format 7: rows of whole 16-byte packets of `bps`-bit samples, LSB first; the samples after the
/// last whole packet of a row stay 0.
pub(crate) fn panasonic_v7(data: &[u8], w: usize, h: usize, bps: u32) -> Result<Vec<u16>, String> {
    let per = pana_per_packet(bps)?;
    let n = size(w, h, data)?;
    let blocks = w / per;
    let mut out = plane(n);
    for row in 0..h {
        for blk in 0..blocks {
            let o = (row * blocks + blk) * 16;
            let p = u128::from_le_bytes(data.get(o..o + 16).ok_or(TRUNC)?.try_into().unwrap());
            for i in 0..per {
                out[row * w + blk * per + i] = (p >> (i as u32 * bps) & ((1 << bps) - 1)) as u16;
            }
        }
    }
    Ok(out)
}

/// Panasonic raw format 6: rows of whole 16-byte packets, fields read from the top bit of the little-endian
/// packet: two absolute samples, then per three samples a 2-bit base and three deltas from the same-color sample.
pub(crate) fn panasonic_v6(data: &[u8], w: usize, h: usize, bps: u32) -> Result<Vec<u16>, String> {
    // Samples per packet, delta bits, base unit, the base from which deltas are absolute, output limit.
    let (per, dbits, base0, abs, cmp) = match bps {
        12 => (14usize, 8u32, 0x80u32, 0x800u32, 0x3FFFu32),
        14 => (11, 10, 0x200, 0x2000, 0xFFFF),
        _ => return Err(format!("Panasonic raw data at {bps} bits is not supported")),
    };
    let n = size(w, h, data)?;
    let blocks = w / per;
    let mut out = plane(n);
    for row in 0..h {
        for blk in 0..blocks {
            let o = (row * blocks + blk) * 16;
            let p = u128::from_le_bytes(data.get(o..o + 16).ok_or(TRUNC)?.try_into().unwrap());
            let mut top = 128u32;
            let mut field = |bits: u32| {
                top -= bits;
                (p >> top) as u32 & ((1 << bits) - 1)
            };
            let (mut first, mut last, mut mul, mut base) = ([0u32; 2], [0u32; 2], 0u32, 0u32);
            for pix in 0..per {
                if pix % 3 == 2 {
                    let b = match field(2) {
                        3 => 4,
                        b => b,
                    };
                    (base, mul) = (base0 << b, 1 << b);
                }
                let c = pix % 2;
                let mut e = field(if pix < 2 { bps } else { dbits });
                if first[c] != 0 {
                    e *= mul;
                    if base < abs && last[c] > base {
                        e += last[c] - base;
                    }
                    last[c] = e;
                } else {
                    first[c] = e;
                    if e != 0 {
                        last[c] = e;
                    } else {
                        e = last[c];
                    }
                }
                out[row * w + blk * per + pix] = if e < 15 { 0 } else { (e - 15).min(cmp) as u16 };
            }
        }
    }
    Ok(out)
}

#[path = "raw_codecs_pana8.rs"]
pub(crate) mod pana8;

// ---- Packed and unpacked layouts ----

/// dcraw's packed layout: `bps`-bit samples MSB first from words of 1 + (flags >> 3 & 3) little-endian bytes;
/// flags bit 0 skips a byte after every 10 samples, bit 6 swaps sample pairs, bit 7 pads rows to even bytes.
pub(crate) fn packed(data: &[u8], w: usize, h: usize, bps: u32, flags: u32) -> Result<Vec<u16>, String> {
    if !(1..=16).contains(&bps) {
        return Err(format!("packed raw data at {bps} bits is not supported"));
    }
    let n = size(w, h, data)?;
    let (bps_i, bite) = (i64::from(bps), 8 + (flags & 24));
    let bwide = w * bps as usize / 8;
    let bwide = bwide + (bwide & (flags as usize >> 7));
    let rbits = (bwide * 8) as i64 - (w as i64) * bps_i;
    let swap = (flags >> 6 & 1) as usize;
    let (mut out, mut p, mut buf, mut vbits) = (plane(n), 0usize, 0u64, 0i64);
    for row in 0..h {
        for col in 0..w {
            vbits -= bps_i;
            while vbits < 0 {
                buf <<= bite;
                for i in (0..bite).step_by(8) {
                    buf |= u64::from(data.get(p).copied().unwrap_or(0)) << i;
                    p += 1;
                }
                vbits += i64::from(bite);
            }
            if (0..=64 - bps_i).contains(&vbits) {
                if col ^ swap < w {
                    out[row * w + (col ^ swap)] = (buf << (64 - bps_i - vbits) >> (64 - bps_i)) as u16;
                }
            }
            if flags & 1 != 0 && col % 10 == 9 {
                p += 1;
            }
        }
        vbits -= rbits;
    }
    if p > data.len() {
        return Err(TRUNC.into());
    }
    Ok(out)
}

/// 16-bit samples in either byte order, shifted right by `shift`.
pub(crate) fn unpacked(data: &[u8], w: usize, h: usize, le: bool, shift: u32) -> Result<Vec<u16>, String> {
    let n = size(w, h, data)?;
    let data = data.get(..n * 2).ok_or(TRUNC)?;
    let mut out = plane(n);
    for (o, b) in out.iter_mut().zip(data.chunks_exact(2)) {
        *o = if le { u16::from_le_bytes([b[0], b[1]]) } else { u16::from_be_bytes([b[0], b[1]]) } >> shift;
    }
    Ok(out)
}

/// The `[top, left, bottom, right]` area of a `w` x `h` plane as (width, height, samples).
pub(crate) fn crop(v: &[u16], w: usize, h: usize, a: [usize; 4]) -> Result<(usize, usize, Vec<u16>), String> {
    let [t, l, b, r] = a;
    if t >= b || l >= r || b > h || r > w || v.len() < w * h {
        return Err("invalid raw sensor borders".into());
    }
    Ok((r - l, b - t, (t..b).flat_map(|y| v[y * w + l..y * w + r].iter().copied()).collect()))
}

// ---- MakerNotes ----

/// The data of MakerNote tag `tag`, to the end of the file. `mn` is the MakerNote's offset; Nikon type 2 and 3
/// notes carry their own TIFF header, Pentax "AOC" notes use file offsets, "PENTAX " notes offsets from the note.
pub(crate) fn makernote_tag(file: &[u8], mn: usize, le: bool, tag: u16) -> Option<&[u8]> {
    let m = file.get(mn..)?;
    let order = |o: usize| match file.get(o..o.checked_add(2)?)? {
        b"II" => Some(true),
        b"MM" => Some(false),
        _ => None,
    };
    let (ifd, base, le) = if m.starts_with(b"Nikon\0\x01") {
        // Type 1 (early Coolpix): the IFD after 8 bytes, offsets from the file start.
        (mn + 8, 0, le)
    } else if m.starts_with(b"Nikon\0") {
        let base = mn + 10;
        let le = order(base)?;
        if get2(file, base + 2, le).ok()? != 42 {
            return None;
        }
        (base.checked_add(get4(file, base + 4, le)? as usize)?, base, le)
    } else if m.starts_with(b"AOC\0") {
        (mn + 6, 0, le)
    } else if m.starts_with(b"PENTAX \0") {
        (mn + 10, mn, order(mn + 8)?)
    } else {
        (mn, 0, le)
    };
    let count = get2(file, ifd, le).ok()?;
    for i in 0..usize::from(count) {
        let e = ifd + 2 + 12 * i;
        if get2(file, e, le).ok()? == tag {
            let (typ, n) = (get2(file, e + 2, le).ok()?, get4(file, e + 4, le)? as usize);
            let unit = match typ {
                3 | 8 => 2,
                4 | 9 | 11 | 13 => 4,
                5 | 10 | 12 => 8,
                _ => 1,
            };
            let off = if n.saturating_mul(unit) <= 4 { e + 8 } else { base.checked_add(get4(file, e + 8, le)? as usize)? };
            return file.get(off..);
        }
    }
    None
}

#[cfg(test)]
#[path = "raw_codecs_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "raw_codecs_layout_tests.rs"]
mod layout_tests;
