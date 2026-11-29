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
    Cmp1 { version: 0x100, w, h, tw, th, bits: 14, planes: 4, cfa, enc: 0, levels, mdat_hdr, median_bits: 14 }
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
        assert_eq!(idwt([&ll, &hl, &lh, &hh], w.div_ceil(2), w / 2, (w, h), Edges::default()), v, "{w}x{h}");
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
    let want = idwt([&[20, -6], &hl, &lh, &hh], 2, 2, (4, 2), Edges::default());
    let r: Vec<i32> = (0..8).map(|i| i32::from(out[(i / 4) * 16 + (i % 4) * 2]) - 8192).collect();
    assert_eq!(r, want);
}

// ---- Multi-tile C-RAW ----

/// The bands of one tile of plane `p` (`pw` x `ph`) in file order: the tile region extended into its
/// neighbours, transformed in the tile's own phase, then cut to `geometry`.
fn tile_bands(p: &[i32], pw: usize, ph: usize, (x0, y0, w, h): (usize, usize, usize, usize), levels: usize, e: Edges) -> Vec<Vec<i32>> {
    // A left and top margin of 8 keeps the tile origin on an even position at every level.
    let (px, py) = (if e.left { 8 } else { 0 }, if e.top { 8 } else { 0 });
    let (ex1, ey1) = (if e.right { pw } else { x0 + w }, if e.bottom { ph } else { y0 + h });
    let (mut ew, mut eh) = (ex1 - (x0 - px), ey1 - (y0 - py));
    let mut ll: Vec<i32> = (0..eh).flat_map(|y| p[(y0 - py + y) * pw + x0 - px..][..ew].to_vec()).collect();
    let mut levels_out = Vec::new();
    for _ in 0..levels {
        let [a, b, c, d] = fwd2d(&ll, ew, eh);
        levels_out.push([(b, ew / 2), (c, ew.div_ceil(2)), (d, ew / 2)]);
        (ll, ew, eh) = (a, ew.div_ceil(2), eh.div_ceil(2));
    }
    let (geo, _) = geometry(levels, w, h, e);
    // Coefficient (x, y) of the tile band sits at `origin + (x, y) - borrowed`; the origin halves per level.
    let cut = |v: &[i32], vw: usize, g: Geom, l: usize| -> Vec<i32> {
        let (ox, oy) = (px >> (l + 1), py >> (l + 1));
        assert!(oy + g.h - g.y0 <= v.len() / vw && ox + g.w - g.x0 <= vw, "tile {x0},{y0} {w}x{h} {e:?} level {l} {g:?} band {vw}x{}", v.len() / vw);
        (0..g.h).flat_map(|y| (0..g.w).map(move |x| v[(oy + y - g.y0) * vw + ox + x - g.x0])).collect()
    };
    let mut out = vec![cut(&ll, ew, geo[0], levels - 1)];
    for (c, l) in (0..levels).rev().enumerate() {
        for (j, (v, vw)) in levels_out[l].iter().enumerate() {
            out.push(cut(v, *vw, geo[1 + 3 * c + j], l));
        }
    }
    out
}

/// A tiled C-RAW image: every tile and plane coded at scale 1 (q 4).
fn craw_tiled(planes: &[Vec<i32>], (pw, ph): (usize, usize), (tw, th): (usize, usize), levels: usize) -> Vec<Vec<(bool, Vec<BandSpec>)>> {
    let (cols, rows) = (pw.div_ceil(tw), ph.div_ceil(th));
    let mut tiles = Vec::new();
    for t in 0..cols * rows {
        let (c, r) = (t % cols, t / cols);
        let e = Edges { left: c > 0, right: c + 1 < cols, top: r > 0, bottom: r + 1 < rows };
        let (x0, y0) = (c * tw, r * th);
        let rect = (x0, y0, tw.min(pw - x0), th.min(ph - y0));
        let (geo, _) = geometry(levels, rect.2, rect.3, e);
        let comps = planes
            .iter()
            .map(|p| {
                let bands = tile_bands(p, pw, ph, rect, levels, e).iter().enumerate().map(|(i, b)| BandSpec { data: encode_band(b, geo[i].w, geo[i].h, i == 0, None), q: 4, qupd: false }).collect();
                (true, bands)
            })
            .collect();
        tiles.push(comps);
    }
    tiles
}

#[test]
fn overlap_grows_where_a_level_ends_on_an_odd_sample() {
    // A plane tile of 1572 (the M50) ends odd at level 2 and borrows a second high coefficient there.
    assert_eq!(overlap(3, 1572), vec![[1, 1], [1, 1], [2, 1]]);
    assert_eq!(overlap(3, 1088), vec![[1, 1]; 3]);
    assert_eq!(overlap(1, 13), vec![[1, 0]]);
    let (geo, outs) = geometry(1, 13, 10, Edges { left: true, right: true, top: false, bottom: true });
    // HL: 6 high columns plus one from each side, 5 low rows plus one below.
    assert_eq!((geo[1].w, geo[1].h, geo[1].x0, geo[1].x1, geo[1].y1), (8, 6, 1, 1, 1));
    assert_eq!((geo[0].w, geo[0].h), (7, 6));
    assert_eq!(outs, vec![(13, 10)]);
    // Band widths measured on the EOS M50 (plane tiles of 1572, a tile on the right) and EOS R (1088):
    // level 1 keeps the 395 samples level 2 rebuilds from 198 low and 198 high coefficients.
    let counts = |n, before, after| axis(3, n, before, after).iter().map(|a| (a[0], a[3])).collect::<Vec<_>>();
    assert_eq!(counts(1572, false, true), vec![(787, 787), (394, 395), (198, 198)]);
    assert_eq!(counts(1572, true, false), vec![(787, 786), (394, 393), (197, 197)]);
    assert_eq!(counts(1088, false, true), vec![(545, 545), (273, 273), (137, 137)]);
    assert_eq!(counts(1088, true, false), vec![(545, 544), (273, 272), (137, 136)]);
}

#[test]
fn craw_tiles_join_without_seams() {
    // A 73 x 68 plane in 3 x 3 tiles of 25 x 23 (odd sizes, ragged last tiles of 23 x 22; CRX tiles keep
    // at least 22 samples), every tile flag set somewhere.
    let (pw, ph) = (73, 68);
    let p: Vec<Vec<i32>> = (0..4).map(|k| synth(pw, ph, 70 + k).iter().map(|v| v / 4).collect()).collect();
    for levels in 1..=3 {
        let (s, n) = crx_sample(&craw_tiled(&p, (pw, ph), (25, 23), levels));
        let out = crx(&hdr(2 * pw, 2 * ph, 50, 46, 1, levels, n), &s).unwrap();
        let want = mosaic_of(&p, 2 * pw, 2 * ph, 1);
        let bad: Vec<(usize, usize)> = (0..out.len()).filter(|i| out[*i] != want[*i]).map(|i| (i % (2 * pw), i / (2 * pw))).take(12).collect();
        assert!(bad.is_empty(), "levels {levels}: first differing (x, y) {bad:?}");
    }
}

// ---- Version 0x200: per-tile QP ----

/// Mirrors `qp_table`: codes QP rows (values offset by 4) of `w` entries.
fn encode_qp(qp: &[i32], w: usize) -> Vec<u8> {
    let mut bw = BitWriter::default();
    let put = |bw: &mut BitWriter, code: u32, k: u32| {
        let z = code >> k;
        if z >= 23 {
            // Escape: 23 or more zeros, then the code in 8 bits.
            (0..23).for_each(|_| bw.put(0, 1));
            bw.put(1, 1);
            bw.put(code, 8);
            return;
        }
        (0..z).for_each(|_| bw.put(0, 1));
        bw.put(1, 1);
        bw.put(code & ((1u32 << k) - 1), k);
    };
    let (mut prev, mut cur, mut k) = (vec![0i32; w + 2], vec![0i32; w + 2], 0u32);
    for (r, row) in qp.chunks(w).enumerate() {
        if r == 0 {
            cur[0] = 0;
            for x in 0..w {
                let code = unsigned(row[x] - 4 - cur[x]);
                put(&mut bw, code, k);
                cur[x + 1] = row[x] - 4;
                k = predict_k(k, code, 7);
            }
        } else {
            cur[0] = prev[1];
            let mut dh = prev[1] - prev[0];
            for x in 0..w {
                let (a, b) = (cur[x], prev[x + 1]);
                let neg = dh < 0;
                let pred = [a + dh, a + dh, a, b][(usize::from((prev[x] < a) ^ neg) << 1) | usize::from((a < b) ^ neg)];
                let code = unsigned(row[x] - 4 - pred);
                put(&mut bw, code, k);
                cur[x + 1] = row[x] - 4;
                if x + 1 < w {
                    dh = prev[x + 2] - prev[x + 1];
                    k = predict_k(k, (code + (dh * 2).unsigned_abs()) >> 1, 7);
                } else {
                    k = predict_k(k, code, 7);
                }
            }
        }
        cur[w + 1] = cur[w] + 1;
        std::mem::swap(&mut prev, &mut cur);
    }
    bw.finish()
}

#[test]
fn qp_table_round_trips() {
    let (w, h) = (5, 4);
    let qp: Vec<i32> = (0..w * h).map(|i| [20, 26, 31, 4, 0, 44, 25][i % 7] + (i / 3) as i32).collect();
    assert_eq!(qp_table(&encode_qp(&qp, w), w, h).unwrap(), qp);
}

#[test]
fn q_steps_average_rows_per_level() {
    // One QP column, 5 rows: level 3 averages fours (toward zero), level 2 pairs, level 1 is the table.
    let qp = [36, 37, 42, 43, 6];
    let q = q_steps(3, &qp, 1, 5);
    let tables: Vec<Vec<i32>> = q.iter().map(|s| s.t.clone()).collect();
    assert_eq!(tables, vec![vec![q_scale(39), q_scale(6)], vec![q_scale(36), q_scale(42), q_scale(6)], qp.iter().map(|v| q_scale(*v)).collect()]);
    assert_eq!(q_steps(1, &qp, 1, 5).len(), 1);
    assert_eq!((q_scale(39), q_scale(42)), (57, 80));
}

// Headers of a version 0x200 sample: one tile with QP data, bands with a QP base and multiplier.
fn crx_sample_v2(qp: &[u8], comps: &[(bool, Vec<(Vec<u8>, i32, i32)>)]) -> (Vec<u8>, usize) {
    let (mut hdr, mut data) = (Vec::new(), qp.to_vec());
    let tsize = qp.len() + comps.iter().flat_map(|c| c.1.iter().map(|b| b.0.len())).sum::<usize>();
    hdr.extend([0xFF, 0x11, 0, 16]);
    hdr.extend(be32(tsize));
    hdr.extend([0, 0, 0x40, 0]);
    hdr.extend(be32(qp.len()));
    hdr.extend([0, 0, 0, 0]);
    for (c, (partial, bands)) in comps.iter().enumerate() {
        hdr.extend([0xFF, 0x12, 0, 8]);
        hdr.extend(be32(bands.iter().map(|b| b.0.len()).sum()));
        hdr.extend([((c as u8) << 4) | (u8::from(*partial) << 3), 0, 0, 0]);
        for (s, (b, base, mult)) in bands.iter().enumerate() {
            hdr.extend([0xFF, 0x13, 0, 16]);
            hdr.extend(be32(b.len()));
            hdr.extend([(s as u8) << 4, 0]);
            hdr.extend(be16(*mult as usize));
            hdr.extend(be32(*base as usize));
            hdr.extend([0, 0, 0, 0]);
            data.extend(b);
        }
    }
    let n = hdr.len();
    hdr.extend(data);
    (hdr, n)
}

#[test]
fn craw_v2_dequantizes_with_the_tile_qp_table() {
    // One level on a 16 x 4 plane: QP 2 x 2 (8 columns, 2 rows each); bands of 8 x 2 coefficients.
    let qp = [30, 36, 41, 24];
    let (ll, hl, lh, hh): (Vec<i32>, Vec<i32>, Vec<i32>, Vec<i32>) = ((0..16).map(|i| i - 5).collect(), (0..16).map(|i| i % 3 - 1).collect(), (0..16).map(|i| (i * 7) % 5 - 2).collect(), (0..16).map(|i| i % 2).collect());
    let bands = [(&ll, 1, 0), (&hl, 0, 8), (&lh, 0, 8), (&hh, 2, 16)];
    let comp = || (true, bands.iter().enumerate().map(|(i, (v, base, mult))| (encode_band(v, 8, 2, i == 0, None), *base, *mult)).collect());
    let (s, n) = crx_sample_v2(&encode_qp(&qp, 2), &(0..4).map(|_| comp()).collect::<Vec<_>>());
    let mut h = hdr(32, 8, 32, 8, 0, 1, n);
    h.version = 0x200;
    let out = crx(&h, &s).unwrap();
    // Band coefficient (x, y) uses QP row y and column x / 4 (8 plane columns are 4 coefficients).
    let deq = |v: &[i32], base: i32, mult: i32| -> Vec<i32> { (0..16).map(|i| v[i] * (base + ((q_scale(qp[(i / 8) * 2 + (i % 8) / 4]) * mult) >> 3)).clamp(1, 0x16_8000)).collect() };
    let b: Vec<Vec<i32>> = bands.iter().map(|(v, base, mult)| deq(v, *base, *mult)).collect();
    let want = idwt([&b[0], &b[1], &b[2], &b[3]], 8, 8, (16, 4), Edges::default());
    let r: Vec<i32> = (0..64).map(|i| i32::from(out[(i / 16) * 64 + (i % 16) * 2]) - 8192).collect();
    assert_eq!(r, want);
    // Without its QP data the tile is refused.
    let (s, n) = crx_sample_v2(&[], &(0..4).map(|_| comp()).collect::<Vec<_>>());
    h.mdat_hdr = n;
    assert!(crx(&h, &s).is_err());
}

// ---- Rounded coding, encodings 1 and 3, single planes ----

/// Mirrors `Lines::line_rounded`: follows the decoder state and, at each choice, codes a run or a
/// residual step from `pick`, returning the stream and the decoded lines.
fn encode_rounded(w: usize, h: usize, mask: i32, seed: u64) -> (Vec<u8>, Vec<i32>) {
    let mut e = Enc::new(w, true);
    let rbits = 32 - (mask as u32).leading_zeros();
    let mut s = seed;
    let mut out = Vec::new();
    let residual = |e: &mut Enc, s: &mut u64| -> (u32, i32) {
        let v = lcg(s) % 9 - 4;
        let code = unsigned(v);
        e.bw.golomb(code, e.k);
        (code, mask * 2 * v + (v >> 31))
    };
    // Picks a run length (0..=len) like the decoder's `run` reads it.
    let run = |e: &mut Enc, s: &mut u64, len: usize| -> usize {
        let r = (lcg(s) as usize % 4).min(len) * usize::from(lcg(s) % 2 == 0);
        let r = if lcg(s) % 7 == 0 { len } else { r };
        e.run(r, len);
        r
    };
    for y in 0..h {
        let mut x = 0;
        if y == 0 {
            e.prev.fill(0);
            e.cur[0] = 0;
            while w - x > 1 {
                if e.cur[x].abs() <= mask {
                    for _ in 0..run(&mut e, &mut s, w - x) {
                        e.cur[x + 1] = e.cur[x];
                        x += 1;
                    }
                    if x == w {
                        break;
                    }
                }
                let (code, r) = residual(&mut e, &mut s);
                e.cur[x + 1] = e.cur[x] + r;
                e.k = predict_k(e.k, code, 15);
                x += 1;
            }
            if x + 1 == w {
                let (code, r) = residual(&mut e, &mut s);
                e.cur[x + 1] = e.cur[x] + r;
                e.k = predict_k(e.k, code, 15);
            }
        } else {
            e.prev[0] = e.prev[1];
            e.cur[0] = e.prev[1];
            let mut reached = false;
            let sym = |e: &mut Enc, s: &mut u64, x: usize, median: bool, ahead: bool| {
                let (a, b, c) = (e.cur[x], e.prev[x + 1], e.prev[x]);
                let pred = if median {
                    let d = b - c;
                    let neg = d < 0;
                    [a + d, a + d, a, b][(usize::from((c < a) ^ neg) << 1) | usize::from((a < b) ^ neg)]
                } else {
                    a
                };
                let (code, r) = residual(e, s);
                e.cur[x + 1] = pred + r;
                let code = if ahead {
                    let t = e.prev[x + 2] - b;
                    let step = if t > 0 { (t + mask - 1) >> rbits } else { -((-t + mask) >> rbits) };
                    (code + (step * 2).unsigned_abs()) >> 1
                } else {
                    code
                };
                e.k = predict_k(e.k, code, 15);
            };
            while w - x > 1 {
                if (e.prev[x + 2] - e.prev[x + 1]).abs() > mask {
                    sym(&mut e, &mut s, x, true, true);
                    reached = true;
                } else if reached || (e.prev[x] - e.cur[x]).abs() > mask {
                    sym(&mut e, &mut s, x, true, true);
                    reached = false;
                } else {
                    for _ in 0..run(&mut e, &mut s, w - x) {
                        e.cur[x + 1] = e.cur[x];
                        x += 1;
                    }
                    if x == w {
                        break;
                    }
                    sym(&mut e, &mut s, x, false, true);
                    reached = false;
                }
                x += 1;
            }
            if x + 1 == w {
                sym(&mut e, &mut s, x, true, false);
            }
        }
        e.cur[w + 1] = e.cur[w] + 1;
        out.extend_from_slice(&e.cur[1..=w]);
        std::mem::swap(&mut e.prev, &mut e.cur);
    }
    (e.bw.finish(), out)
}

#[test]
fn rounded_lines_decode_their_steps() {
    // Mask 1 steps by 2 (negative steps one more); masks 2 and 3 widen the run and K thresholds.
    for mask in 1..=3 {
        for (w, h, seed) in [(1, 3, 1), (2, 2, 2), (9, 6, 3), (40, 12, 4)] {
            let (b, want) = encode_rounded(w, h, mask, seed + mask as u64 * 10);
            let mut lines = Lines::new(&b, w, h, true).rounded(mask as u32);
            let got: Vec<i32> = (0..h).flat_map(|_| lines.next().unwrap().to_vec()).collect();
            assert_eq!(got, want, "mask {mask} {w}x{h}");
        }
    }
}

#[test]
fn crx_planes_with_rounded_bits_use_the_rounded_coding() {
    let (b, want) = encode_rounded(3, 2, 2, 5);
    let mut s = Vec::new();
    for c in 0..4u8 {
        s.extend([0xFF, 0x02, 0, 8]);
        s.extend(be32(b.len()));
        s.extend([(c << 4) | 8 | (2 << 1), 0, 0, 0]);
        s.extend([0xFF, 0x03, 0, 8]);
        s.extend(be32(b.len()));
        s.extend([0, 0, 0, 0]);
    }
    let mut tile = vec![0xFF, 0x01, 0, 8];
    tile.extend(be32(4 * b.len()));
    tile.extend([0, 0, 0, 0]);
    let mut sample = [tile, s].concat();
    let n = sample.len();
    (0..4).for_each(|_| sample.extend(&b));
    let out = crx(&hdr(6, 4, 6, 4, 0, 0, n), &sample).unwrap();
    // R of row 0 holds the first decoded line.
    assert_eq!((0..3).map(|x| i32::from(out[2 * x]) - 8192).collect::<Vec<_>>(), want[..3]);
}

fn with_enc(mut h: Cmp1, enc: u32, bits: u32, median_bits: u32) -> Cmp1 {
    (h.enc, h.bits, h.median_bits) = (enc, bits, median_bits);
    h
}

#[test]
fn encoding_1_holds_signed_samples() {
    let p: Vec<Vec<i32>> = (0..4).map(|k| vec![-5, 0, 700 + k, 40_000]).collect();
    let (s, n) = crx_sample(&lossless(&p, 4, 4, 4, 4, true));
    let out = crx(&with_enc(hdr(4, 4, 4, 4, 0, 0, n), 1, 15, 15), &s).unwrap();
    // Row 0: R and G1 of plane columns 0 and 1; negatives clip to 0, the top to 2^14 - 1.
    assert_eq!(&out[..4], &[0, 0, 0, 0]);
    assert_eq!(&out[8..12], &[700, 701, 16383, 16383]);
}

#[test]
fn encoding_3_combines_the_transformed_planes() {
    let p: Vec<Vec<i32>> = vec![vec![100, -50, 0, 7], vec![20, -300, 0, 9], vec![-40, 60, 0, -3], vec![10, 5, 0, 1]];
    let (s, n) = crx_sample(&lossless(&p, 4, 4, 4, 4, true));
    let out = crx(&with_enc(hdr(4, 4, 4, 4, 0, 0, n), 3, 14, 12), &s).unwrap();
    for i in 0..4 {
        let [p0, p1, p2, p3] = [0, 1, 2, 3].map(|k| p[k][i]);
        let median = 2048 << 10;
        let g = median + (p0 << 10) - 168 * p1 - 585 * p3;
        let g = g.signum() * (((g.abs() + 512) >> 9) & !1);
        let want = [(median + (p0 << 10) + 1510 * p3 + 512) >> 10, (p2 + g + 1) >> 1, (g - p2 + 1) >> 1, (median + (p0 << 10) + 1927 * p1 + 512) >> 10].map(|v| v.clamp(0, 4095) as u16);
        let (y, x) = (i / 2, i % 2);
        let got = [0, 1, 4, 5].map(|o| out[2 * y * 4 + 2 * x + o]);
        assert_eq!(got, want, "pixel {i}");
    }
    // Plane 0 at 0 gives the median level in every channel.
    assert_eq!(out[8], 2048);
}

#[test]
fn single_plane_images_decode_in_tiles() {
    let (w, h) = (13, 9);
    let v: Vec<i32> = synth(w, h, 3).into_iter().map(|v| v.clamp(-128, 127)).collect();
    let mut tiles = Vec::new();
    for ty in 0..2 {
        for tx in 0..2 {
            let (x0, y0) = (tx * 8, ty * 6);
            let (bw, bh) = (8.min(w - x0), 6.min(h - y0));
            let block: Vec<i32> = (0..bh).flat_map(|y| v[(y0 + y) * w + x0..][..bw].to_vec()).collect();
            tiles.push(vec![(true, vec![BandSpec { data: encode_band(&block, bw, bh, true, None), q: 0, qupd: false }])]);
        }
    }
    let (s, n) = crx_sample(&tiles);
    let mut hd = hdr(w, h, 8, 6, 0, 0, n);
    (hd.planes, hd.bits, hd.median_bits) = (1, 8, 8);
    let out = crx(&hd, &s).unwrap();
    assert_eq!(out, v.iter().map(|x| (128 + x).clamp(0, 255) as u16).collect::<Vec<_>>());
    // A single plane needs 8 bits and no CFA; Bayer images reject 8 bits.
    let mut c = cmp1_bytes(13, 9, 8, 6, 8, 0, 0, 64);
    c[25] = 0x10;
    assert_eq!(cmp1(&c).unwrap().planes, 1);
    c[24] = 12;
    assert!(cmp1(&c).is_err());
    assert!(cmp1(&cmp1_bytes(16, 8, 16, 8, 8, 0, 0, 64)).is_err());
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
    cr3_ctmd(sample, cmp1, meta, None)
}

// A CTMD track whose sample sits at `off`.
fn ctmd_trak(size: usize, off: u64) -> Vec<u8> {
    let stsd = [&[0u8; 4][..], &be32(1), &bx(b"CTMD", &[0; 8])].concat();
    let stsz = [&[0u8; 4][..], &be32(size), &be32(1)].concat();
    let stco = [&[0u8; 4][..], &be32(1), &be32(off as usize)].concat();
    let stbl = [bx(b"stsd", &stsd), bx(b"stsz", &stsz), bx(b"stco", &stco)].concat();
    bx(b"trak", &bx(b"mdia", &bx(b"minf", &bx(b"stbl", &stbl))))
}

/// `cr3` with an optional CTMD track sample after the raw samples.
fn cr3_ctmd(sample: &[u8], cmp1: &[u8], meta: &[Vec<u8>], ctmd: Option<&[u8]>) -> Vec<u8> {
    let small = {
        let p: Vec<Vec<i32>> = (0..4).map(|_| vec![1, 2, 3, 4]).collect();
        let (s, n) = crx_sample(&lossless(&p, 4, 4, 4, 4, true));
        (s.clone(), cmp1_bytes(4, 4, 4, 4, 14, 0, 0, n))
    };
    let ftyp = bx(b"ftyp", b"crx \0\0\0\x01crx isom");
    let build = |off: u64| {
        let uuid = [&CANON_UUID[..], &[bx(b"CNCV", b"CanonCR3_001/00.09.00/00.00.00"), meta.concat()].concat()].concat();
        let mut moov = [bx(b"uuid", &uuid), trak(None, 10, off), trak(Some(&small.1), small.0.len(), off + sample.len() as u64), trak(Some(cmp1), sample.len(), off)].concat();
        if let Some(c) = ctmd {
            moov.extend(ctmd_trak(c.len(), off + (sample.len() + small.0.len()) as u64));
        }
        bx(b"moov", &moov)
    };
    let off = (ftyp.len() + build(0).len() + 8) as u64;
    [ftyp, build(off), bx(b"mdat", &[sample, &small.0[..], ctmd.unwrap_or(&[])].concat())].concat()
}

// ColorData of `len` entries with the RGGB as-shot levels at `at`.
fn color_data(len: usize, at: usize, l: [u16; 4]) -> Vec<u16> {
    let mut v = vec![0u16; len];
    v[at..at + 4].copy_from_slice(&l);
    v
}

#[test]
fn as_shot_wb_reads_the_levels_of_known_color_data_versions() {
    let r = as_shot_wb(&color_data(1820, 71, [2048, 1024, 1024, 1536])).unwrap();
    assert_eq!(r, [2.0, 1.0, 1.5]);
    assert_eq!(as_shot_wb(&color_data(3656, 85, [1536, 1024, 1024, 2048])).unwrap(), [1.5, 1.0, 2.0]);
    assert_eq!(as_shot_wb(&color_data(3973, 105, [1024, 1024, 1024, 1024])).unwrap(), [1.0; 3]);
    // The smallest gain is 1.
    assert_eq!(as_shot_wb(&color_data(1824, 71, [512, 1024, 1024, 2048])).unwrap(), [1.0, 2.0, 4.0]);
    // CR2 versions (dcraw's byte offsets 50, 68, 142, else 126).
    assert_eq!(as_shot_wb(&color_data(582, 25, [2048, 1024, 1024, 1536])).unwrap(), [2.0, 1.0, 1.5]);
    assert_eq!(as_shot_wb(&color_data(653, 34, [2048, 1024, 1024, 1536])).unwrap(), [2.0, 1.0, 1.5]);
    assert_eq!(as_shot_wb(&color_data(5120, 71, [2048, 1024, 1024, 1536])).unwrap(), [2.0, 1.0, 1.5]);
    assert_eq!(as_shot_wb(&color_data(1312, 63, [2048, 1024, 1024, 1536])).unwrap(), [2.0, 1.0, 1.5]);
    assert!(as_shot_wb(&color_data(400, 63, [2048, 1024, 1024, 1536])).is_none());
    // Unknown versions, zero levels and unlike greens fall back.
    assert!(as_shot_wb(&color_data(1000, 71, [2048, 1024, 1024, 1536])).is_none());
    assert!(as_shot_wb(&color_data(1820, 71, [0, 1024, 1024, 1536])).is_none());
    assert!(as_shot_wb(&color_data(1820, 71, [2048, 1024, 1400, 1536])).is_none());
}

// A CTMD sample: a time record, then a type 8 record holding a MakerNote TIFF with tag 0x4001.
fn ctmd_sample(cd: &[u16]) -> Vec<u8> {
    let mut s = 24u32.to_le_bytes().to_vec();
    s.extend(1u16.to_le_bytes());
    s.extend([0; 18]);
    // A type 7 record with an Exif block, as cameras write it before the type 8 MakerNote.
    let exif = tiff_short(0x829A, &[1, 2]);
    s.extend(((exif.len() + 20) as u32).to_le_bytes());
    s.extend(7u16.to_le_bytes());
    s.extend([1, 1, 0, 1, 0xFF, 0xFF]);
    s.extend(((exif.len() + 8) as u32).to_le_bytes());
    s.extend(0x8769u32.to_le_bytes());
    s.extend(exif);
    let tiff = tiff_short(0x4001, cd);
    let block = [&((tiff.len() + 8) as u32).to_le_bytes()[..], &0x927Cu32.to_le_bytes(), &tiff].concat();
    s.extend(((block.len() + 12) as u32).to_le_bytes());
    s.extend(8u16.to_le_bytes());
    s.extend([1, 1, 0, 1, 0xFF, 0xFF]);
    s.extend(block);
    s
}

#[test]
fn ctmd_records_carry_the_color_data() {
    let cd = color_data(1820, 71, [2048, 1024, 1024, 1536]);
    assert_eq!(ctmd_color_data(&ctmd_sample(&cd)).unwrap(), cd);
    let s = ctmd_sample(&cd);
    for n in 0..s.len() {
        let _ = ctmd_color_data(&s[..n]);
    }
}

// A 26 x 18 image whose four planes hold the same ramp, so gray world balances to 1.
fn ramp_file(meta: &[Vec<u8>], ctmd: Option<&[u8]>) -> Vec<u8> {
    let (w, h) = (26, 18);
    let ramp: Vec<i32> = (0..w / 2 * h / 2).map(|i| (i as i32 % 13) * 300 - 6000).collect();
    let p = vec![ramp; 4];
    let (s, n) = crx_sample(&lossless(&p, w, h, w, h, true));
    cr3_ctmd(&s, &cmp1_bytes(w, h, w, h, 14, 0, 0, n), meta, ctmd)
}

#[test]
fn cr3_white_balance_comes_from_cmt3_or_ctmd() {
    let cd = color_data(1820, 71, [2048, 1024, 1024, 1536]);
    assert_eq!(decode(&ramp_file(&[bx(b"CMT3", &tiff_short(0x4001, &cd))], None)).unwrap().wb, Some([2.0, 1.0, 1.5]));
    assert_eq!(decode(&ramp_file(&[], Some(&ctmd_sample(&cd)))).unwrap().wb, Some([2.0, 1.0, 1.5]));
    assert_eq!(decode(&ramp_file(&[], None)).unwrap().wb, None);
    // raw.rs develops with the as-shot gains: red rises over green, gray world keeps them equal.
    let mean = |b: &[u8], c: usize| {
        let r = crate::raw::decode(b).unwrap();
        r.rgb.iter().skip(c).step_by(3).map(|v| f64::from(*v)).sum::<f64>()
    };
    let (shot, gray) = (ramp_file(&[], Some(&ctmd_sample(&cd))), ramp_file(&[], None));
    let ratio = |b: &[u8]| mean(b, 0) / mean(b, 1);
    assert!(ratio(&shot) > 1.2 * ratio(&gray), "{} {}", ratio(&shot), ratio(&gray));
}

#[test]
fn a_single_plane_track_decodes_as_gray() {
    let v: Vec<i32> = (0..24).map(|i| i * 9 - 100).collect();
    let (s, n) = crx_sample(&[vec![(true, vec![BandSpec { data: encode_band(&v, 6, 4, true, None), q: 0, qupd: false }])]]);
    let mut c = cmp1_bytes(6, 4, 6, 4, 8, 0, 0, n);
    c[25] = 0x10;
    // The 4 x 4 Bayer helper track of `cr3` wins over a gray track.
    assert!(!decode(&cr3(&s, &c, &[])).unwrap().mono);
    // A file with only the gray track.
    let ftyp = bx(b"ftyp", b"crx \0\0\0\x01crx isom");
    let build = |off: u64| bx(b"moov", &trak(Some(&c), s.len(), off));
    let off = (ftyp.len() + build(0).len() + 8) as u64;
    let b = [ftyp, build(off), bx(b"mdat", &s)].concat();
    let m = decode(&b).unwrap();
    assert!(m.mono);
    assert_eq!((m.w, m.h, m.raw[0], m.raw[23]), (6, 4, 28 * 257, (128 + 107) * 257));
    let r = crate::raw::decode(&b).unwrap();
    assert_eq!((r.w, r.h, r.rgb[0], r.rgb[1]), (6, 4, 28 * 257, 28 * 257));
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
    assert_eq!(cmp1(&c).unwrap(), Cmp1 { version: 0x100, w: 6000, h: 4000, tw: 3000, th: 4000, bits: 14, planes: 4, cfa: 1, enc: 0, levels: 3, mdat_hdr: 512, median_bits: 14 });
    let mut m = c.clone();
    m.resize(85, 0);
    (m[32], m[56], m[84]) = (0x80, 0x40, 12);
    assert_eq!(cmp1(&m).unwrap().median_bits, 12);
    assert!(cmp1(&c[..39]).is_err());
    assert!(cmp1(&cmp1_bytes(6001, 4000, 3000, 4000, 14, 0, 0, 512)).is_err());
    assert!(cmp1(&cmp1_bytes(6000, 4000, 8000, 4000, 14, 0, 0, 512)).is_err());
    let mut e = c.clone();
    e[26] = 0x20;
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
    let h = Cmp1 { version: 0x100, w: 32766, h: 32766, tw: 32766, th: 32766, bits: 14, planes: 4, cfa: 0, enc: 0, levels: 0, mdat_hdr: 64, median_bits: 14 };
    assert!(crx(&h, &[0u8; 1024]).is_err());
}
