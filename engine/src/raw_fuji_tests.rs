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
    // Codes the difference that reconstructs the target best: the nearest multiple of the table's step,
    // wrapped into the coded range.
    fn diff(&mut self, p: &Params, q: &Qt, k: u32, line: usize, pos: usize, pred: i32, neg: bool) -> Result<i32, String> {
        let v = i32::from(self.t[line * (p.lw + 2) + 1 + pos]);
        let m = 2 * q.base + 1;
        let d0 = if neg { pred - v } else { v - pred };
        let mut d = (d0 + if d0 >= 0 { q.base } else { -q.base }) / m;
        if d >= q.total / 2 {
            d -= q.total;
        } else if d < -q.total / 2 {
            d += q.total;
        }
        let code = if d >= 0 { 2 * d } else { -2 * d - 1 };
        let limit = p.max_bits - q.bits as i32 - 1;
        if code >> k < limit {
            self.put(0, (code >> k) as u32);
            self.put(1, 1);
            self.put(code & ((1 << k) - 1), k);
        } else {
            self.put(0, limit as u32);
            self.put(1, 1);
            self.put(code - 1, q.bits);
        }
        Ok(d)
    }
}

// The compressed stream (header, block sizes, q bases, blocks) of `img`, `w` x `h`, mosaicked with `cfa`;
// lossy when `qb` gives the quantization base of every 6-row group.
fn compress_q(img: &[u16], w: usize, h: usize, bits: u32, cfa: &Cfa, qb: Option<&[u8]>) -> Vec<u8> {
    let xtrans = cfa.n == 6;
    let p = Params::new(xtrans, bits, qb.is_none());
    let blocks = w.div_ceil(BLOCK);
    let (lines, mut data, mut sizes) = (h / 6, Vec::new(), Vec::new());
    for blk in 0..blocks {
        let width = BLOCK.min(w - blk * BLOCK);
        let mut e = Enc { t: vec![0; LINES * (p.lw + 2)], out: Vec::new(), acc: 0, n: 0 };
        let mut st = Block::new(&p);
        for g in 0..lines {
            if let Some(qb) = qb {
                st.base(&p, i32::from(qb[g]), g == 0);
            }
            e.t.fill(0);
            for r in 0..6 {
                for x in 0..width {
                    let (line, pos) = slot(&p, cfa, r, x);
                    e.t[line * (p.lw + 2) + 1 + pos] = img[(g * 6 + r) * w + blk * BLOCK + x];
                }
            }
            group(&mut e, &p, &mut st).unwrap();
            advance(&p, &mut st.buf);
        }
        e.flush();
        sizes.push(e.out.len());
        data.extend(e.out);
    }
    let mut b = vec![0x49, 0x53, u8::from(qb.is_none()), if xtrans { 16 } else { 0 }, bits as u8];
    for v in [h, blocks * BLOCK, w, BLOCK] {
        b.extend((v as u16).to_be_bytes());
    }
    b.push(blocks as u8);
    b.extend((lines as u16).to_be_bytes());
    sizes.iter().for_each(|s| b.extend((*s as u32).to_be_bytes()));
    b.resize(b.len().div_ceil(16) * 16, 0);
    if let Some(qb) = qb {
        for _ in 0..blocks {
            let mut row = qb[..lines].to_vec();
            row.resize(lines.div_ceil(16) * 16, 0);
            b.extend(row);
        }
    }
    b.extend(data);
    b
}

fn compress(img: &[u16], w: usize, h: usize, bits: u32, cfa: &Cfa) -> Vec<u8> {
    compress_q(img, w, h, bits, cfa, None)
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
fn xtrans_interpolated_positions_are_the_unfilled_slots() {
    // An even line position is interpolated exactly when no pixel of the 6-row group is stored there.
    let p = Params::new(true, 14, true);
    let cfa = Cfa { n: 6, p: XT.to_vec() };
    let mut filled = vec![false; LINES * p.lw];
    for r in 0..6 {
        for x in 0..BLOCK {
            let (line, pos) = slot(&p, &cfa, r, x);
            filled[line * p.lw + pos] = true;
        }
    }
    for line in (R0 + 2..G0).chain(G0 + 2..B0).chain(B0 + 2..LINES) {
        for pos in (0..p.lw).step_by(2) {
            assert_eq!(interpolated(&p, line, pos), !filled[line * p.lw + pos], "line {line} pos {pos}");
        }
        assert!((1..p.lw).step_by(2).all(|pos| filled[line * p.lw + pos]), "odd positions of line {line}");
    }
}

#[test]
fn lossy_round_trip_stays_within_the_quantization_step() {
    let (w, h) = (BLOCK + 48, 24);
    let qb = [0u8, 1, 3, 2];
    for (cfa, bits) in [(Cfa { n: 6, p: XT.to_vec() }, 14), (Cfa::from([0, 1, 1, 2]), 12)] {
        let img = image(w, h, bits, 11 + bits);
        let stream = compress_q(&img, w, h, bits, &cfa, Some(&qb));
        let hd = comp_header(&stream).expect("valid lossy header");
        assert!(!hd.lossless);
        let out = decompress(&hd, &stream, &cfa).unwrap();
        for (i, (a, b)) in out.iter().zip(&img).enumerate() {
            let base = i32::from(qb[i / w / 6]);
            assert!((i32::from(*a) - i32::from(*b)).abs() <= base, "pixel {i}: {a} vs {b}, base {base}, n={}", cfa.n);
        }
    }
}

#[test]
fn sixteen_bit_compressed_round_trip_and_header_flag() {
    let (w, h) = (BLOCK, 12);
    let cfa = Cfa { n: 6, p: XT.to_vec() };
    let img = image(w, h, 16, 3);
    let stream = compress(&img, w, h, 16, &cfa);
    let hd = comp_header(&stream).expect("16-bit header");
    assert!(decompress(&hd, &stream, &cfa).unwrap() == img);
    // Header byte 2 is the lossless flag; other values are rejected.
    let mut bad = stream.clone();
    bad[2] = 2;
    assert!(comp_header(&bad).is_none());
}

#[test]
fn hand_built_stream_decodes() {
    // A fresh 12-bit gradient set (64, 1) reads a 6-bit suffix after the unary prefix;
    // "1 000000" codes difference 0.
    let p = Params::new(false, 12, true);
    let q = Qt::main(p.max, 0);
    assert_eq!(bit_diff(max_diff(q.total), 1), 6);
    let mut bits = BitIn { b: &[0b1000_0001, 0b0101_0000], pos: 0, bit: 0 };
    let d = Coder::diff(&mut bits, &p, &q, 6, 0, 0, 0, false).unwrap();
    assert_eq!(d, 0);
    // "1 010100" (code 20) is difference +10; codes are zigzag, odd ones negative.
    assert_eq!(Coder::diff(&mut bits, &p, &q, 6, 0, 0, 0, false).unwrap(), 10);
    assert!(Coder::diff(&mut bits, &p, &q, 6, 0, 0, 0, false).is_err());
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
fn raf_bare_samples_in_either_byte_order_and_gray_world() {
    let (w, h) = (8, 6);
    let img: Vec<u16> = (0..w * h).map(|i| if (i / w) % 2 == 0 && i % 2 == 0 { 4000 } else { 1000 + i as u16 }).collect();
    // The S5Pro writes little-endian samples; the order is told by the smoother reading.
    for le in [true, false] {
        let data: Vec<u8> = img.iter().flat_map(|v| if le { v.to_le_bytes() } else { v.to_be_bytes() }).collect();
        assert_eq!(parse(&raf(&[(0x100, pair(h as u16, w as u16))], &data, &[])).unwrap().data, img, "le {le}");
    }
    let data: Vec<u8> = img.iter().flat_map(|v| v.to_le_bytes()).collect();
    let b = raf(&[(0x100, pair(h as u16, w as u16))], &data, &[]);
    let f = parse(&b).unwrap();
    assert_eq!((f.w, f.h, f.cfa.n, f.orient), (w, h, 2, 1));
    let (s, d, _, diag) = sensor(&b).unwrap();
    assert_eq!(diag, None);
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

#[test]
fn superccd_samples_land_on_the_rotated_canvas() {
    // 20 x 10 raw samples for a 16 x 8 image: left margin 2, top margin 0, 8 columns along the diagonal.
    let (w, h) = (20, 10);
    let img: Vec<u16> = (0..w * h).map(|i| 100 + i as u16).collect();
    let data: Vec<u8> = img.iter().flat_map(|v| v.to_be_bytes()).collect();
    for layout in [false, true] {
        let meta = [(0x100, pair(h as u16, w as u16)), (0x121, pair(8, 16)), (0x130, vec![if layout { 0x80 } else { 0 }, 0]), (0x2ff0, [300u16, 450, 300, 600].iter().flat_map(|v| v.to_be_bytes()).collect())];
        let b = raf(&meta, &data, &[]);
        let f = parse(&b).unwrap();
        let fw = if layout { 16 } else { 8 };
        assert_eq!((f.diag, f.w, f.h), (Some(fw), (8 >> usize::from(layout)) + fw, (8 >> usize::from(layout)) + fw - 1));
        let mut placed = 0;
        for row in 0..h {
            for col in 0..fw << usize::from(!layout) {
                let (y, x, f8) = (row as isize, col as isize, fw as isize);
                let (r, c) = if layout { (f8 - 1 - x + (y >> 1), x + ((y + 1) >> 1)) } else { (f8 - 1 + y - (x >> 1), y + ((x + 1) >> 1)) };
                if r >= 0 && c >= 0 && (r as usize) < f.h && (c as usize) < f.w {
                    assert_eq!(f.data[r as usize * f.w + c as usize], img[row * w + col + 2], "layout {layout} row {row} col {col}");
                    placed += 1;
                }
            }
        }
        assert!(placed >= 8 * 16 / 2, "layout {layout}: {placed} samples placed");
        assert_eq!(f.cfa, Cfa::from([1, 2, 0, 1]));
        // Developed and turned back: fw / sin 45 wide, (canvas height - fw) / sin 45 high.
        let r = decode(&b).unwrap();
        let s = 0.5f64.sqrt();
        assert_eq!((r.w, r.h), ((fw as f64 / s) as usize, ((f.h - fw) as f64 / s) as usize));
    }
}

#[test]
fn unrotate_turns_the_canvas_back() {
    // A canvas whose value is its row: rows of the turned image run along the canvas diagonal.
    let (w, h, fw) = (16, 15, 8);
    let rgb: Vec<u16> = (0..w * h).flat_map(|i| [(i / w * 100) as u16; 3]).collect();
    let (out, ow, oh) = unrotate(rgb, w, h, Some(fw));
    assert_eq!((ow, oh), (11, 9));
    // Output pixel (row, col) samples canvas row fw + (row - col) / sqrt 2, bilinearly.
    let s = 0.5f64.sqrt();
    for (row, col) in [(0, 0), (4, 2), (8, 1)] {
        let r = fw as f64 + (row as f64 - col as f64) * s;
        assert!((f64::from(out[(row * ow + col) * 3]) - r * 100.0).abs() <= 1.0, "({row}, {col})");
    }
    let (same, sw, sh) = unrotate(vec![1, 2, 3], 1, 1, None);
    assert_eq!((same, sw, sh), (vec![1, 2, 3], 1, 1));
}

#[test]
fn fuji_14bit_packing_reads_little_endian_words() {
    let (w, h) = (8, 4);
    let img: Vec<u16> = (0..w * h).map(|i| (i as u16 * 977 + 3) & 0x3FFF).collect();
    let stride = w * 14 / 8;
    let mut data = Vec::new();
    for r in 0..h {
        let (mut row, mut acc, mut n) = (Vec::new(), 0u32, 0);
        for v in &img[r * w..(r + 1) * w] {
            (acc, n) = ((acc << 14) | u32::from(*v), n + 14);
            while n >= 8 {
                n -= 8;
                row.push((acc >> n) as u8);
            }
        }
        row.chunks_exact_mut(4).for_each(|c| c.reverse());
        assert_eq!(row.len(), stride);
        data.extend(row);
    }
    let b = raf(&[(0x100, pair(h as u16, w as u16))], &data, &[]);
    assert!(parse(&b).unwrap().data == img);
}

// The X-Trans same-color 5x5 mean, for comparison: camera RGB per pixel.
fn mean5(v: &[f32], w: usize, h: usize, cfa: &Cfa) -> Vec<f32> {
    let mut out = vec![0f32; w * h * 3];
    for y in 0..h {
        for x in 0..w {
            let (mut sum, mut cnt) = ([0f32; 3], [0f32; 3]);
            for yy in y.saturating_sub(2).min(h - 5)..(y.saturating_sub(2).min(h - 5) + 5) {
                for xx in x.saturating_sub(2).min(w - 5)..(x.saturating_sub(2).min(w - 5) + 5) {
                    sum[cfa.at(yy, xx)] += v[yy * w + xx];
                    cnt[cfa.at(yy, xx)] += 1.0;
                }
            }
            for c in 0..3 {
                out[(y * w + x) * 3 + c] = if c == cfa.at(y, x) { v[y * w + x] } else { sum[c] / cnt[c] };
            }
        }
    }
    out
}

#[test]
fn xtrans_demosaic_beats_the_same_color_mean() {
    let (w, h) = (60, 48);
    let cfa = Cfa { n: 6, p: XT.to_vec() };
    let mosaic = |f: &dyn Fn(usize, usize) -> [f32; 3]| -> (Vec<f32>, Vec<[f32; 3]>) {
        let truth: Vec<[f32; 3]> = (0..w * h).map(|i| f(i / w, i % w)).collect();
        ((0..w * h).map(|i| truth[i][cfa.at(i / w, i % w)]).collect(), truth)
    };
    let inner = |i: usize| (8..h - 8).contains(&(i / w)) && (8..w - 8).contains(&(i % w));
    // A smooth color ramp, white balanced while interpolating: small error everywhere.
    let wb = [1.5, 1.0, 2.0];
    let (v, truth) = mosaic(&|y, x| [(0.2 + 0.5 * x as f32 / w as f32) / wb[0], 0.3 + 0.4 * y as f32 / h as f32, (0.7 - 0.3 * (x + y) as f32 / (w + h) as f32) / wb[2]]);
    let out = demosaic(&v, w, h, &cfa, wb);
    let worst = (0..w * h).filter(|i| inner(*i)).flat_map(|i| (0..3).map(move |c| (i, c))).map(|(i, c)| (out[i * 3 + c] - truth[i][c]).abs() * wb[c]).fold(0.0, f32::max);
    assert!(worst < 0.01, "ramp error {worst}");
    // Gray vertical and diagonal edges: much less false color than the 5x5 mean.
    let edges: [&dyn Fn(usize, usize) -> bool; 2] = [&|_, x| x >= 30, &|y, x| x + y >= 54];
    for edge in edges {
        let (v, _) = mosaic(&|y, x| [if edge(y, x) { 0.8 } else { 0.2 }; 3]);
        let chroma = |rgb: &[f32]| (0..w * h).filter(|i| inner(*i)).map(|i| (rgb[i * 3] - rgb[i * 3 + 1]).abs() + (rgb[i * 3 + 2] - rgb[i * 3 + 1]).abs()).fold(0.0, f32::max);
        let (new, old) = (chroma(&demosaic(&v, w, h, &cfa, [1.0; 3])), chroma(&mean5(&v, w, h, &cfa)));
        assert!(new < old / 2.0, "false color {new} vs mean {old}");
    }
}

#[test]
fn xtrans_bands_concatenate_to_the_whole_demosaic() {
    let cfa = Cfa { n: 6, p: XT.to_vec() };
    let wb = [1.7, 1.0, 1.3];
    for (w, h) in [(600, 530), (37, 41), (300, 512), (6, 7)] {
        let v: Vec<f32> = image(w, h, 14, (w * h) as u32).iter().map(|s| f32::from(*s) / 16383.0).collect();
        let whole = demosaic(&v, w, h, &cfa, wb);
        let band = |y0: usize, y1: usize| {
            let (r0, r1) = xtrans::band_rows(h, y0, y1);
            xtrans_band(&v[r0 * w..r1 * w], w, h, &XT, wb, y0, y1).unwrap()
        };
        let same = |out: Vec<f32>, what: &str| assert!(out.len() == whole.len() && out.iter().zip(&whole).all(|(a, b)| a.to_bits() == b.to_bits()), "{w}x{h} {what}");
        // Two bands split at every boundary, and one band per tile row.
        for k in (xtrans::BAND..h).step_by(xtrans::BAND) {
            same([band(0, k), band(k, h)].concat(), &format!("split at {k}"));
        }
        same((0..h).step_by(xtrans::BAND).flat_map(|y| band(y, (y + xtrans::BAND).min(h))).collect(), "per tile row");
    }
}

#[test]
fn xtrans_band_rejects_bad_input() {
    let (w, h) = (40, 300);
    let v = vec![0.5f32; w * h];
    let (r0, r1) = xtrans::band_rows(h, 0, 256);
    assert!(xtrans_band(&v[r0 * w..r1 * w], w, h, &XT, [1.0; 3], 0, 256).is_ok());
    assert!(xtrans_band(&v[r0 * w..r1 * w - 1], w, h, &XT, [1.0; 3], 0, 256).is_err());
    assert!(xtrans_band(&v[r0 * w..r1 * w], w, h, &XT[..35], [1.0; 3], 0, 256).is_err());
    assert!(xtrans_band(&v[r0 * w..r1 * w], w, h, &[3; 36], [1.0; 3], 0, 256).is_err());
    for (y0, y1) in [(0, 100), (10, 256), (256, 256), (256, 301), (0, 0)] {
        assert!(xtrans_band(&v, w, h, &XT, [1.0; 3], y0, y1).is_err(), "{y0}..{y1}");
    }
    assert!(xtrans_band(&v, 0, h, &XT, [1.0; 3], 0, 256).is_err());
    assert!(xtrans_band(&[], usize::MAX / 2, 4, &XT, [1.0; 3], 0, 4).is_err());
}

// A cropped, rotated, uncompressed X-Trans RAF of `w` x `h` sensor px.
fn xtrans_raf(w: usize, h: usize) -> Vec<u8> {
    let img = image(w + 4, h + 2, 14, 7);
    let data: Vec<u8> = img.iter().flat_map(|v| v.to_le_bytes()).collect();
    let sec = fuji_tiff(true, &[(0xF001, vec![w as u32 + 4]), (0xF002, vec![h as u32 + 2]), (0xF003, vec![14]), (0xF00A, vec![512; 36])], &data);
    let meta = [(0x100, pair(h as u16 + 2, w as u16 + 4)), (0x110, pair(1, 2)), (0x111, pair(h as u16, w as u16)), (0x131, xtrans_tag()), (0x2ff0, [302u16, 604, 302, 453].iter().flat_map(|v| v.to_be_bytes()).collect())];
    raf(&meta, &sec, &exif_jpeg(6))
}

#[test]
fn split_raf_bands_put_from_elsewhere_match_decode() {
    let (w, h) = (44, 530);
    let b = xtrans_raf(w, h);
    // The pipeline as one call: sensor, camera color, whole-image render, unrotate, orientation.
    let (s, mut d, o, diag) = sensor(&b).unwrap();
    color(&mut d, &Camera { make: "Fujifilm".into(), model: "X-T99".into(), wb: None });
    let (rgb, rw, rh) = unrotate(render(&s, &d), s.w, s.h, diag);
    let (rgb, rw, rh) = orient(rgb, rw, rh, o);
    let r = decode(&b).unwrap();
    assert_eq!((r.w, r.h), (rw, rh));
    assert!(r.rgb == rgb);
    // Bands 0 and 2 computed apart and put; band 1 left to `finish`.
    assert!(Split::new(&b[1..]).is_err());
    let mut sp = Split::new(&b).unwrap();
    assert_eq!(sp.blocks(), 0);
    assert!(sp.bands() == 0 && sp.size().is_err() && sp.band_input(0).is_err());
    sp.develop().unwrap();
    assert_eq!((sp.size().unwrap(), sp.bands()), ((w, h), 3));
    let (cfa, wb) = sp.pattern().unwrap();
    let (cfa, wb) = (cfa.to_vec(), wb);
    for i in [2, 0] {
        let (y0, y1) = sp.rows(i).unwrap();
        let out = xtrans_band(sp.band_input(i).unwrap(), w, h, &cfa, wb, y0, y1).unwrap();
        assert!(sp.put_band(i, &out[1..]).is_err());
        sp.put_band(i, &out).unwrap();
    }
    assert!(sp.rows(3).is_err() && sp.band_input(3).is_err() && sp.put_band(3, &[]).is_err());
    let p = sp.finish().unwrap();
    assert_eq!((p.w, p.h), (r.w, r.h));
    assert!(p.rgb == r.rgb);
    // A Bayer RAF has no bands and finishes like decode.
    let img = image(16, 12, 14, 3);
    let sec = fuji_tiff(true, &[(0xF001, vec![16]), (0xF002, vec![12]), (0xF003, vec![14])], &img.iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>());
    let b = raf(&[(0x100, pair(12, 16))], &sec, &[]);
    let mut sp = Split::new(&b).unwrap();
    sp.develop().unwrap();
    assert_eq!(sp.bands(), 0);
    assert!(sp.finish().unwrap().rgb == decode(&b).unwrap().rgb);
}

#[test]
fn split_raf_compressed_blocks_put_from_elsewhere_match_decode() {
    let (w, h, bits) = (2 * BLOCK + 24, 18, 14);
    let qb = [2u8, 0, 1];
    for (cfa, q) in [(Cfa { n: 6, p: XT.to_vec() }, None), (Cfa { n: 6, p: XT.to_vec() }, Some(&qb[..])), (Cfa::from([0, 1, 1, 2]), None)] {
        let img = image(w, h, bits, 21);
        let sec = fuji_tiff(false, &[(0xF001, vec![w as u32]), (0xF002, vec![h as u32]), (0xF003, vec![14])], &compress_q(&img, w, h, bits, &cfa, q));
        let mut meta = vec![(0x100, pair(h as u16, w as u16))];
        if cfa.n == 6 {
            meta.push((0x131, xtrans_tag()));
        }
        let b = raf(&meta, &sec, &[]);
        let r = decode(&b).unwrap();
        // Blocks 2 and 0 decoded apart and put; block 1 left to `develop`.
        let mut sp = Split::new(&b).unwrap();
        assert_eq!(sp.blocks(), 3);
        let (head, pat) = (sp.block_head().to_vec(), sp.block_pattern().to_vec());
        for i in [2, 0] {
            let cols = raf_block(&head, sp.block_input(i).unwrap(), &pat, i).unwrap();
            assert!(sp.put_block(i, &cols[1..]).is_err());
            sp.put_block(i, &cols).unwrap();
        }
        assert!(sp.block_input(3).is_err() && sp.put_block(3, &[]).is_err());
        // Bad inputs to the free function: wrong block bytes, index, pattern, header.
        let blk = sp.block_input(1).unwrap().to_vec();
        assert!(raf_block(&head, &blk[1..], &pat, 1).is_err());
        assert!(raf_block(&head, &blk, &pat, 3).is_err());
        assert!(raf_block(&head, &blk, &pat[..pat.len() - 1], 1).is_err());
        assert!(raf_block(&head[..15], &blk, &pat, 1).is_err());
        assert!(raf_block(&head[..17], &blk, &pat, 1).is_err());
        sp.develop().unwrap();
        assert_eq!(sp.blocks(), 0);
        let p = sp.finish().unwrap();
        assert_eq!((p.w, p.h), (r.w, r.h));
        assert!(p.rgb == r.rgb, "n={} lossy={}", cfa.n, q.is_some());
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

#[test]
fn xtrans_under_six_px_uses_the_same_color_mean() {
    // Below one pattern period the edge folding would shift pattern positions; the mean stays right.
    let cfa = Cfa { n: 6, p: XT.to_vec() };
    for (w, h) in [(13, 5), (5, 11), (6, 6)] {
        let v = (0..w * h).map(|i| if cfa.at(i / w, i % w) == 0 { 1.0 } else { 0.0 }).collect();
        let red = render(&Sensor { w, h, spp: 1, v, cfa: Some(cfa.clone()) }, &develop());
        assert!(red.chunks(3).all(|p| p == [65535, 0, 0]), "{w}x{h}");
    }
    assert!(xtrans_band(&[0.5; 13 * 5], 13, 5, &XT, [1.0; 3], 0, 5).is_err());
    assert!(xtrans_band(&[0.5; 6 * 6], 6, 6, &XT, [1.0; 3], 0, 6).is_ok());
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
