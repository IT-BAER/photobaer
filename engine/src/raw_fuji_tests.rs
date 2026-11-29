use super::*;
use super::super::{decode, render};

// Absolute X-Trans pattern (rows of the sensor from its origin), 0 R, 1 G, 2 B.
const XT: [u8; 36] = [
    1, 1, 0, 1, 1, 2, //
    1, 1, 2, 1, 1, 0, //
    2, 0, 1, 0, 2, 1, //
    1, 1, 2, 1, 1, 0, //
    1, 1, 0, 1, 1, 2, //
    0, 2, 1, 2, 0, 1,
];

fn lcg(seed: &mut u32) -> u32 {
    *seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
    *seed >> 8
}

// A smooth ramp with noise and occasional spikes, so both the short and the escape codes occur.
fn image(w: usize, h: usize, bits: u32, seed: u32) -> Vec<u16> {
    let (max, mut s) = ((1u32 << bits) - 1, seed);
    (0..w * h)
        .map(|i| {
            let r = lcg(&mut s);
            let v = if r % 97 == 0 { r % (max + 1) } else { ((i % w) as u32 * 3 + (i / w) as u32 * 5 + r % 40) % (max + 1) };
            v as u16
        })
        .collect()
}

// ---- Container builders ----

// A TIFF holding IFD0 -> FujiIFD with LONG entries; `data` follows at offset 512.
fn fuji_tiff(le: bool, tags: &[(u16, Vec<u32>)], data: &[u8]) -> Vec<u8> {
    let p16 = |v: u16| if le { v.to_le_bytes() } else { v.to_be_bytes() };
    let p32 = |v: u32| if le { v.to_le_bytes() } else { v.to_be_bytes() };
    let mut b = if le { b"II*\0".to_vec() } else { b"MM\0*".to_vec() };
    b.extend(p32(8));
    b.extend(p16(1));
    b.extend(p16(0xF000));
    b.extend(p16(4));
    b.extend(p32(1));
    b.extend(p32(26));
    b.extend(p32(0));
    let mut tags = tags.to_vec();
    tags.push((0xF007, vec![512]));
    tags.push((0xF008, vec![data.len() as u32]));
    tags.sort_by_key(|t| t.0);
    b.extend(p16(tags.len() as u16));
    let mut extra = 26 + 2 + tags.len() * 12 + 4;
    let mut tail = Vec::new();
    for (tag, v) in &tags {
        b.extend(p16(*tag));
        b.extend(p16(4));
        b.extend(p32(v.len() as u32));
        if v.len() == 1 {
            b.extend(p32(v[0]));
        } else {
            b.extend(p32(extra as u32));
            v.iter().for_each(|x| tail.extend(p32(*x)));
            extra += v.len() * 4;
        }
    }
    b.extend(p32(0));
    b.extend(tail);
    assert!(b.len() <= 512);
    b.resize(512, 0);
    b.extend(data);
    b
}

fn exif_jpeg(orientation: u16) -> Vec<u8> {
    let mut tiff = b"II*\0".to_vec();
    tiff.extend(8u32.to_le_bytes());
    tiff.extend(1u16.to_le_bytes());
    tiff.extend(274u16.to_le_bytes());
    tiff.extend(3u16.to_le_bytes());
    tiff.extend(1u32.to_le_bytes());
    tiff.extend(u32::from(orientation).to_le_bytes());
    tiff.extend(0u32.to_le_bytes());
    let mut j = vec![0xFF, 0xD8, 0xFF, 0xE1];
    j.extend(((tiff.len() + 8) as u16).to_be_bytes());
    j.extend(b"Exif\0\0");
    j.extend(tiff);
    j.extend([0xFF, 0xD9]);
    j
}

fn raf(meta: &[(u16, Vec<u8>)], section: &[u8], jpeg: &[u8]) -> Vec<u8> {
    let mut m = (meta.len() as u32).to_be_bytes().to_vec();
    for (tag, d) in meta {
        m.extend(tag.to_be_bytes());
        m.extend((d.len() as u16).to_be_bytes());
        m.extend(d);
    }
    let mut b = MAGIC.to_vec();
    b.extend(b"0201FF129502X-T99");
    b.resize(84, 0);
    let (j, mo) = (108, 108 + jpeg.len());
    let so = mo + m.len();
    for v in [j, jpeg.len(), mo, m.len(), so, section.len()] {
        b.extend((v as u32).to_be_bytes());
    }
    b.extend(jpeg);
    b.extend(m);
    b.extend(section);
    b
}

fn pair(a: u16, b: u16) -> Vec<u8> {
    [a.to_be_bytes(), b.to_be_bytes()].concat()
}

// ---- Test-side encoder of the compressed format ----

struct Enc {
    t: Vec<u16>,
    out: Vec<u8>,
    acc: u8,
    n: u32,
}

impl Enc {
    fn put(&mut self, v: i32, bits: u32) {
        for i in (0..bits).rev() {
            self.acc = (self.acc << 1) | (v.checked_shr(i).unwrap_or(0) & 1) as u8;
            self.n += 1;
            if self.n == 8 {
                self.out.push(self.acc);
                (self.acc, self.n) = (0, 0);
            }
        }
    }
    fn flush(&mut self) {
        if self.n > 0 {
            self.put(0, 8 - self.n);
        }
    }
}

impl Coder for Enc {
    fn diff(&mut self, p: &Params, k: u32, line: usize, pos: usize, pred: i32, neg: bool) -> Result<i32, String> {
        let v = i32::from(self.t[line * (p.lw + 2) + 1 + pos]);
        let mut d = if neg { pred - v } else { v - pred };
        if d >= p.total / 2 {
            d -= p.total;
        } else if d < -p.total / 2 {
            d += p.total;
        }
        let code = if d >= 0 { 2 * d } else { -2 * d - 1 };
        if code >> k < p.limit {
            self.put(0, (code >> k) as u32);
            self.put(1, 1);
            self.put(code & ((1 << k) - 1), k);
        } else {
            self.put(0, p.limit as u32);
            self.put(1, 1);
            self.put(code - 1, p.bits);
        }
        Ok(d)
    }
}

// The compressed stream (header, block sizes, blocks) of `img`, `w` x `h`, mosaicked with `cfa`.
fn compress(img: &[u16], w: usize, h: usize, bits: u32, cfa: &Cfa) -> Vec<u8> {
    let xtrans = cfa.n == 6;
    let p = Params::new(xtrans, bits);
    let blocks = w.div_ceil(BLOCK);
    let mut data = Vec::new();
    let mut sizes = Vec::new();
    for blk in 0..blocks {
        let bw = BLOCK.min(w - blk * BLOCK);
        let mut e = Enc { t: vec![0; LINES * (p.lw + 2)], out: Vec::new(), acc: 0, n: 0 };
        let mut buf = vec![0u16; LINES * (p.lw + 2)];
        let (mut ge, mut go) = ([[(p.max_diff, 1); 41]; 3], [[(p.max_diff, 1); 41]; 3]);
        for g in 0..h / 6 {
            e.t.fill(0);
            for r in 0..6 {
                for x in 0..bw {
                    let (line, pos) = slot(&p, cfa, r, x);
                    e.t[line * (p.lw + 2) + 1 + pos] = img[(g * 6 + r) * w + blk * BLOCK + x];
                }
            }
            group(&mut e, &p, &mut buf, &mut ge, &mut go).unwrap();
            advance(&p, &mut buf);
        }
        e.flush();
        sizes.push(e.out.len());
        data.extend(e.out);
    }
    let mut b = vec![0x49, 0x53, 1, if xtrans { 16 } else { 0 }, bits as u8];
    for v in [h, blocks * BLOCK, w, BLOCK] {
        b.extend((v as u16).to_be_bytes());
    }
    b.push(blocks as u8);
    b.extend(((h / 6) as u16).to_be_bytes());
    sizes.iter().for_each(|s| b.extend((*s as u32).to_be_bytes()));
    b.resize(b.len().div_ceil(16) * 16, 0);
    b.extend(data);
    b
}

fn xtrans_tag() -> Vec<u8> {
    XT.iter().rev().copied().collect()
}

#[test]
fn compressed_round_trip_bayer_and_xtrans() {
    let (w, h) = (BLOCK + 48, 12);
    for (cfa, bits) in [(Cfa::from([0, 1, 1, 2]), 14), (Cfa::from([1, 2, 0, 1]), 12), (Cfa { n: 6, p: XT.to_vec() }, 14), (Cfa { n: 6, p: XT.to_vec() }, 12)] {
        let img = image(w, h, bits, 7 + bits);
        let stream = compress(&img, w, h, bits, &cfa);
        let hd = comp_header(&stream).expect("valid header");
        assert_eq!((hd.w, hd.h, hd.blocks, hd.xtrans), (w, h, 2, cfa.n == 6));
        let out = decompress(&hd, &stream, &cfa).unwrap();
        let bad = out.iter().zip(&img).position(|(a, b)| a != b);
        assert_eq!(bad, None, "first mismatch for n={} bits={bits}", cfa.n);
    }
}

#[test]
fn hand_built_stream_decodes() {
    // A fresh 12-bit gradient set (64, 1) reads a 6-bit suffix after the unary prefix;
    // "1 000000" codes difference 0.
    let p = Params::new(false, 12);
    assert_eq!(bit_diff(p.max_diff, 1), 6);
    let mut bits = BitIn { b: &[0b1000_0001, 0b0101_0000], pos: 0, bit: 0 };
    let d = Coder::diff(&mut bits, &p, 6, 0, 0, 0, false).unwrap();
    assert_eq!(d, 0);
    // "1 010100" (code 20) is difference +10; codes are zigzag, odd ones negative.
    assert_eq!(Coder::diff(&mut bits, &p, 6, 0, 0, 0, false).unwrap(), 10);
    assert!(Coder::diff(&mut bits, &p, 6, 0, 0, 0, false).is_err());
}

#[test]
fn raf_uncompressed_xtrans_with_crop_wb_and_orientation() {
    let (w, h) = (18, 12);
    let img: Vec<u16> = (0..w * h).map(|i| 1024 + i as u16 * 7).collect();
    let data: Vec<u8> = img.iter().flat_map(|v| v.to_le_bytes()).collect();
    let sec = fuji_tiff(true, &[(0xF001, vec![w as u32]), (0xF002, vec![h as u32]), (0xF003, vec![14]), (0xF00A, vec![1024; 36])], &data);
    let meta = [(0x100, pair(h as u16, w as u16)), (0x110, pair(1, 2)), (0x111, pair(8, 12)), (0x130, vec![0, 8]), (0x131, xtrans_tag()), (0x2ff0, [302u16, 604, 302, 453].iter().flat_map(|v| v.to_be_bytes()).collect())];
    let b = raf(&meta, &sec, &exif_jpeg(6));
    let f = parse(&b).unwrap();
    assert_eq!((f.w, f.h, f.black, f.white, f.orient), (12, 8, 1024.0, 16383.0, 6));
    assert_eq!(f.data[0], img[w + 2]);
    assert_eq!(f.data[12 * 8 - 1], img[8 * w + 13]);
    assert_eq!(f.cfa.n, 6);
    assert!((0..36).all(|i| f.cfa.at(i / 6, i % 6) == XT[((i / 6 + 1) % 6) * 6 + (i % 6 + 2) % 6] as usize));
    assert_eq!(f.wb, Some([2.0, 1.0, 1.5]));
    let r = decode(&b).unwrap();
    assert_eq!((r.w, r.h, r.rgb.len()), (8, 12, 8 * 12 * 3));
}

#[test]
fn raf_bare_big_endian_bayer_and_gray_world() {
    let (w, h) = (8, 6);
    let img: Vec<u16> = (0..w * h).map(|i| if (i / w) % 2 == 0 && i % 2 == 0 { 4000 } else { 1000 + i as u16 }).collect();
    let data: Vec<u8> = img.iter().flat_map(|v| v.to_be_bytes()).collect();
    let b = raf(&[(0x100, pair(h as u16, w as u16))], &data, &[]);
    let f = parse(&b).unwrap();
    assert_eq!((f.w, f.h, f.cfa.n, f.orient), (w, h, 2, 1));
    assert_eq!(f.data, img);
    let (s, d, _) = sensor(&b).unwrap();
    assert_eq!((s.w, s.h), (w, h));
    assert!(d.wb[0] < d.wb[1], "gray world lowers the bright red channel: {:?}", d.wb);
}

#[test]
fn raf_compressed_xtrans_in_container() {
    let (w, h, bits) = (BLOCK + 24, 18, 14);
    let img = image(w, h, bits, 99);
    let sec = fuji_tiff(false, &[(0xF001, vec![w as u32]), (0xF002, vec![h as u32]), (0xF003, vec![14])], &compress(&img, w, h, bits, &Cfa { n: 6, p: XT.to_vec() }));
    let b = raf(&[(0x100, pair(h as u16, w as u16)), (0x131, xtrans_tag())], &sec, &[]);
    let f = parse(&b).unwrap();
    assert_eq!((f.w, f.h, f.white), (w, h, 16383.0));
    assert!(f.data == img);
    // A Bayer file whose stream claims X-Trans is rejected.
    let b = raf(&[(0x100, pair(h as u16, w as u16))], &sec, &[]);
    assert!(parse(&b).is_err());
}

#[test]
fn truncated_and_corrupt_input_errors_without_panics() {
    let (w, h, bits) = (BLOCK, 12, 12);
    let img = image(w, h, bits, 5);
    let comp = fuji_tiff(true, &[(0xF003, vec![12])], &compress(&img, w, h, bits, &Cfa::from([0, 1, 1, 2])));
    let unc: Vec<u8> = (0..36 * 2).map(|i| i as u8).collect();
    for b in [raf(&[(0x100, pair(6, w as u16))], &comp, &exif_jpeg(3)), raf(&[(0x100, pair(6, 6)), (0x131, xtrans_tag())], &unc, &[])] {
        assert!(decode(&b).is_ok());
        for n in (0..b.len()).step_by(7).chain([b.len() - 1]) {
            assert!(decode(&b[..n]).is_err(), "prefix {n} of {}", b.len());
        }
        let mut s = 1u32;
        for _ in 0..200 {
            let mut c = b.clone();
            let i = lcg(&mut s) as usize % c.len();
            c[i] ^= 1 << (lcg(&mut s) % 8);
            let _ = decode(&c);
        }
    }
}

fn develop() -> Develop {
    Develop { wb: [1.0; 3], m: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]], gain: 1.0 }
}

#[test]
fn xtrans_demosaic_flat_gray_and_red() {
    let (w, h) = (13, 11);
    let cfa = Cfa { n: 6, p: XT.to_vec() };
    let gray = render(&Sensor { w, h, spp: 1, v: vec![0.5; w * h], cfa: Some(cfa.clone()) }, &develop());
    assert!(gray.chunks(3).all(|p| p[0] == p[1] && p[1] == p[2] && p[0] == gray[0]));
    let v = (0..w * h).map(|i| if cfa.at(i / w, i % w) == 0 { 1.0 } else { 0.0 }).collect();
    let red = render(&Sensor { w, h, spp: 1, v, cfa: Some(cfa) }, &develop());
    assert!(red.chunks(3).all(|p| p == [65535, 0, 0]));
}

// The 3x3 bilinear demosaic as it was for 2x2 patterns.
fn reference(s: &Sensor, p: [u8; 4], d: &Develop) -> Vec<u16> {
    let lut = super::super::encode_lut();
    let (w, h) = (s.w, s.h);
    let mut out = vec![0u16; w * h * 3];
    let m = d.m.map(|r| r.map(|v| v as f32));
    for y in 0..h {
        for x in 0..w {
            let mut cam = [0f32; 3];
            let (mut sum, mut cnt) = ([0f32; 3], [0f32; 3]);
            let own = p[(y & 1) * 2 + (x & 1)] as usize;
            for yy in y.saturating_sub(1)..(y + 2).min(h) {
                for xx in x.saturating_sub(1)..(x + 2).min(w) {
                    let c = p[(yy & 1) * 2 + (xx & 1)] as usize;
                    if c != own || (yy == y && xx == x) {
                        sum[c] += s.v[yy * w + xx];
                        cnt[c] += 1.0;
                    }
                }
            }
            for c in 0..3 {
                cam[c] = if c == own { s.v[y * w + x] } else if cnt[c] > 0.0 { sum[c] / cnt[c] } else { 0.0 };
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

#[test]
fn bayer_render_matches_the_3x3_reference() {
    let (w, h) = (9, 7);
    let mut seed = 3;
    let v: Vec<f32> = (0..w * h).map(|_| (lcg(&mut seed) % 1000) as f32 / 900.0).collect();
    let d = Develop { wb: [1.7, 1.0, 1.3], m: [[1.2, -0.1, -0.1], [-0.2, 1.3, -0.1], [0.0, -0.3, 1.3]], gain: 1.1 };
    for p in [[0, 1, 1, 2], [2, 1, 1, 0], [1, 0, 2, 1], [1, 2, 0, 1]] {
        let s = Sensor { w, h, spp: 1, v: v.clone(), cfa: Some(p.into()) };
        assert!(render(&s, &d) == reference(&s, p, &d));
    }
}

#[test]
fn dng_cfa_pattern_6x6_is_accepted() {
    // IFD with CFARepeatPatternDim (SHORT 6, 6) and CFAPattern (36 BYTEs at offset 40).
    let mut b = vec![2, 0];
    b.extend([0x8D, 0x82, 3, 0, 2, 0, 0, 0, 6, 0, 6, 0]);
    b.extend([0x8E, 0x82, 1, 0, 36, 0, 0, 0, 40, 0, 0, 0]);
    b.extend([0; 4]);
    b.resize(40, 0);
    b.extend(XT);
    let t = Tiff { b: &b, le: true };
    let (ifd, _) = t.ifd(0).unwrap();
    assert_eq!(super::super::cfa_of(&t, &ifd).unwrap(), Some(Cfa { n: 6, p: XT.to_vec() }));
    (b[10], b[12]) = (3, 3);
    let t = Tiff { b: &b, le: true };
    assert!(super::super::cfa_of(&t, &t.ifd(0).unwrap().0).is_err());
}
