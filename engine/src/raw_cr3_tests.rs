use super::*;

// ---- A test-side CRX encoder ----

#[derive(Default)]
struct BitWriter {
    out: Vec<u8>,
    acc: u32,
    n: u32,
}

impl BitWriter {
    fn put(&mut self, v: u32, n: u32) {
        for i in (0..n).rev() {
            self.acc = (self.acc << 1) | ((v >> i) & 1);
            self.n += 1;
            if self.n == 8 {
                self.out.push(self.acc as u8);
                (self.acc, self.n) = (0, 0);
            }
        }
    }
    fn golomb(&mut self, code: u32, k: u32) {
        let q = code >> k;
        if q >= 41 {
            assert!(code < 1 << 21);
            (0..41).for_each(|_| self.put(0, 1));
            self.put(1, 1);
            self.put(code, 21);
        } else {
            (0..q).for_each(|_| self.put(0, 1));
            self.put(1, 1);
            self.put(code & ((1u32 << k) - 1), k);
        }
    }
    fn finish(mut self) -> Vec<u8> {
        if self.n > 0 {
            self.put(0, 8 - self.n);
        }
        self.out
    }
}

fn unsigned(v: i32) -> u32 {
    if v >= 0 { (v as u32) << 1 } else { ((-v as u32) << 1) - 1 }
}

/// Mirrors `Lines`: codes lines of `w` values.
struct Enc {
    bw: BitWriter,
    w: usize,
    partial: bool,
    line: usize,
    k: u32,
    s: usize,
    prev: Vec<i32>,
    cur: Vec<i32>,
    kb: Vec<i32>,
    t: Vec<i32>,
    qk: u32,
}

impl Enc {
    fn new(w: usize, partial: bool) -> Enc {
        Enc { bw: BitWriter::default(), w, partial, line: 0, k: 0, s: 0, prev: vec![0; w + 2], cur: vec![0; w + 2], kb: vec![0; w], t: vec![0; w + 2], qk: 0 }
    }

    fn run(&mut self, r: usize, len: usize) {
        if r == 0 {
            self.bw.put(0, 1);
            return;
        }
        self.bw.put(1, 1);
        let mut n = 1;
        loop {
            let js = 1usize << J[self.s];
            if r == len || n + js <= r {
                self.bw.put(1, 1);
                n += js;
                if n > len {
                    return;
                }
                if self.s < 31 {
                    self.s += 1;
                }
                if n == len {
                    return;
                }
            } else {
                self.bw.put(0, 1);
                break;
            }
        }
        self.bw.put((r - n) as u32, J[self.s]);
        self.s = self.s.saturating_sub(1);
    }

    // The length of the run of `v` starting at position `x`.
    fn run_len(&self, x: usize, v: i32) -> usize {
        (x..self.w).take_while(|i| self.t[i + 1] == v).count()
    }

    fn qupdate(&mut self, delta: i32) {
        let code = unsigned(delta);
        let z = code >> self.qk;
        assert!(z < 23);
        (0..z).for_each(|_| self.bw.put(0, 1));
        self.bw.put(1, 1);
        self.bw.put(code & ((1u32 << self.qk) - 1), self.qk);
        self.qk = predict_k(self.qk, code, KMAX);
    }

    fn line(&mut self, vals: &[i32]) {
        self.t[1..=self.w].copy_from_slice(vals);
        if self.partial {
            self.line_partial();
        } else if self.line == 0 {
            self.top_noref();
        } else {
            self.line_noref();
        }
        self.line += 1;
        std::mem::swap(&mut self.prev, &mut self.cur);
    }

    fn symbol(&mut self, x: usize, median: bool, ahead: bool) {
        let (a, b, c) = (self.cur[x], self.prev[x + 1], self.prev[x]);
        let pred = if median {
            let d = b - c;
            let neg = d < 0;
            [a + d, a + d, a, b][(usize::from((c < a) ^ neg) << 1) | usize::from((a < b) ^ neg)]
        } else {
            b
        };
        let mut code = unsigned(self.t[x + 1] - pred);
        self.bw.golomb(code, self.k);
        self.cur[x + 1] = self.t[x + 1];
        if ahead {
            code = (code + ((self.prev[x + 2] - b) * 2).unsigned_abs()) >> 1;
        }
        self.k = predict_k(self.k, code, 15);
    }

    fn left(&mut self, x: usize) {
        let code = unsigned(self.t[x + 1] - self.cur[x]);
        self.bw.golomb(code, self.k);
        self.cur[x + 1] = self.t[x + 1];
        self.k = predict_k(self.k, code, 15);
    }

    fn line_partial(&mut self) {
        let w = self.w;
        let mut x = 0;
        if self.line == 0 {
            self.cur[0] = 0;
            while w - x > 1 {
                if self.cur[x] == 0 {
                    let r = self.run_len(x, 0);
                    self.run(r, w - x);
                    for _ in 0..r {
                        self.cur[x + 1] = 0;
                        x += 1;
                    }
                    if x == w {
                        break;
                    }
                }
                self.left(x);
                x += 1;
            }
            if x + 1 == w {
                self.left(x);
            }
        } else {
            self.cur[0] = self.prev[1];
            while w - x > 1 {
                if self.cur[x] != self.prev[x + 1] || self.cur[x] != self.prev[x + 2] {
                    self.symbol(x, true, true);
                } else {
                    let v = self.cur[x];
                    let r = self.run_len(x, v);
                    self.run(r, w - x);
                    for _ in 0..r {
                        self.cur[x + 1] = v;
                        x += 1;
                    }
                    if x == w {
                        break;
                    }
                    self.symbol(x, false, true);
                }
                x += 1;
            }
            if x + 1 == w {
                self.symbol(x, true, false);
            }
        }
        self.cur[w + 1] = self.cur[w] + 1;
    }

    fn code_noref(&mut self, x: usize, nonzero: bool, max: u32) {
        let v = self.t[x + 1];
        assert!(!nonzero || v != 0);
        let code = unsigned(v) - u32::from(nonzero);
        self.bw.golomb(code, self.k);
        self.cur[x + 1] = v;
        self.k = predict_k(self.k, code, max);
    }

    fn adjust_k(&mut self, x: usize) {
        self.k = if self.kb[x + 1] - self.k as i32 <= 1 { self.k.min(15) } else { (self.k + 1).min(KMAX) };
    }

    fn top_noref(&mut self) {
        let w = self.w;
        self.cur.fill(0);
        self.prev.fill(0);
        let mut x = 0;
        while w - x > 1 {
            if self.cur[x] != 0 {
                self.code_noref(x, false, KMAX);
            } else {
                let r = self.run_len(x, 0);
                self.run(r, w - x);
                for _ in 0..r {
                    self.kb[x] = 0;
                    x += 1;
                }
                if x == w {
                    break;
                }
                self.code_noref(x, true, KMAX);
            }
            self.kb[x] = self.k as i32;
            x += 1;
        }
        if x + 1 == w {
            self.code_noref(x, false, KMAX);
            self.kb[x] = self.k as i32;
        }
    }

    fn line_noref(&mut self) {
        let w = self.w;
        let mut x = 0;
        while x + 1 < w {
            if self.prev[x + 2] | self.prev[x + 1] | self.cur[x] != 0 {
                self.code_noref(x, false, KMAX);
                self.adjust_k(x);
            } else {
                let r = self.run_len(x, 0);
                self.run(r, w - x);
                for _ in 0..r {
                    self.cur[x + 1] = 0;
                    self.kb[x] = 0;
                    x += 1;
                }
                if x + 1 >= w {
                    if x + 1 == w {
                        self.code_noref(x, true, 15);
                        self.kb[x] = self.k as i32;
                    }
                    x += 1;
                    continue;
                }
                self.code_noref(x, true, KMAX);
                self.adjust_k(x);
            }
            self.kb[x] = self.k as i32;
            x += 1;
        }
        if x + 1 == w {
            self.code_noref(x, false, 15);
            self.kb[x] = self.k as i32;
        }
    }
}

fn encode_band(v: &[i32], w: usize, h: usize, partial: bool, qdeltas: Option<&[i32]>) -> Vec<u8> {
    let mut e = Enc::new(w, partial);
    for y in 0..h {
        if let Some(d) = qdeltas {
            e.qupdate(d[y]);
        }
        e.line(&v[y * w..][..w]);
    }
    e.bw.finish()
}

fn lcg(seed: &mut u64) -> i32 {
    *seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
    (*seed >> 33) as i32
}

// Flat zero areas, a constant row, ramps, noise and large spikes.
fn synth(w: usize, h: usize, seed: u64) -> Vec<i32> {
    let mut s = seed;
    let mut v = vec![0i32; w * h];
    for y in 0..h {
        for x in 0..w {
            let r = lcg(&mut s);
            v[y * w + x] = match (y % 5, x % 7) {
                _ if y == 0 && x < w / 2 => 0,
                (1, _) => 300,
                (2, _) if x > w / 3 => 0,
                (3, _) => (x as i32 * 37 - 400) + r % 9,
                (_, 3) => if r & 1 == 0 { 7000 } else { -7000 },
                _ => r % 200 - 100,
            };
        }
    }
    v
}

#[test]
fn bitreader_reads_golomb_codes_and_escapes() {
    let mut bw = BitWriter::default();
    let codes = [(0u32, 0u32), (5, 0), (40, 0), (41, 0), (100_000, 0), (13, 3), (2000, 4), (1 << 20, 2)];
    codes.iter().for_each(|(c, k)| bw.golomb(*c, *k));
    let b = bw.finish();
    let mut br = BitReader::new(&b);
    for (c, k) in codes {
        assert_eq!(br.golomb(k).unwrap(), c);
    }
    assert!(BitReader::new(&[0, 0]).zeros().is_err());
}

#[test]
fn lines_round_trip_both_codings() {
    for partial in [true, false] {
        for (w, h) in [(1, 3), (2, 2), (5, 4), (13, 9), (64, 20)] {
            let v = synth(w, h, (w * 31 + h) as u64);
            let b = encode_band(&v, w, h, partial, None);
            let mut lines = Lines::new(&b, w, h, partial);
            for y in 0..h {
                assert_eq!(lines.next().unwrap(), &v[y * w..][..w], "partial {partial} {w}x{h} line {y}");
            }
            assert!(lines.next().is_err());
        }
    }
}

#[test]
fn lines_adapt_k_and_code_runs() {
    // Runs shorter and longer than the run tables step, then large values that raise K.
    let w = 300;
    let mut v = vec![0i32; w * 3];
    v[w + 150] = 9;
    for x in 0..w {
        v[2 * w + x] = if x < 100 { 50_000 * if x % 2 == 0 { 1 } else { -1 } } else { 1 };
    }
    for partial in [true, false] {
        let b = encode_band(&v, w, 3, partial, None);
        let mut lines = Lines::new(&b, w, 3, partial);
        for y in 0..3 {
            assert_eq!(lines.next().unwrap(), &v[y * w..][..w]);
        }
        assert!(b.len() < 400, "runs keep the zero lines short ({} bytes)", b.len());
    }
}

// ---- CRX samples and CR3 files ----

fn be16(v: usize) -> [u8; 2] {
    (v as u16).to_be_bytes()
}
fn be32(v: usize) -> [u8; 4] {
    (v as u32).to_be_bytes()
}

fn cmp1_bytes(w: usize, h: usize, tw: usize, th: usize, bits: u8, cfa: u8, levels: u8, mdat_hdr: usize) -> Vec<u8> {
    let mut c = vec![0u8; 64];
    c[4..6].copy_from_slice(&be16(0x100));
    c[8..12].copy_from_slice(&be32(w));
    c[12..16].copy_from_slice(&be32(h));
    c[16..20].copy_from_slice(&be32(tw));
    c[20..24].copy_from_slice(&be32(th));
    (c[24], c[25], c[26]) = (bits, 0x40 | cfa, levels);
    c[28..32].copy_from_slice(&be32(mdat_hdr));
    c
}

struct BandSpec {
    data: Vec<u8>,
    q: usize,
    qupd: bool,
}

// Headers and data for tiles of planes of bands, in file order.
fn crx_sample(tiles: &[Vec<(bool, Vec<BandSpec>)>]) -> (Vec<u8>, usize) {
    let (mut hdr, mut data) = (Vec::new(), Vec::<u8>::new());
    for (t, comps) in tiles.iter().enumerate() {
        let tsize: usize = comps.iter().flat_map(|c| c.1.iter().map(|b| b.data.len())).sum();
        hdr.extend([0xFF, 0x01, 0, 8]);
        hdr.extend(be32(tsize));
        hdr.extend(be16(t));
        hdr.extend([0, 0]);
        for (c, (partial, bands)) in comps.iter().enumerate() {
            hdr.extend([0xFF, 0x02, 0, 8]);
            hdr.extend(be32(bands.iter().map(|b| b.data.len()).sum()));
            hdr.extend([((c as u8) << 4) | (u8::from(*partial) << 3), 0, 0, 0]);
            for (s, b) in bands.iter().enumerate() {
                hdr.extend([0xFF, 0x03, 0, 8]);
                hdr.extend(be32(b.data.len()));
                hdr.extend(be32((s << 28) | (usize::from(b.qupd) << 27) | (b.q << 19)));
                data.extend(&b.data);
            }
        }
    }
    let n = hdr.len();
    hdr.extend(data);
    (hdr, n)
}

/// Planes (`w/2` x `h/2` values around the median) of a lossless CRX image, coded in tiles.
fn lossless(planes: &[Vec<i32>], w: usize, h: usize, tw: usize, th: usize, partial: bool) -> Vec<Vec<(bool, Vec<BandSpec>)>> {
    let (pw, ph, ptw, pth) = (w / 2, h / 2, tw / 2, th / 2);
    let mut tiles = Vec::new();
    for ty in 0..ph.div_ceil(pth) {
        for tx in 0..pw.div_ceil(ptw) {
            let (x0, y0) = (tx * ptw, ty * pth);
            let (bw, bh) = (ptw.min(pw - x0), pth.min(ph - y0));
            let comps = planes
                .iter()
                .map(|p| {
                    let block: Vec<i32> = (0..bh).flat_map(|y| p[(y0 + y) * pw + x0..][..bw].to_vec()).collect();
                    (partial, vec![BandSpec { data: encode_band(&block, bw, bh, partial, None), q: 0, qupd: false }])
                })
                .collect();
            tiles.push(comps);
        }
    }
    tiles
}

fn hdr(w: usize, h: usize, tw: usize, th: usize, cfa: usize, levels: usize, mdat_hdr: usize) -> Cmp1 {
    Cmp1 { version: 0x100, w, h, tw, th, bits: 14, planes: 4, cfa, levels, mdat_hdr, median_bits: 14 }
}

fn planes(pw: usize, ph: usize) -> Vec<Vec<i32>> {
    (0..4).map(|p| synth(pw, ph, 7 + p as u64)).collect()
}

fn mosaic_of(planes: &[Vec<i32>], w: usize, h: usize, cfa: usize) -> Vec<u16> {
    let mut m = vec![0u16; w * h];
    for (p, v) in planes.iter().enumerate() {
        let pos = p ^ cfa;
        for y in 0..h / 2 {
            for x in 0..w / 2 {
                m[(2 * y + (pos >> 1)) * w + 2 * x + (pos & 1)] = (8192 + v[y * (w / 2) + x]) as u16;
            }
        }
    }
    m
}

#[test]
fn lossless_crx_round_trips_tiles_with_ragged_edges() {
    // Plane 13 x 9 in tiles of 5 x 4: ragged right and bottom tiles.
    let (w, h, tw, th) = (26, 18, 10, 8);
    let p = planes(w / 2, h / 2);
    for (partial, cfa) in [(true, 0), (false, 1), (true, 3)] {
        let (s, n) = crx_sample(&lossless(&p, w, h, tw, th, partial));
        let out = crx(&hdr(w, h, tw, th, cfa, 0, n), &s).unwrap();
        assert_eq!(out, mosaic_of(&p, w, h, cfa), "partial {partial} cfa {cfa}");
    }
}

#[test]
fn lossless_crx_clamps_to_the_bit_depth() {
    let p: Vec<Vec<i32>> = (0..4).map(|_| vec![-9000, 9000, 0, 5]).collect();
    let (s, n) = crx_sample(&lossless(&p, 4, 4, 4, 4, true));
    let out = crx(&hdr(4, 4, 4, 4, 0, 0, n), &s).unwrap();
    // Row 0 holds R and G1 of plane columns 0 and 1.
    assert_eq!(&out[..4], &[0, 0, 16383, 16383]);
}

// ---- Wavelet ----

fn fwd53(x: &[i32]) -> (Vec<i32>, Vec<i32>) {
    let n = x.len();
    if n == 1 {
        return (vec![x[0]], vec![]);
    }
    let (nl, nh) = (n.div_ceil(2), n / 2);
    let hi: Vec<i32> = (0..nh).map(|i| x[2 * i + 1] - ((x[2 * i] + x[if 2 * i + 2 < n { 2 * i + 2 } else { 2 * i }]) >> 1)).collect();
    let lo = (0..nl).map(|i| x[2 * i] + ((hi[i.saturating_sub(1)] + hi[i.min(nh - 1)] + 2) >> 2)).collect();
    (lo, hi)
}

// Columns then rows; returns LL, HL, LH, HH.
fn fwd2d(v: &[i32], w: usize, h: usize) -> [Vec<i32>; 4] {
    let (hl_, hh_) = (h.div_ceil(2), h / 2);
    let mut cols = vec![0i32; w * h];
    for c in 0..w {
        let (lo, hi) = fwd53(&(0..h).map(|r| v[r * w + c]).collect::<Vec<_>>());
        lo.iter().chain(&hi).enumerate().for_each(|(r, x)| cols[r * w + c] = *x);
    }
    let mut out: [Vec<i32>; 4] = Default::default();
    for r in 0..h {
        let (lo, hi) = fwd53(&cols[r * w..][..w]);
        let k = if r < hl_ { 0 } else { 2 };
        out[k].extend(lo);
        out[k + 1].extend(hi);
    }
    assert_eq!(out[2].len(), w.div_ceil(2) * hh_);
    out
}

#[test]
fn inverse_wavelet_is_exact() {
    for (w, h) in [(1, 1), (2, 3), (13, 9), (16, 16), (7, 1)] {
        let v = synth(w, h, 99);
        let [ll, hl, lh, hh] = fwd2d(&v, w, h);
        assert_eq!(idwt(&ll, &hl, &lh, &hh, w, h), v, "{w}x{h}");
    }
}

/// A single-tile C-RAW image: each plane transformed `levels` times, bands coded at scale 1.
fn craw(planes: &[Vec<i32>], pw: usize, ph: usize, levels: usize) -> Vec<Vec<(bool, Vec<BandSpec>)>> {
    let comps = planes
        .iter()
        .map(|p| {
            let (mut ll, mut w, mut h, mut levels_out) = (p.clone(), pw, ph, Vec::new());
            for _ in 0..levels {
                let [a, b, c, d] = fwd2d(&ll, w, h);
                levels_out.push([b, c, d]);
                (ll, w, h) = (a, w.div_ceil(2), h.div_ceil(2));
            }
            let mut bands = vec![BandSpec { data: encode_band(&ll, w, h, true, None), q: 4, qupd: false }];
            let mut dims = vec![(pw, ph)];
            (0..levels).for_each(|_| dims.push((dims[dims.len() - 1].0.div_ceil(2), dims[dims.len() - 1].1.div_ceil(2))));
            for l in (0..levels).rev() {
                let (w, h) = dims[l];
                let [b, c, d] = &levels_out[l];
                bands.push(BandSpec { data: encode_band(b, w / 2, h.div_ceil(2), false, None), q: 4, qupd: false });
                bands.push(BandSpec { data: encode_band(c, w.div_ceil(2), h / 2, false, None), q: 4, qupd: false });
                bands.push(BandSpec { data: encode_band(d, w / 2, h / 2, false, None), q: 4, qupd: false });
            }
            (true, bands)
        })
        .collect();
    vec![comps]
}

#[test]
fn craw_single_tile_round_trips() {
    let (w, h) = (26, 18);
    let p: Vec<Vec<i32>> = (0..4).map(|k| synth(w / 2, h / 2, 40 + k).iter().map(|v| v / 4).collect()).collect();
    for levels in 1..=3 {
        let (s, n) = crx_sample(&craw(&p, w / 2, h / 2, levels));
        let out = crx(&hdr(w, h, w, h, 2, levels, n), &s).unwrap();
        assert_eq!(out, mosaic_of(&p, w, h, 2), "levels {levels}");
    }
}

#[test]
fn craw_dequantizes_with_line_updates() {
    // One level on a 4 x 2 plane; the LL band switches to scale 2 (q 10) on its first line.
    assert_eq!((q_scale(4), q_scale(10), q_scale(36)), (1, 2, 40));
    let (ll, hl, lh, hh) = (vec![10, -3], vec![1, 2], vec![0, -1], vec![3, 0]);
    let comp = || {
        let mut bands = vec![BandSpec { data: encode_band(&ll, 2, 1, true, Some(&[6])), q: 4, qupd: true }];
        for b in [&hl, &lh, &hh] {
            bands.push(BandSpec { data: encode_band(b, 2, 1, false, None), q: 4, qupd: false });
        }
        (true, bands)
    };
    let (s, n) = crx_sample(&[(0..4).map(|_| comp()).collect()]);
    let out = crx(&hdr(8, 4, 8, 4, 0, 1, n), &s).unwrap();
    let want = idwt(&[20, -6], &hl, &lh, &hh, 4, 2);
    let r: Vec<i32> = (0..8).map(|i| i32::from(out[(i / 4) * 16 + (i % 4) * 2]) - 8192).collect();
    assert_eq!(r, want);
}

// ---- Container ----

fn bx(tag: &[u8; 4], content: &[u8]) -> Vec<u8> {
    [&be32(content.len() + 8)[..], tag, content].concat()
}

fn tiff_short(tag: u16, vals: &[u16]) -> Vec<u8> {
    let mut t = b"II*\0\x08\0\0\0\x01\0".to_vec();
    t.extend(tag.to_le_bytes());
    t.extend(3u16.to_le_bytes());
    t.extend((vals.len() as u32).to_le_bytes());
    if vals.len() <= 2 {
        let mut v: Vec<u8> = vals.iter().flat_map(|v| v.to_le_bytes()).collect();
        v.resize(4, 0);
        t.extend(v);
        t.extend([0; 4]);
    } else {
        t.extend(26u32.to_le_bytes());
        t.extend([0; 4]);
        t.extend(vals.iter().flat_map(|v| v.to_le_bytes()));
    }
    t
}

fn trak(cmp1: Option<&[u8]>, size: usize, off: u64) -> Vec<u8> {
    let mut craw = vec![0u8; 82];
    if let Some(c) = cmp1 {
        craw.extend(bx(b"CMP1", c));
    } else {
        craw.extend(bx(b"JPEG", &[0; 4]));
    }
    let stsd = [&[0u8; 4][..], &be32(1), &bx(b"CRAW", &craw)].concat();
    let stsz = [&[0u8; 4][..], &be32(size), &be32(1)].concat();
    let co64 = [&[0u8; 4][..], &be32(1), &off.to_be_bytes()].concat();
    let stbl = [bx(b"stsd", &stsd), bx(b"stsz", &stsz), bx(b"co64", &co64)].concat();
    bx(b"trak", &bx(b"mdia", &[bx(b"mdhd", &[0; 8]), bx(b"minf", &bx(b"stbl", &stbl))].concat()))
}

/// A minimal CR3: a JPEG track, a small and a full raw track, Canon metadata, then the samples.
fn cr3(sample: &[u8], cmp1: &[u8], meta: &[Vec<u8>]) -> Vec<u8> {
    let small = {
        let p: Vec<Vec<i32>> = (0..4).map(|_| vec![1, 2, 3, 4]).collect();
        let (s, n) = crx_sample(&lossless(&p, 4, 4, 4, 4, true));
        (s.clone(), cmp1_bytes(4, 4, 4, 4, 14, 0, 0, n))
    };
    let ftyp = bx(b"ftyp", b"crx \0\0\0\x01crx isom");
    let build = |off: u64| {
        let uuid = [&CANON_UUID[..], &[bx(b"CNCV", b"CanonCR3_001/00.09.00/00.00.00"), meta.concat()].concat()].concat();
        let moov = [bx(b"uuid", &uuid), trak(None, 10, off), trak(Some(&small.1), small.0.len(), off + sample.len() as u64), trak(Some(cmp1), sample.len(), off)].concat();
        bx(b"moov", &moov)
    };
    let off = (ftyp.len() + build(0).len() + 8) as u64;
    [ftyp, build(off), bx(b"mdat", &[sample, &small.0[..]].concat())].concat()
}

fn sample_file(meta: &[Vec<u8>]) -> (Vec<u8>, Vec<Vec<i32>>) {
    let (w, h, tw, th) = (26, 18, 10, 8);
    let p = planes(w / 2, h / 2);
    let (s, n) = crx_sample(&lossless(&p, w, h, tw, th, true));
    (cr3(&s, &cmp1_bytes(w, h, tw, th, 14, 0, 0, n), meta), p)
}

#[test]
fn cmp1_header_fields() {
    let c = cmp1_bytes(6000, 4000, 3000, 4000, 14, 1, 3, 512);
    assert_eq!(cmp1(&c).unwrap(), Cmp1 { version: 0x100, w: 6000, h: 4000, tw: 3000, th: 4000, bits: 14, planes: 4, cfa: 1, levels: 3, mdat_hdr: 512, median_bits: 14 });
    let mut m = c.clone();
    m.resize(85, 0);
    (m[32], m[56], m[84]) = (0x80, 0x40, 12);
    assert_eq!(cmp1(&m).unwrap().median_bits, 12);
    assert!(cmp1(&c[..39]).is_err());
    assert!(cmp1(&cmp1_bytes(6001, 4000, 3000, 4000, 14, 0, 0, 512)).is_err());
    assert!(cmp1(&cmp1_bytes(6000, 4000, 8000, 4000, 14, 0, 0, 512)).is_err());
    let mut e = c.clone();
    e[26] = 0x10;
    assert!(cmp1(&e).unwrap_err().contains("encoding"));
}

#[test]
fn reads_the_full_raw_track_of_a_cr3() {
    let (b, p) = sample_file(&[]);
    assert!(is_cr3(&b));
    let m = decode(&b).unwrap();
    assert_eq!((m.w, m.h, m.cfa, m.orientation), (26, 18, [0, 1, 1, 2], 1));
    assert_eq!(m.raw, mosaic_of(&p, 26, 18, 0));
}

#[test]
fn crops_sensor_borders_and_reads_orientation() {
    // Borders: left 3, top 1, right 24, bottom 16 (inclusive) of 26 x 18.
    let si = [34, 26, 18, 0, 0, 3, 1, 24, 16, 0, 0, 0, 0, 0, 0, 0, 0];
    let meta = [bx(b"CMT1", &tiff_short(274, &[6])), bx(b"CMT3", &tiff_short(0xE0, &si))];
    let (b, p) = sample_file(&meta);
    let m = decode(&b).unwrap();
    assert_eq!((m.w, m.h, m.orientation), (22, 16, 6));
    // The crop starts at an odd column and row: the pattern shifts to B G / G R.
    assert_eq!(m.cfa, [2, 1, 1, 0]);
    let full = mosaic_of(&p, 26, 18, 0);
    assert_eq!(m.raw[0], full[26 + 3]);
    assert_eq!(m.raw[22 * 15 + 21], full[26 * 16 + 24]);
}

#[test]
fn raw_decode_opens_cr3() {
    let si = [34, 26, 18, 0, 0, 2, 2, 23, 15, 0, 0, 0, 0, 0, 0, 0, 0];
    let meta = [bx(b"CMT1", &tiff_short(274, &[6])), bx(b"CMT3", &tiff_short(0xE0, &si))];
    let (b, _) = sample_file(&meta);
    let r = crate::raw::decode(&b).unwrap();
    // 22 x 14 after the crop, turned by orientation 6.
    assert_eq!((r.w, r.h, r.rgb.len()), (14, 22, 14 * 22 * 3));
}

#[test]
fn hostile_cr3_returns_errors() {
    let (b, _) = sample_file(&[bx(b"CMT3", &tiff_short(0xE0, &[1; 17]))]);
    for n in 0..b.len() {
        assert!(decode(&b[..n]).is_err(), "truncated at {n}");
    }
    for i in 0..b.len() {
        for v in [0x00, 0xFF, 0x7F] {
            let mut m = b.clone();
            m[i] = v;
            let _ = decode(&m);
        }
    }
    // Huge image sizes, a tiny tile with a huge image and an oversized 64-bit box.
    let s = vec![0u8; 64];
    assert!(crx(&hdr(0x7FFF_FFFE, 0x7FFF_FFFE, 2, 2, 0, 0, 40), &s).is_err());
    assert!(crx(&hdr(30000, 30000, 2, 2, 0, 0, 40), &s).is_err());
    let mut big = b"\0\0\0\x14ftypcrx \0\0\0\x01crx ".to_vec();
    big.extend([0, 0, 0, 1]);
    big.extend(b"moov");
    big.extend(u64::MAX.to_be_bytes());
    assert!(decode(&big).is_err());
}

#[test]
fn a_tiny_sample_claiming_a_huge_sensor_is_refused_before_allocating() {
    let h = Cmp1 { version: 0x100, w: 32766, h: 32766, tw: 32766, th: 32766, bits: 14, planes: 4, cfa: 0, levels: 0, mdat_hdr: 64, median_bits: 14 };
    assert!(crx(&h, &[0u8; 1024]).is_err());
}
