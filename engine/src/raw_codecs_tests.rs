use std::collections::HashMap;

use super::*;

// ---- Test-side encoders ----

// MSB-first bit writer; the last byte is padded with zero bits.
#[derive(Default)]
struct W {
    out: Vec<u8>,
    cur: u8,
    n: u32,
}

impl W {
    fn put(&mut self, v: u32, len: u32) {
        for k in (0..len).rev() {
            self.cur = (self.cur << 1) | ((v >> k) & 1) as u8;
            self.n += 1;
            if self.n == 8 {
                self.out.push(self.cur);
                (self.cur, self.n) = (0, 0);
            }
        }
    }
    fn finish(mut self) -> Vec<u8> {
        if self.n > 0 {
            self.out.push(self.cur << (8 - self.n));
        }
        self.out
    }
}

// Canonical codes of a dcraw-style tree (16 counts, then values): value -> (code, length), first wins.
fn codes(tree: &[u8; 32]) -> HashMap<u8, (u32, u32)> {
    let (mut m, mut code, mut k) = (HashMap::new(), 0u32, 16usize);
    for len in 1..=16u32 {
        for _ in 0..tree[len as usize - 1] {
            m.entry(tree[k]).or_insert((code, len));
            (code, k) = (code + 1, k + 1);
        }
        code <<= 1;
    }
    m
}

// JPEG difference category and its extra bits.
fn category(d: i32) -> (u32, u32) {
    let s = 32 - d.unsigned_abs().leading_zeros();
    (s, if d < 0 { (d + (1 << s) - 1) as u32 } else { d as u32 })
}

// Every difference a Nikon tree value can produce (the decoder's formula) -> (value, extra bits).
fn nikon_diffs(tree: &[u8; 32]) -> HashMap<i32, (u8, u32)> {
    let mut m = HashMap::new();
    for &v in &tree[16..] {
        let (len, shl) = (u32::from(v & 15), u32::from(v >> 4));
        for b in 0..1u32 << (len - shl) {
            let mut diff = if len == 0 { 0 } else { ((((b << 1) + 1) << shl) >> 1) as i32 };
            if len > 0 && diff & (1 << (len - 1)) == 0 {
                diff -= (1 << len) - i32::from(shl == 0);
            }
            m.entry(diff).or_insert((v, b));
        }
    }
    m
}

// Nikon stream of the pre-curve values `img`: tree `tree`, switching to `tree + 1` at row `split`.
fn nikon_encode(img: &[u16], w: usize, h: usize, tree: usize, split: usize, vpred0: [[u16; 2]; 2]) -> Vec<u8> {
    let mut wr = W::default();
    let (mut t, mut vpred, mut hpred) = (tree, vpred0, [0u16; 2]);
    for row in 0..h {
        if split > 0 && row == split {
            t += 1;
        }
        let (c, d) = (codes(&NIKON_TREE[t]), nikon_diffs(&NIKON_TREE[t]));
        for col in 0..w {
            let v = img[row * w + col];
            let pred = if col < 2 { vpred[row & 1][col] } else { hpred[col & 1] };
            let diff = i32::from(v) - i32::from(pred);
            let (val, bits) = *d.get(&diff).unwrap_or_else(|| panic!("difference {diff} has no code in tree {t}"));
            let (code, len) = c[&val];
            wr.put(code, len);
            wr.put(bits, u32::from(val & 15) - u32::from(val >> 4));
            if col < 2 {
                vpred[row & 1][col] = v;
            }
            hpred[col & 1] = v;
        }
    }
    wr.finish()
}

// Pentax stream with `code(category) -> (code, length)`; predictors start at zero.
fn pentax_encode(img: &[u16], w: usize, h: usize, code: impl Fn(u32) -> (u32, u32)) -> Vec<u8> {
    let mut wr = W::default();
    let (mut vpred, mut hpred) = ([[0u16; 2]; 2], [0u16; 2]);
    for row in 0..h {
        for col in 0..w {
            let v = img[row * w + col];
            let pred = if col < 2 { vpred[row & 1][col] } else { hpred[col & 1] };
            let (s, bits) = category(i32::from(v) - i32::from(pred));
            let (c, len) = code(s);
            wr.put(c, len);
            wr.put(bits, s);
            if col < 2 {
                vpred[row & 1][col] = v;
            }
            hpred[col & 1] = v;
        }
    }
    wr.finish()
}

fn olympus_pred(img: &[u16], w: usize, row: usize, col: usize) -> i32 {
    let at = |r: usize, c: usize| i32::from(img[r * w + c]);
    if row < 2 && col < 2 {
        0
    } else if row < 2 {
        at(row, col - 2)
    } else if col < 2 {
        at(row - 2, col)
    } else {
        let (wv, n, nw) = (at(row, col - 2), at(row - 2, col), at(row - 2, col - 2));
        if (wv < nw && nw < n) || (n < nw && nw < wv) {
            if (wv - nw).abs() > 32 || (n - nw).abs() > 32 { wv + n - nw } else { (wv + n) >> 1 }
        } else if (wv - nw).abs() > (n - nw).abs() {
            wv
        } else {
            n
        }
    }
}

// Olympus stream (7 header bytes, then the adaptive code per sample).
fn olympus_encode(img: &[u16], w: usize, h: usize) -> Vec<u8> {
    let mut wr = W::default();
    (0..7).for_each(|_| wr.put(0, 8));
    for row in 0..h {
        let mut acarry = [[0i32; 3]; 2];
        for col in 0..w {
            let carry = &mut acarry[col & 1];
            let i = if carry[2] < 3 { 2 } else { 0 };
            let mut nbits = 2 + i;
            while (carry[0] as u16 as u32) >> (nbits + i) != 0 {
                nbits += 1;
            }
            let r = i32::from(img[row * w + col]) - olympus_pred(img, w, row, col);
            let (low, diff) = (r & 3, r >> 2);
            let d = diff - carry[1];
            let (sign, c0) = if d >= 0 { (0, d) } else { (1, !d) };
            let high = (c0 >> nbits) as u32;
            wr.put(((sign << 2) | low) as u32, 3);
            if high < 12 {
                wr.put(1, high + 1);
            } else {
                assert!(high << 1 < 1 << (16 - nbits), "residual too large for the escape code");
                wr.put(0, 12);
                wr.put(high << 1, 16 - nbits);
            }
            wr.put((c0 as u32) & ((1 << nbits) - 1), nbits);
            carry[0] = c0;
            carry[1] = (diff * 3 + carry[1]) >> 5;
            carry[2] = if carry[0] > 16 { 0 } else { carry[2] + 1 };
        }
    }
    wr.finish()
}

// Sony ARW2 rows: per 32 columns two 16-byte blocks (even, then odd columns); values must be exact.
fn sony_encode(img: &[u16], w: usize, h: usize) -> Vec<u8> {
    let mut out = vec![0u8; w * h];
    for row in 0..h {
        for pair in 0..w / 32 {
            for half in 0..2 {
                let px: Vec<u16> = (0..16).map(|i| img[row * w + pair * 32 + half + 2 * i]).collect();
                let imax = (0..16).max_by_key(|i| (px[*i], std::cmp::Reverse(*i))).unwrap();
                let imin = (0..16).filter(|i| *i != imax).min_by_key(|i| px[*i]).unwrap();
                let (max, min) = (u128::from(px[imax]), u128::from(px[imin]));
                let mut sh = 0;
                while sh < 4 && 0x80 << sh <= max - min {
                    sh += 1;
                }
                let mut blk = max | (min << 11) | ((imax as u128) << 22) | ((imin as u128) << 26);
                let mut bit = 30;
                for (i, v) in px.iter().enumerate() {
                    if i != imax && i != imin {
                        let d = (u128::from(*v) - min) >> sh;
                        assert_eq!((d << sh) + min, u128::from(*v), "value not exact in its block");
                        blk |= d << bit;
                        bit += 7;
                    }
                }
                let o = row * w + pair * 32 + half * 16;
                out[o..o + 16].copy_from_slice(&blk.to_le_bytes());
            }
        }
    }
    out
}

// Panasonic writer mirroring the decoder's buffer addressing; trimmed after the last byte it wrote.
struct PanaW {
    bufs: Vec<Vec<u8>>,
    vbits: u32,
    last: usize,
}

impl PanaW {
    fn pos(chunk: usize, k: usize) -> usize {
        chunk * 0x4000 + if k < PANA_SPLIT { 0x4000 - PANA_SPLIT + k } else { k - PANA_SPLIT }
    }
    fn put(&mut self, v: u32, nbits: u32) {
        if self.vbits == 0 {
            self.bufs.push(vec![0; 0x4000]);
        }
        self.vbits = self.vbits.wrapping_sub(nbits) & 0x1ffff;
        let (byte, sh) = (((self.vbits >> 3) ^ 0x3ff0) as usize, self.vbits & 7);
        let (x, c) = (v << sh, self.bufs.len() - 1);
        self.bufs[c][byte] |= x as u8;
        self.last = self.last.max(Self::pos(c, byte) + 1);
        if sh + nbits > 8 {
            assert!(byte + 1 < 0x4000);
            self.bufs[c][byte + 1] |= (x >> 8) as u8;
            self.last = self.last.max(Self::pos(c, byte + 1) + 1);
        }
    }
    fn finish(self) -> Vec<u8> {
        let mut out = vec![];
        for b in &self.bufs {
            out.extend(&b[PANA_SPLIT..]);
            out.extend(&b[..PANA_SPLIT]);
        }
        out.truncate(self.last);
        out
    }
}

// One sample with shift `sh` after the first two of a block: (new prediction, 8-bit code) when exact.
fn pana_step(pred: i32, sh: u32, v: i32) -> Option<(i32, u32)> {
    if v == pred {
        return Some((pred, 0));
    }
    let mut p = pred - (0x80 << sh);
    if p < 0 || sh == 4 {
        p &= !(-1i32 << sh);
    }
    let j = (v - p) >> sh;
    ((1..=255).contains(&j) && p + (j << sh) == v).then_some((v, j as u32))
}

fn pana_encode(img: &[u16], w: usize, h: usize) -> Vec<u8> {
    assert_eq!(w % 14, 0);
    let mut pw = PanaW { bufs: vec![], vbits: 0, last: 0 };
    for row in 0..h {
        for blk in 0..w / 14 {
            let px: Vec<i32> = (0..14).map(|i| i32::from(img[row * w + blk * 14 + i])).collect();
            let mut pred = [px[0], px[1]];
            for v in &px[..2] {
                assert!(*v >= 16 && *v < 4096);
                pw.put((*v >> 4) as u32, 8);
                pw.put((*v & 15) as u32, 4);
            }
            for g in [2, 5, 8, 11] {
                let (sh, codes) = [0u32, 1, 2, 4]
                    .iter()
                    .find_map(|sh| {
                        let mut p = pred;
                        let codes: Option<Vec<u32>> = (g..g + 3)
                            .map(|i| {
                                let (np, j) = pana_step(p[i & 1], *sh, px[i])?;
                                p[i & 1] = np;
                                Some(j)
                            })
                            .collect();
                        codes.map(|c| (*sh, c))
                    })
                    .expect("no shift encodes the samples exactly");
                pw.put(match sh { 0 => 0, 1 => 1, 2 => 2, _ => 3 }, 2);
                for (k, j) in codes.iter().enumerate() {
                    pw.put(*j, 8);
                    pred[(g + k) & 1] = px[g + k];
                }
            }
        }
    }
    pw.finish()
}

// Deterministic pseudo-random bytes.
fn noise(n: usize, mut s: u32) -> Vec<u8> {
    (0..n)
        .map(|_| {
            s ^= s << 13;
            s ^= s >> 17;
            s ^= s << 5;
            s as u8
        })
        .collect()
}

// ---- Nikon ----

// Nikon NEF compression data: version, vertical predictors, curve size and values, split row at 562.
fn nikon_meta(ver: [u8; 2], vpred: [[u16; 2]; 2], curve: &[u16], split: u16, le: bool) -> Vec<u8> {
    let p = |v: u16| if le { v.to_le_bytes() } else { v.to_be_bytes() };
    let mut m = ver.to_vec();
    vpred.iter().flatten().for_each(|v| m.extend(p(*v)));
    m.extend(p(curve.len() as u16));
    curve.iter().for_each(|v| m.extend(p(*v)));
    if m.len() <= 562 {
        m.resize(564, 0);
        m[562..564].copy_from_slice(&p(split));
    }
    m
}

fn gradient(w: usize, h: usize, base: u16) -> Vec<u16> {
    (0..w * h).map(|i| base + (3 * (i % w) + 5 * (i / w)) as u16 + if i % 7 == 3 { 40 } else { 0 }).collect()
}

#[test]
fn nikon_lossless_12_and_14_bit_round_trip() {
    let (w, h) = (12, 4);
    let vp = [[2048, 2048], [2048, 2048]];
    let mut img = gradient(w, h, 1500);
    img[5] = 4000;
    img[17] = 3;
    let data = nikon_encode(&img, w, h, 2, 0, vp);
    let meta = nikon_meta([0x46, 0x30], vp, &[], 0, false);
    assert_eq!(nikon(&data, w, h, 12, &meta, false).unwrap(), img);
    let mut img14 = gradient(w, h, 9000);
    img14[9] = 16000;
    let data = nikon_encode(&img14, w, h, 5, 0, [[8192; 2]; 2]);
    let meta = nikon_meta([0x46, 0x30], [[8192; 2]; 2], &[], 0, true);
    assert_eq!(nikon(&data, w, h, 14, &meta, true).unwrap(), img14);
}

#[test]
fn nikon_lossy_split_with_interpolated_curve() {
    let (w, h) = (12, 4);
    let vp = [[1000, 1001], [1002, 1003]];
    // Pre-curve values; tree 0 has no code for differences of 32..127, tree 1 codes 33 with a shift.
    let mut img0: Vec<u16> = (0..w * h).map(|i| 1000 + (3 * (i % w) + 5 * (i / w)) as u16).collect();
    img0[4] = 1200;
    let mut img = img0.clone();
    img[2 * w + 6] = img[2 * w + 4] + 33;
    let data = nikon_encode(&img, w, h, 0, 2, vp);
    // 257 points sampled every 16 levels of a doubling curve: the interpolation doubles every level.
    let pts: Vec<u16> = (0..257).map(|k| (k * 32) as u16).collect();
    let meta = nikon_meta([0x44, 0x20], vp, &pts, 2, false);
    let want: Vec<u16> = img.iter().map(|v| v * 2).collect();
    assert_eq!(nikon(&data, w, h, 12, &meta, false).unwrap(), want);
    // A full lookup table (version 0x44 0x10): the table maps each level.
    let table: Vec<u16> = (0..4096).map(|v| 4095 - v).collect();
    let data = nikon_encode(&img0, w, h, 0, 0, vp);
    let meta = nikon_meta([0x44, 0x10], vp, &table, 0, false);
    let want: Vec<u16> = img0.iter().map(|v| 4095 - v).collect();
    assert_eq!(nikon(&data, w, h, 12, &meta, false).unwrap(), want);
}

#[test]
fn nikon_truncated_or_malformed_input_errs() {
    let (w, h) = (12, 4);
    let vp = [[2048, 2048], [2048, 2048]];
    let img = gradient(w, h, 1500);
    let data = nikon_encode(&img, w, h, 2, 0, vp);
    let meta = nikon_meta([0x46, 0x30], vp, &[], 0, false);
    for l in 0..data.len() {
        assert!(nikon(&data[..l], w, h, 12, &meta, false).is_err(), "data cut at {l}");
    }
    for l in 0..12 {
        assert!(nikon(&data, w, h, 12, &meta[..l], false).is_err(), "meta cut at {l}");
    }
    let lossy = nikon_meta([0x44, 0x20], vp, &[0, 4096], 0, false);
    assert!(nikon(&data, w, h, 12, &lossy[..100], false).is_err());
    assert!(nikon(&data, w, h, 16, &meta, false).is_err());
    assert!(nikon(&data, 1 << 20, 1 << 20, 12, &meta, false).is_err());
    for s in 1..40 {
        let _ = nikon(&noise(200, s), w, h, 12, &noise(600, s + 99), s % 2 == 0);
        let _ = nikon(&noise(200, s), w, h, 14, &meta, false);
    }
}

// ---- Pentax ----

// MakerNote 0x220 table: 13 categories with the 4-bit code equal to the category.
fn pentax_table(le: bool) -> Vec<u8> {
    let p = |v: u16| if le { v.to_le_bytes() } else { v.to_be_bytes() };
    let mut t = p(1).to_vec();
    t.extend([0; 12]);
    (0..13u16).for_each(|c| t.extend(p(c << 8)));
    t.extend([4u8; 13]);
    t
}

#[test]
fn pentax_default_and_makernote_tables_round_trip() {
    let (w, h) = (8, 4);
    let mut img = gradient(w, h, 600);
    img[3] = 4095;
    let def = codes(&PENTAX_TREE);
    let data = pentax_encode(&img, w, h, |s| def[&(s as u8)]);
    assert_eq!(pentax(&data, w, h, None, false).unwrap(), img);
    let data = pentax_encode(&img, w, h, |s| (s, 4));
    assert_eq!(pentax(&data, w, h, Some(&pentax_table(false)), false).unwrap(), img);
    assert_eq!(pentax(&data, w, h, Some(&pentax_table(true)), true).unwrap(), img);
}

#[test]
fn pentax_truncated_or_malformed_input_errs() {
    let (w, h) = (8, 4);
    let img = gradient(w, h, 600);
    let def = codes(&PENTAX_TREE);
    let data = pentax_encode(&img, w, h, |s| def[&(s as u8)]);
    for l in 0..data.len() {
        assert!(pentax(&data[..l], w, h, None, false).is_err(), "data cut at {l}");
    }
    let t = pentax_table(false);
    for l in 0..t.len() {
        assert!(pentax(&data, w, h, Some(&t[..l]), false).is_err(), "table cut at {l}");
    }
    // Code lengths of 0 or above 12 are invalid.
    let mut bad = t.clone();
    bad[14 + 26] = 13;
    assert!(pentax(&data, w, h, Some(&bad), false).is_err());
    for s in 1..40 {
        let _ = pentax(&noise(100, s), w, h, None, false);
        let _ = pentax(&noise(100, s), w, h, Some(&noise(60, s + 7)), true);
    }
}

// ---- Olympus ----

#[test]
fn olympus_round_trip() {
    let (w, h) = (10, 6);
    let mut img: Vec<u16> = noise(w * h * 2, 5).chunks(2).enumerate().map(|(i, b)| (300 + i * 37 + usize::from(b[0] & 63)) as u16 & 4095).collect();
    img[25] = 4095;
    img[26] = 0;
    img[40] = 2000;
    let data = olympus_encode(&img, w, h);
    assert_eq!(olympus(&data, w, h).unwrap(), img);
}

#[test]
fn olympus_truncated_or_malformed_input_errs() {
    let (w, h) = (10, 6);
    let img = gradient(w, h, 700);
    let data = olympus_encode(&img, w, h);
    for l in 0..data.len() {
        assert!(olympus(&data[..l], w, h).is_err(), "data cut at {l}");
    }
    for s in 1..40 {
        let _ = olympus(&noise(120, s), w, h);
    }
}

// ---- Sony ----

fn sony_image(w: usize, h: usize) -> Vec<u16> {
    // Blocks with spreads below 128 (no shift) and one block of multiples of 8 above 512 (shift 3).
    let mut img: Vec<u16> = (0..w * h).map(|i| (200 + (i * 13) % 120 + (i / w) * 50) as u16).collect();
    for i in 0..16 {
        img[32 + 1 + 2 * i] = 600 + 8 * ((i as u16 * 37) % 120);
    }
    img
}

#[test]
fn sony_arw2_round_trip_with_and_without_curve() {
    let (w, h) = (64, 3);
    let img = sony_image(w, h);
    let data = sony_encode(&img, w, h);
    let want: Vec<u16> = img.iter().map(|v| v * 2).collect();
    assert_eq!(sony_arw2(&data, w, h, None).unwrap(), want);
    // Knees at 1000, 2000, 3000 and 4000 of the 12-bit index, slopes 1, 2, 4, 8 and 16.
    let curve = |j: u32| -> u16 {
        (match j {
            0..=1000 => j,
            1001..=2000 => 1000 + 2 * (j - 1000),
            2001..=3000 => 3000 + 4 * (j - 2000),
            3001..=4000 => 7000 + 8 * (j - 3000),
            _ => 15000 + 16 * (j - 4000),
        }) as u16
    };
    let want: Vec<u16> = img.iter().map(|v| curve(u32::from(*v) * 2)).collect();
    assert_eq!(sony_arw2(&data, w, h, Some([4000, 8000, 12000, 16000])).unwrap(), want);
}

#[test]
fn sony_arw2_truncated_or_malformed_input_errs() {
    let (w, h) = (32, 2);
    let data = sony_encode(&sony_image(64, 2)[..64], w, h);
    for l in 0..data.len() {
        assert!(sony_arw2(&data[..l], w, h, None).is_err(), "data cut at {l}");
    }
    for s in 1..40 {
        let _ = sony_arw2(&noise(80, s), 40, 2, Some([s as u16; 4]));
        let _ = sony_arw2(&noise(80, s), 31, 2, None);
    }
}

// ---- Panasonic ----

#[test]
fn panasonic_round_trip_one_and_two_chunks() {
    let (w, h) = (28, 4);
    let mut img: Vec<u16> = (0..w * h).map(|i| (500 + (i % w) * 4 + (i / w) * 9) as u16).collect();
    // Second block of row 1 jumps by 3200 on even samples: shift 4 keeps the low four bits.
    let b = w + 14;
    img[b] = 500;
    for k in 2..14 {
        img[b + k] = if k % 2 == 0 { 3700 } else { img[b + 1] + 16 * 100 };
    }
    let data = pana_encode(&img, w, h);
    assert_eq!(panasonic(&data, w, h).unwrap(), img);
    let (w, h) = (140, 110);
    let img: Vec<u16> = (0..w * h).map(|i| (200 + (i / w) * 20 + (i % w) * 5) as u16).collect();
    let data = pana_encode(&img, w, h);
    assert!(data.len() > 0x4000);
    assert_eq!(panasonic(&data, w, h).unwrap(), img);
}

#[test]
fn panasonic_truncated_or_malformed_input_errs() {
    let (w, h) = (28, 2);
    let img: Vec<u16> = (0..w * h).map(|i| (800 + i * 3) as u16).collect();
    let data = pana_encode(&img, w, h);
    for l in (0..data.len()).rev().take(400).chain((0..data.len()).step_by(97)) {
        assert!(panasonic(&data[..l], w, h).is_err(), "data cut at {l}");
    }
    for s in 1..20 {
        let _ = panasonic(&noise(0x4100, s), w, h);
    }
}

#[test]
fn crop_keeps_the_visible_area() {
    let v: Vec<u16> = (0..20).collect();
    assert_eq!(crop(&v, 5, 4, [1, 1, 3, 4]).unwrap(), (3, 2, vec![6, 7, 8, 11, 12, 13]));
    assert!(crop(&v, 5, 4, [3, 0, 2, 5]).is_err());
    assert!(crop(&v, 5, 4, [0, 0, 9, 5]).is_err());
}

// ---- MakerNotes and whole files ----

enum T {
    S(Vec<u16>),
    L(Vec<u32>),
    U(Vec<u8>),
}

// A TIFF file builder in either byte order: blobs first, then IFDs with their out-of-line values.
struct Tf {
    le: bool,
    out: Vec<u8>,
}

impl Tf {
    fn new(le: bool, magic: u16) -> Tf {
        let mut t = Tf { le, out: if le { b"II".to_vec() } else { b"MM".to_vec() } };
        let m = t.p16(magic);
        t.out.extend(m);
        t.out.extend([0; 4]);
        t
    }
    fn p16(&self, v: u16) -> [u8; 2] {
        if self.le { v.to_le_bytes() } else { v.to_be_bytes() }
    }
    fn p32(&self, v: u32) -> [u8; 4] {
        if self.le { v.to_le_bytes() } else { v.to_be_bytes() }
    }
    fn blob(&mut self, b: &[u8]) -> u32 {
        let o = self.out.len() as u32;
        self.out.extend(b);
        if self.out.len() % 2 == 1 {
            self.out.push(0);
        }
        o
    }
    // An IFD at the end; returns its offset.
    fn ifd(&mut self, mut e: Vec<(u16, T)>) -> u32 {
        e.sort_by_key(|x| x.0);
        let at = self.out.len();
        let mut extra = at + 2 + e.len() * 12 + 4;
        let (mut dir, mut tail) = (self.p16(e.len() as u16).to_vec(), vec![]);
        for (tag, v) in e {
            let (typ, bytes, n): (u16, Vec<u8>, usize) = match v {
                T::S(v) => (3, v.iter().flat_map(|x| self.p16(*x)).collect(), v.len()),
                T::L(v) => (4, v.iter().flat_map(|x| self.p32(*x)).collect(), v.len()),
                T::U(v) => (7, v.clone(), v.len()),
            };
            dir.extend(self.p16(tag));
            dir.extend(self.p16(typ));
            dir.extend(self.p32(n as u32));
            if bytes.len() <= 4 {
                dir.extend(bytes.iter().copied().chain(std::iter::repeat(0)).take(4));
            } else {
                dir.extend(self.p32(extra as u32));
                extra += bytes.len() + bytes.len() % 2;
                tail.extend(&bytes);
                if bytes.len() % 2 == 1 {
                    tail.push(0);
                }
            }
        }
        dir.extend([0; 4]);
        self.out.extend(dir);
        self.out.extend(tail);
        at as u32
    }
    fn finish(mut self, ifd0: u32) -> Vec<u8> {
        let p = self.p32(ifd0);
        self.out[4..8].copy_from_slice(&p);
        self.out
    }
}

// A Nikon type 3 MakerNote (its own big-endian TIFF header) holding tag 0x96.
fn nikon_note(meta: &[u8]) -> Vec<u8> {
    let mut n = b"Nikon\0\x02\x10\0\0MM\0\x2a\0\0\0\x08".to_vec();
    n.extend(1u16.to_be_bytes());
    n.extend(0x96u16.to_be_bytes());
    n.extend(7u16.to_be_bytes());
    n.extend((meta.len() as u32).to_be_bytes());
    n.extend(26u32.to_be_bytes());
    n.extend(0u32.to_be_bytes());
    n.extend(meta);
    n
}

#[test]
fn makernote_tags_of_nikon_and_pentax_layouts() {
    let meta = nikon_meta([0x46, 0x30], [[1, 2], [3, 4]], &[], 0, false);
    let mut file = vec![0u8; 50];
    file.extend(nikon_note(&meta));
    assert_eq!(&makernote_tag(&file, 50, true, 0x96).unwrap()[..564], &meta[..]);
    assert!(makernote_tag(&file, 50, true, 0x97).is_none());
    // AOC: an IFD after 6 bytes, offsets from the file start, the file's byte order.
    let mut file = vec![0u8; 20];
    file.extend(b"AOC\0MM");
    file.extend(1u16.to_be_bytes());
    file.extend([0x02, 0x20, 0, 7, 0, 0, 0, 6, 0, 0, 0, 2]);
    file[2..5].copy_from_slice(&[9, 8, 7]);
    assert_eq!(&makernote_tag(&file, 20, false, 0x220).unwrap()[..3], &[9, 8, 7]);
    assert!(makernote_tag(&file, 20, true, 0x220).is_none_or(|s| s.len() < 3 || s[..3] != [9, 8, 7]));
    assert!(makernote_tag(&file[..30], 20, false, 0x220).is_none());
    for s in 1..30 {
        let _ = makernote_tag(&noise(300, s), (s * 7) as usize, s % 2 == 0, 0x96);
    }
}

fn cfa_ifd(w: usize, h: usize, bps: u16, comp: u16, off: u32, count: u32) -> Vec<(u16, T)> {
    vec![
        (256, T::L(vec![w as u32])),
        (257, T::L(vec![h as u32])),
        (258, T::S(vec![bps])),
        (259, T::S(vec![comp])),
        (262, T::S(vec![32803])),
        (273, T::L(vec![off])),
        (277, T::S(vec![1])),
        (279, T::L(vec![count])),
    ]
}

#[test]
fn decode_minimal_nef_pef_orf_arw_and_rw2_files() {
    use crate::raw::decode;
    // NEF, big-endian, lossless 12-bit with the MakerNote in the EXIF IFD.
    let (w, h) = (12, 4);
    let vp = [[2048, 2048], [2048, 2048]];
    let data = nikon_encode(&gradient(w, h, 1500), w, h, 2, 0, vp);
    let mut f = Tf::new(false, 42);
    let off = f.blob(&data);
    let exif = f.ifd(vec![(37500, T::U(nikon_note(&nikon_meta([0x46, 0x30], vp, &[], 0, false))))]);
    let mut e = cfa_ifd(w, h, 12, 34713, off, data.len() as u32);
    e.push((34665, T::L(vec![exif])));
    let ifd = f.ifd(e);
    let r = decode(&f.finish(ifd)).unwrap();
    assert_eq!((r.w, r.h, r.rgb.len()), (12, 4, 12 * 4 * 3));

    // PEF, big-endian, with the MakerNote 0x220 table.
    let (w, h) = (8, 4);
    let data = pentax_encode(&gradient(w, h, 600), w, h, |s| (s, 4));
    let mut f = Tf::new(false, 42);
    let off = f.blob(&data);
    let table = f.blob(&pentax_table(false));
    let mut note = b"AOC\0MM".to_vec();
    note.extend(1u16.to_be_bytes());
    note.extend([0x02, 0x20, 0, 7]);
    note.extend(53u32.to_be_bytes());
    note.extend(table.to_be_bytes());
    note.extend([0; 4]);
    let exif = f.ifd(vec![(37500, T::U(note))]);
    let mut e = cfa_ifd(w, h, 12, 65535, off, data.len() as u32);
    e.push((34665, T::L(vec![exif])));
    let ifd = f.ifd(e);
    let r = decode(&f.finish(ifd)).unwrap();
    assert_eq!((r.w, r.h), (8, 4));

    // ORF, little-endian "IIRO": compressed because the strip is smaller than w * h * 12 / 8.
    let (w, h) = (10, 6);
    let data = olympus_encode(&gradient(w, h, 700), w, h);
    assert!(data.len() < w * h * 12 / 8);
    let mut f = Tf::new(true, 0x4F52);
    let off = f.blob(&data);
    let mut e = cfa_ifd(w, h, 12, 1, off, data.len() as u32);
    e.retain(|x| x.0 != 262);
    let ifd = f.ifd(e);
    let r = decode(&f.finish(ifd)).unwrap();
    assert_eq!((r.w, r.h), (10, 6));

    // ARW2: 8 bits per sample, compression 32767, the tone curve in tag 0x7010.
    let (w, h) = (64, 3);
    let data = sony_encode(&sony_image(w, h), w, h);
    let mut f = Tf::new(true, 42);
    let off = f.blob(&data);
    let mut e = cfa_ifd(w, h, 8, 32767, off, data.len() as u32);
    e.push((0x7010, T::S(vec![4000, 8000, 12000, 16000])));
    let ifd = f.ifd(e);
    let r = decode(&f.finish(ifd)).unwrap();
    assert_eq!((r.w, r.h), (64, 3));

    // RW2: magic 0x55, sensor 28 x 6, borders 1/2/5/26, BGGR moves the crop to 2/3.
    let (w, h) = (28, 6);
    let img: Vec<u16> = (0..w * h).map(|i| (500 + (i % w) * 4 + (i / w) * 9) as u16).collect();
    let data = pana_encode(&img, w, h);
    let mut f = Tf::new(true, 0x55);
    let off = f.blob(&data);
    let s = |v: u16| T::S(vec![v]);
    let ifd = f.ifd(vec![(2, s(28)), (3, s(6)), (4, s(1)), (5, s(2)), (6, s(5)), (7, s(26)), (9, s(4)), (10, s(12)), (0x118, T::L(vec![off]))]);
    let file = f.finish(ifd);
    let r = decode(&file).unwrap();
    assert_eq!((r.w, r.h), (23, 3));
    // An unknown RawFormat is refused.
    let mut f = Tf::new(true, 0x55);
    let off = f.blob(&data);
    let ifd = f.ifd(vec![(2, s(28)), (3, s(6)), (0x2D, s(9)), (0x118, T::L(vec![off]))]);
    assert!(decode(&f.finish(ifd)).is_err());
    for l in (0..file.len()).step_by(61) {
        assert!(decode(&file[..l]).is_err(), "RW2 cut at {l}");
    }
}

// ---- Layouts behind maker compression labels ----

// Samples rising along each row: same at every color site, so any misread layout breaks the rise.
fn ramp(w: usize, h: usize) -> Vec<u16> {
    (0..w * h).map(|i| (300 + 60 * (i % w)) as u16).collect()
}

// Green of row 1 never falls from column 1 to w - 2.
fn assert_rises(r: &crate::raw::Raw, what: &str) {
    let g: Vec<u16> = (1..r.w - 1).map(|x| r.rgb[(r.w + x) * 3 + 1]).collect();
    assert!(g.windows(2).all(|p| p[0] <= p[1]) && g[0] < g[g.len() - 1], "{what}: {g:?}");
}

// One raw IFD over `data` (extra entries replace the defaults), in a file of byte order `le` and `magic`.
#[allow(clippy::too_many_arguments)]
fn one_ifd(le: bool, magic: u16, data: &[u8], mut e: Vec<(u16, T)>, w: usize, h: usize, bps: u16, comp: u16) -> Vec<u8> {
    let mut f = Tf::new(le, magic);
    let off = f.blob(data);
    let mut all = cfa_ifd(w, h, bps, comp, off, data.len() as u32);
    all.retain(|x| !e.iter().any(|y| y.0 == x.0));
    all.append(&mut e);
    let ifd = f.ifd(all);
    f.finish(ifd)
}

fn le12(img: &[u16]) -> Vec<u8> {
    img.chunks(2).flat_map(|p| [p[0] as u8, (p[0] >> 8) as u8 | (p[1] << 4) as u8, (p[1] >> 4) as u8]).collect()
}

#[test]
fn nef_arw_and_orf_layouts_decode_by_their_size() {
    use super::layout_tests::{arw1_encode, msb};
    use crate::raw::decode;
    // NEF 34713 holding D100 groups: 10 samples MSB first in 15 bytes plus a pad byte; width 13 in rows of 20.
    let (w, h) = (13, 4);
    let data: Vec<u8> = ramp(20, h).chunks(10).flat_map(|g| msb(g, 12).into_iter().chain([0])).collect();
    let r = decode(&one_ifd(false, 42, &data, vec![], w, h, 12, 34713)).unwrap();
    assert_eq!((r.w, r.h), (13, 4));
    assert_rises(&r, "D100");
    // NRW 34713: 12 bits left-aligned in big-endian words.
    let (w, h) = (12, 4);
    let data: Vec<u8> = ramp(w, h).iter().flat_map(|v| (v << 4).to_be_bytes()).collect();
    assert_rises(&decode(&one_ifd(true, 42, &data, vec![], w, h, 12, 34713)).unwrap(), "NRW");
    // NEF Huffman data without the MakerNote tag: zero predictors, linear curve, the lossy tree.
    let data = nikon_encode(&ramp(w, h), w, h, 0, 0, [[0, 0], [0, 0]]);
    assert_rises(&decode(&one_ifd(false, 42, &data, vec![], w, h, 12, 34713)).unwrap(), "NEF without 0x96");
    // ARW2 whose BitsPerSample says 14: one byte per sample marks it.
    let (w, h) = (64, 3);
    let data = sony_encode(&sony_image(w, h), w, h);
    assert_eq!(decode(&one_ifd(true, 42, &data, vec![], w, h, 14, 32767)).unwrap().w, 64);
    let (w, h) = (8, 4);
    // ARW 32767 at 12 bits in packed little-endian pairs; uncompressed 14 bits in 16-bit words.
    assert_rises(&decode(&one_ifd(true, 42, &le12(&ramp(w, h)), vec![], w, h, 12, 32767)).unwrap(), "ARW 12-bit packed");
    let words: Vec<u8> = ramp(w, h).iter().flat_map(|v| v.to_le_bytes()).collect();
    assert_rises(&decode(&one_ifd(true, 42, &words, vec![], w, h, 14, 1)).unwrap(), "ARW uncompressed");
    // ARW1: a stream size that matches no packing, 8 rows longer than the image.
    let data = arw1_encode(&ramp(w, h), w, h, 8);
    assert_rises(&decode(&one_ifd(true, 42, &data, vec![], w, h, 12, 32767)).unwrap(), "ARW1");
    // ORF 12-bit in 16-bit words (BitsPerSample 12), in 32-bit word streams, and in 10-sample groups.
    let (w, h) = (10, 4);
    let words: Vec<u8> = ramp(w, h).iter().flat_map(|v| v.to_le_bytes()).collect();
    assert_rises(&decode(&one_ifd(true, 0x4F52, &words, vec![], w, h, 12, 1)).unwrap(), "ORF 12 in 16");
    let mut s = msb(&ramp(w, h), 12);
    s.resize(s.len().div_ceil(4) * 4, 0);
    let data: Vec<u8> = s.chunks(4).flat_map(|c| [c[3], c[2], c[1], c[0]]).collect();
    assert_rises(&decode(&one_ifd(true, 0x4F52, &data, vec![], w, h, 12, 1)).unwrap(), "ORF 32-bit words");
    let data: Vec<u8> = ramp(w, h).chunks(10).flat_map(|g| le12(g).into_iter().chain([0])).collect();
    assert_rises(&decode(&one_ifd(true, 0x4F52, &data, vec![], w, h, 12, 1)).unwrap(), "ORF 10-sample groups");
    // Olympus E-300: dcraw's 20 unused columns on the right.
    let (w, h) = (30, 4);
    let words: Vec<u8> = ramp(w, h).iter().flat_map(|v| v.to_le_bytes()).collect();
    let e = vec![(271, T::U(b"OLYMPUS IMAGING CORP.\0".to_vec())), (272, T::U(b"E-300\0".to_vec()))];
    assert_eq!(decode(&one_ifd(true, 0x4F52, &words, e, w, h, 16, 1)).unwrap().w, 10);
}

#[test]
fn dslr_a100_reads_arw1_at_its_subifd_offset() {
    use super::layout_tests::arw1_encode;
    let (w, h) = (3872, 6);
    let img: Vec<u16> = ramp(w, h).iter().map(|v| v % 4096).collect();
    let data = arw1_encode(&img, w, h, 16);
    let mut f = Tf::new(true, 42);
    let off = f.blob(&data);
    let ifd = f.ifd(vec![(256, T::L(vec![w as u32])), (257, T::L(vec![h as u32])), (272, T::U(b"DSLR-A100\0".to_vec())), (330, T::L(vec![off]))]);
    let r = crate::raw::decode(&f.finish(ifd)).unwrap();
    assert_eq!((r.w, r.h), (3868, 2));
}

#[test]
fn pentax_raw_image_size_crops_the_sensor() {
    let (w, h) = (8, 6);
    let data = pentax_encode(&gradient(w, h, 600), w, h, |s| (s, 4));
    let mut f = Tf::new(false, 42);
    let off = f.blob(&data);
    let table = f.blob(&pentax_table(false));
    let mut note = b"AOC\0MM".to_vec();
    note.extend(2u16.to_be_bytes());
    note.extend([0x00, 0x39, 0, 3, 0, 0, 0, 2, 0, 6, 0, 4]);
    note.extend([0x02, 0x20, 0, 7]);
    note.extend(53u32.to_be_bytes());
    note.extend(table.to_be_bytes());
    note.extend([0; 4]);
    let exif = f.ifd(vec![(37500, T::U(note))]);
    let mut e = cfa_ifd(w, h, 12, 65535, off, data.len() as u32);
    e.push((34665, T::L(vec![exif])));
    e.push((271, T::U(b"PENTAX Corporation \0".to_vec())));
    let ifd = f.ifd(e);
    let r = crate::raw::decode(&f.finish(ifd)).unwrap();
    assert_eq!((r.w, r.h), (6, 4));
}

#[test]
fn rw2_formats_5_to_7_and_black_level_tags() {
    use super::layout_tests::{lsb_packet, pana_chunks, top_packet};
    let s = |v: u16| T::S(vec![v]);
    let rw2 = |data: &[u8], fmt: u16, bps: u16, w: usize, h: usize, extra: Vec<(u16, T)>| {
        let mut f = Tf::new(true, 0x55);
        let off = f.blob(data);
        let mut e = vec![(2, s(w as u16)), (3, s(h as u16)), (0x0A, s(bps)), (0x2D, s(fmt)), (0x118, T::L(vec![off]))];
        e.extend(extra);
        let ifd = f.ifd(e);
        crate::raw::decode(&f.finish(ifd))
    };
    let (w, h) = (20, 4);
    let packets: Vec<u8> = ramp(w, h).chunks(10).flat_map(|p| lsb_packet(&p.iter().map(|v| (u32::from(*v), 12)).collect::<Vec<_>>())).collect();
    assert_rises(&rw2(&pana_chunks(&packets), 5, 12, w, h, vec![]).unwrap(), "RW2 format 5");
    assert_rises(&rw2(&packets, 7, 12, w, h, vec![]).unwrap(), "RW2 format 7");
    // Format 6 at 12 bits: one packet of 14 samples per row, each +60 from its left neighbor.
    let v6: Vec<u8> = (0..3)
        .flat_map(|_| {
            let mut f = vec![(315, 12), (375, 12)];
            for _ in 0..4 {
                f.push((0, 2));
                f.extend([(0x80 + 120, 8); 3]);
            }
            top_packet(&f)
        })
        .collect();
    assert_rises(&rw2(&v6, 6, 12, 14, 3, vec![]).unwrap(), "RW2 format 6");
    // Black tags (format 5 adds nothing): with black 100 the darkest sample (300) no longer renders black.
    let black = |b: u16| vec![(0x1C, s(b)), (0x1D, s(b)), (0x1E, s(b))];
    let dark = |r: &crate::raw::Raw| *r.rgb.iter().min().unwrap();
    assert_eq!(dark(&rw2(&pana_chunks(&packets), 5, 12, w, h, vec![]).unwrap()), 0);
    assert!(dark(&rw2(&pana_chunks(&packets), 5, 12, w, h, black(100)).unwrap()) > 0);
}
