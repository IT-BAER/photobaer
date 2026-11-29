//! Edit > Auto-Align Layers and Auto-Blend Layers, File > Automate > Photomerge and Merge to HDR Pro.
//! Alignment matches Harris corners by normalized 9x9 patches and fits a homography by RANSAC
//! (or the median shift); blending gives every layer a seam mask or a sharpest-pixel mask.

use super::transform::check_area;
use super::*;
use crate::pwarp::homography;
use crate::resample::Interp;
use crate::seam::min_seam;

// A w x h single-channel plane.
struct Gray {
    w: usize,
    h: usize,
    v: Vec<f32>,
}

// One mean pass of window 2r + 1 along x or y; edges replicate.
fn box_pass(v: &[f32], w: usize, h: usize, r: usize, along_x: bool) -> Vec<f32> {
    let mut out = vec![0f32; v.len()];
    let (len, lines) = if along_x { (w, h) } else { (h, w) };
    let at = |line: usize, i: usize| if along_x { line * w + i } else { i * w + line };
    let n = (2 * r + 1) as f64;
    for line in 0..lines {
        let get = |i: isize| v[at(line, i.clamp(0, len as isize - 1) as usize)] as f64;
        let mut s: f64 = (-(r as isize)..=r as isize).map(get).sum();
        for i in 0..len {
            out[at(line, i)] = (s / n) as f32;
            s += get(i as isize + r as isize + 1) - get(i as isize - r as isize);
        }
    }
    out
}

fn box_blur(v: &[f32], w: usize, h: usize, r: usize) -> Vec<f32> {
    box_pass(&box_pass(v, w, h, r, true), w, h, r, false)
}

// Separable convolution with a normalized odd kernel; edges replicate.
fn convolve(v: &[f32], w: usize, h: usize, k: &[f32]) -> Vec<f32> {
    let r = (k.len() / 2) as isize;
    let pass = |v: &[f32], along_x: bool| {
        let mut out = vec![0f32; v.len()];
        for y in 0..h {
            for x in 0..w {
                out[y * w + x] = k
                    .iter()
                    .enumerate()
                    .map(|(j, kv)| {
                        let d = j as isize - r;
                        let (sx, sy) = if along_x { ((x as isize + d).clamp(0, w as isize - 1) as usize, y) } else { (x, (y as isize + d).clamp(0, h as isize - 1) as usize) };
                        kv * v[sy * w + sx]
                    })
                    .sum();
            }
        }
        out
    };
    pass(&pass(v, true), false)
}

fn luminance(rgba: &[f32]) -> Vec<f32> {
    rgba.chunks_exact(4).map(|c| 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]).collect()
}

// Harris corners (k 0.04, window 2, 4 px non-maximum suppression), strongest first.
fn harris(g: &Gray, max: usize) -> Vec<(usize, usize)> {
    let (w, h) = (g.w, g.h);
    if w < 3 || h < 3 {
        return Vec::new();
    }
    let (mut xx, mut yy, mut xy) = (vec![0f32; w * h], vec![0f32; w * h], vec![0f32; w * h]);
    for y in 1..h - 1 {
        for x in 1..w - 1 {
            let k = y * w + x;
            let (dx, dy) = (g.v[k + 1] - g.v[k - 1], g.v[k + w] - g.v[k - w]);
            (xx[k], yy[k], xy[k]) = (dx * dx, dy * dy, dx * dy);
        }
    }
    let (xx, yy, xy) = (box_blur(&xx, w, h, 2), box_blur(&yy, w, h, 2), box_blur(&xy, w, h, 2));
    let r: Vec<f32> = (0..w * h)
        .map(|i| {
            let t = xx[i] + yy[i];
            xx[i] * yy[i] - xy[i] * xy[i] - 0.04 * t * t
        })
        .collect();
    const S: usize = 4;
    const B: usize = 5;
    let mut out = Vec::new();
    for y in B..h.saturating_sub(B) {
        for x in B..w.saturating_sub(B) {
            let v = r[y * w + x];
            if v <= 0.0 {
                continue;
            }
            let peak = (y - S..=y + S).all(|ny| (x - S..=x + S).all(|nx| (nx == x && ny == y) || r[ny * w + nx] <= v));
            if peak {
                out.push((x, y, v));
            }
        }
    }
    out.sort_by(|a, b| b.2.total_cmp(&a.2));
    out.into_iter().take(max).map(|(x, y, _)| (x, y)).collect()
}

// The mean-free, unit-length 9x9 patch around (x, y); None near the edge or on a flat patch.
fn patch(g: &Gray, x: usize, y: usize) -> Option<[f32; 81]> {
    if x < 4 || y < 4 || x + 4 >= g.w || y + 4 >= g.h {
        return None;
    }
    let mut p = [0f32; 81];
    for (i, v) in p.iter_mut().enumerate() {
        *v = g.v[(y + i / 9 - 4) * g.w + x + i % 9 - 4];
    }
    let mean = p.iter().sum::<f32>() / 81.0;
    let mut ss = 0.0;
    for v in p.iter_mut() {
        *v -= mean;
        ss += *v * *v;
    }
    if ss < 1e-8 {
        return None;
    }
    let k = 1.0 / ss.sqrt();
    p.iter_mut().for_each(|v| *v *= k);
    Some(p)
}

type Pair = ((f64, f64), (f64, f64));

// Mutual best matches by patch correlation (at least 0.8, second best below 0.9 of the best).
fn match_features(a: &Gray, fa: &[(usize, usize)], b: &Gray, fb: &[(usize, usize)]) -> Vec<Pair> {
    let da: Vec<_> = fa.iter().map(|&(x, y)| patch(a, x, y)).collect();
    let db: Vec<_> = fb.iter().map(|&(x, y)| patch(b, x, y)).collect();
    let (mut best_a, mut s1, mut s2) = (vec![usize::MAX; fa.len()], vec![0f32; fa.len()], vec![0f32; fa.len()]);
    let (mut best_b, mut sb) = (vec![usize::MAX; fb.len()], vec![0f32; fb.len()]);
    for (k, v) in da.iter().enumerate() {
        let Some(v) = v else { continue };
        for (j, c) in db.iter().enumerate() {
            let Some(c) = c else { continue };
            let w: f32 = v.iter().zip(c.iter()).map(|(p, q)| p * q).sum();
            if w > s1[k] {
                (s2[k], s1[k], best_a[k]) = (s1[k], w, j);
            } else if w > s2[k] {
                s2[k] = w;
            }
            if w > sb[j] {
                (sb[j], best_b[j]) = (w, k);
            }
        }
    }
    (0..fa.len())
        .filter(|&k| best_a[k] != usize::MAX && best_b[best_a[k]] == k && s1[k] >= 0.8 && !(s2[k] > 0.0 && s2[k] / s1[k] > 0.9))
        .map(|k| {
            let (f, t) = (fa[k], fb[best_a[k]]);
            ((f.0 as f64, f.1 as f64), (t.0 as f64, t.1 as f64))
        })
        .collect()
}

fn map(m: &[f64; 9], (x, y): (f64, f64)) -> (f64, f64) {
    let d = m[6] * x + m[7] * y + m[8];
    ((m[0] * x + m[1] * y + m[2]) / d, (m[3] * x + m[4] * y + m[5]) / d)
}

fn inliers(m: &[f64; 9], pairs: &[Pair]) -> usize {
    pairs.iter().filter(|(f, t)| {
        let p = map(m, *f);
        (p.0 - t.0).hypot(p.1 - t.1) <= 3.0
    }).count()
}

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(f64::total_cmp);
    let n = v.len() / 2;
    if v.len() % 2 == 0 { (v[n - 1] + v[n]) / 2.0 } else { v[n] }
}

// The median shift, or the RANSAC homography (500 seeded draws of 4) when it has over 10% more inliers.
fn fit(pairs: &[Pair], reposition: bool) -> Option<[f64; 9]> {
    if pairs.is_empty() {
        return None;
    }
    let dx = median(pairs.iter().map(|(f, t)| t.0 - f.0).collect());
    let dy = median(pairs.iter().map(|(f, t)| t.1 - f.1).collect());
    let shift = [1.0, 0.0, dx, 0.0, 1.0, dy, 0.0, 0.0, 1.0];
    if reposition || pairs.len() < 4 {
        return Some(shift);
    }
    let mut seed = 12345u32;
    let mut best: Option<([f64; 9], usize)> = None;
    for _ in 0..500 {
        let pick = draw(&mut seed, 4, pairs.len());
        let corner = |f: fn(&Pair) -> (f64, f64)| std::array::from_fn(|k| <[f64; 2]>::from(f(&pairs[pick[k]])));
        let Some(h) = homography(corner(|p| p.0), corner(|p| p.1)) else { continue };
        let n = inliers(&h, pairs);
        if best.is_none_or(|(_, b)| n > b) {
            best = Some((h, n));
        }
    }
    match best {
        Some((h, n)) if n as f64 > inliers(&shift, pairs) as f64 * 1.1 => Some(h),
        _ => Some(shift),
    }
}

// `k` distinct indices below `n` (n >= k) from a xorshift sequence.
fn draw(seed: &mut u32, k: usize, n: usize) -> Vec<usize> {
    let mut pick: Vec<usize> = Vec::with_capacity(k);
    while pick.len() < k {
        *seed ^= *seed << 13;
        *seed ^= *seed >> 17;
        *seed ^= *seed << 5;
        let i = ((*seed % 1_000_000) as f64 / 1e6 * n as f64) as usize % n;
        if !pick.contains(&i) {
            pick.push(i);
        }
    }
    pick
}

// Least-squares translation, rotation and uniform scale (z' = a z + b over complex numbers).
fn similarity_ls(pairs: &[&Pair]) -> Option<[f64; 9]> {
    let n = pairs.len() as f64;
    let (fx, fy) = (pairs.iter().map(|p| p.0 .0).sum::<f64>() / n, pairs.iter().map(|p| p.0 .1).sum::<f64>() / n);
    let (tx, ty) = (pairs.iter().map(|p| p.1 .0).sum::<f64>() / n, pairs.iter().map(|p| p.1 .1).sum::<f64>() / n);
    let (mut re, mut im, mut den) = (0.0, 0.0, 0.0);
    for ((x, y), (u, v)) in pairs.iter().map(|p| **p) {
        let (ax, ay, bx, by) = (x - fx, y - fy, u - tx, v - ty);
        (re, im, den) = (re + ax * bx + ay * by, im + ax * by - ay * bx, den + ax * ax + ay * ay);
    }
    if den < 1e-9 {
        return None;
    }
    let (ar, ai) = (re / den, im / den);
    Some([ar, -ai, tx - (ar * fx - ai * fy), ai, ar, ty - (ai * fx + ar * fy), 0.0, 0.0, 1.0])
}

// Collage: the similarity of 300 seeded draws of 2 with the most inliers, refit on its inliers.
fn similarity(pairs: &[Pair]) -> Option<[f64; 9]> {
    if pairs.len() < 2 {
        return fit(pairs, true);
    }
    let mut seed = 12345u32;
    let mut best: Option<([f64; 9], usize)> = None;
    for _ in 0..300 {
        let pick = draw(&mut seed, 2, pairs.len());
        let Some(m) = similarity_ls(&[&pairs[pick[0]], &pairs[pick[1]]]) else { continue };
        let n = inliers(&m, pairs);
        if best.is_none_or(|(_, b)| n > b) {
            best = Some((m, n));
        }
    }
    let (m, _) = best?;
    let close: Vec<&Pair> = pairs.iter().filter(|(f, t)| {
        let p = map(&m, *f);
        (p.0 - t.0).hypot(p.1 - t.1) <= 3.0
    }).collect();
    if close.len() >= 2 { similarity_ls(&close) } else { Some(m) }
}

// Sum of squared reprojection errors, each capped at 3 px.
fn cost(m: &[f64; 9], pairs: &[Pair]) -> f64 {
    pairs.iter().map(|(f, t)| {
        let p = map(m, *f);
        ((p.0 - t.0).powi(2) + (p.1 - t.1).powi(2)).min(9.0)
    }).sum()
}

/// Edit > Auto-Align Layers and Photomerge layouts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Projection {
    Auto,
    Perspective,
    Collage,
    Cylindrical,
    Spherical,
    Reposition,
}

impl Projection {
    pub fn parse(s: &str) -> Result<Projection, String> {
        Ok(match s {
            "auto" => Projection::Auto,
            "perspective" => Projection::Perspective,
            "collage" => Projection::Collage,
            "cylindrical" => Projection::Cylindrical,
            "spherical" => Projection::Spherical,
            "reposition" => Projection::Reposition,
            _ => return Err(format!("unknown projection {s}")),
        })
    }

    fn curved(self) -> bool {
        matches!(self, Projection::Cylindrical | Projection::Spherical)
    }

    // On a cylinder or sphere a camera turning about its center only shifts the image.
    fn fit(self, pairs: &[Pair]) -> Option<[f64; 9]> {
        match self {
            Projection::Reposition | Projection::Cylindrical | Projection::Spherical => fit(pairs, true),
            Projection::Collage => similarity(pairs),
            Projection::Auto | Projection::Perspective => fit(pairs, false),
        }
    }
}

// One layer's source geometry: center `c`, radius unit `rho` (half diagonal), radial distortion `k`
// (distorted = undistorted * (1 + k s^2), s = radius / rho) and focal length `f` of a curved projection.
#[derive(Clone, Copy, Debug)]
struct Lens {
    c: (f64, f64),
    rho: f64,
    k: f64,
    f: f64,
    proj: Projection,
}

impl Lens {
    fn of(b: [i32; 4], k: f64, f: f64, proj: Projection) -> Lens {
        let c = (b[0] as f64 + (b[2] - 1) as f64 / 2.0, b[1] as f64 + (b[3] - 1) as f64 / 2.0);
        Lens { c, rho: (b[2] as f64).hypot(b[3] as f64) / 2.0, k, f, proj }
    }

    fn identity(&self) -> bool {
        self.k == 0.0 && !self.proj.curved()
    }

    fn distort(&self, (x, y): (f64, f64)) -> (f64, f64) {
        let (dx, dy) = (x - self.c.0, y - self.c.1);
        let g = 1.0 + self.k * (dx * dx + dy * dy) / (self.rho * self.rho);
        (self.c.0 + dx * g, self.c.1 + dy * g)
    }

    // Fixed-point inverse of `distort`; converges for |k| <= 0.3 inside the image.
    fn undistort(&self, (x, y): (f64, f64)) -> (f64, f64) {
        let (dx, dy) = (x - self.c.0, y - self.c.1);
        let (mut ux, mut uy) = (dx, dy);
        if self.k != 0.0 {
            for _ in 0..30 {
                let g = 1.0 + self.k * (ux * ux + uy * uy) / (self.rho * self.rho);
                (ux, uy) = (dx / g, dy / g);
            }
        }
        (self.c.0 + ux, self.c.1 + uy)
    }

    // Source pixel -> its place on the corrected (and projected) image.
    fn fwd(&self, p: (f64, f64)) -> (f64, f64) {
        let (x, y) = self.undistort(p);
        let (dx, dy, f) = (x - self.c.0, y - self.c.1, self.f);
        let (u, v) = match self.proj {
            Projection::Cylindrical => (f * dx.atan2(f), f * dy / dx.hypot(f)),
            Projection::Spherical => (f * dx.atan2(f), f * dy.atan2(dx.hypot(f))),
            _ => (dx, dy),
        };
        (self.c.0 + u, self.c.1 + v)
    }

    fn inv(&self, (u, v): (f64, f64)) -> Option<(f64, f64)> {
        let (du, dv, f) = (u - self.c.0, v - self.c.1, self.f);
        let lim = std::f64::consts::FRAC_PI_2 - 1e-3;
        let (dx, dy) = match self.proj {
            Projection::Cylindrical | Projection::Spherical => {
                let (t, p) = (du / f, dv / f);
                if t.abs() >= lim || (self.proj == Projection::Spherical && p.abs() >= lim) {
                    return None;
                }
                let x = f * t.tan();
                (x, if self.proj == Projection::Cylindrical { p * x.hypot(f) } else { x.hypot(f) * p.tan() })
            }
            _ => (du, dv),
        };
        Some(self.distort((self.c.0 + dx, self.c.1 + dy)))
    }
}

// A layer resampled through its lens and fit: straight RGBA over `r` and the source radius `s`
// (in units of `rho`) behind every pixel.
struct Warped {
    id: u32,
    r: [i32; 4],
    rgba: Vec<f32>,
    s: Vec<f32>,
}

// Gaussian elimination with partial pivoting on the n x n system `a` x = `b`.
fn solve(mut a: Vec<f64>, mut b: Vec<f64>) -> Option<Vec<f64>> {
    let n = b.len();
    for col in 0..n {
        let piv = (col..n).max_by(|&i, &j| a[i * n + col].abs().total_cmp(&a[j * n + col].abs()))?;
        if a[piv * n + col].abs() < 1e-12 {
            return None;
        }
        for k in 0..n {
            a.swap(col * n + k, piv * n + k);
        }
        b.swap(col, piv);
        for row in col + 1..n {
            let q = a[row * n + col] / a[col * n + col];
            for k in col..n {
                a[row * n + k] -= q * a[col * n + k];
            }
            b[row] -= q * b[col];
        }
    }
    let mut x = vec![0.0; n];
    for row in (0..n).rev() {
        let s: f64 = (row + 1..n).map(|k| a[row * n + k] * x[k]).sum();
        x[row] = (b[row] - s) / a[row * n + row];
    }
    Some(x)
}

// Vignette Removal: one radial falloff exp(a s^2 + b s^4) for the set (one lens) plus a gain per
// layer, fitted by least squares to the log luminance ratios where two layers overlap, then divided out.
fn devignette(ws: &mut [Warped]) -> Option<(f64, f64)> {
    let n = 1 + ws.len();
    let (mut ata, mut atb, mut rows) = (vec![0f64; n * n], vec![0f64; n], 0usize);
    for i in 0..ws.len() {
        for j in i + 1..ws.len() {
            let (a, b) = (&ws[i], &ws[j]);
            let o = super::transform::intersect(a.r, b.r);
            let step = ((o[2] as f64 * o[3] as f64 / 40_000.0).sqrt() as usize).max(1);
            for y in (o[1]..o[1] + o[3]).step_by(step) {
                for x in (o[0]..o[0] + o[2]).step_by(step) {
                    let at = |w: &Warped| ((y - w.r[1]) as usize) * w.r[2] as usize + (x - w.r[0]) as usize;
                    let (pa, pb) = (at(a), at(b));
                    let (la, lb) = (luminance(&a.rgba[pa * 4..pa * 4 + 4])[0], luminance(&b.rgba[pb * 4..pb * 4 + 4])[0]);
                    if a.rgba[pa * 4 + 3] < 0.999 || b.rgba[pb * 4 + 3] < 0.999 || !(0.02..0.98).contains(&la) || !(0.02..0.98).contains(&lb) {
                        continue;
                    }
                    let (sa, sb) = ((a.s[pa] as f64).powi(2), (b.s[pb] as f64).powi(2));
                    let mut row = vec![0f64; n];
                    (row[0], row[1]) = (sa - sb, sa * sa - sb * sb);
                    // Layer 0 keeps its gain, so the system has one solution.
                    if i > 0 {
                        row[1 + i] = 1.0;
                    }
                    row[1 + j] = -1.0;
                    let rhs = (la as f64).ln() - (lb as f64).ln();
                    for r in 0..n {
                        atb[r] += row[r] * rhs;
                        for c in 0..n {
                            ata[r * n + c] += row[r] * row[c];
                        }
                    }
                    rows += 1;
                }
            }
        }
    }
    if rows < 100 {
        return None;
    }
    for d in 0..n {
        ata[d * n + d] += 1e-6;
    }
    let x = solve(ata, atb)?;
    for w in ws.iter_mut() {
        for (px, &s) in w.rgba.chunks_exact_mut(4).zip(&w.s) {
            if px[3] > 0.0 {
                let s2 = (s as f64).powi(2);
                let v = (x[0] * s2 + x[1] * s2 * s2).exp().clamp(0.1, 10.0) as f32;
                px[..3].iter_mut().for_each(|c| *c /= v);
            }
        }
    }
    Some((x[0], x[1]))
}

fn invertible(m: &[f64; 9]) -> bool {
    let det = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
    m.iter().all(|v| v.is_finite()) && det.abs() > 1e-12
}

fn transpose(v: &[f32], w: usize, h: usize) -> Vec<f32> {
    let mut out = vec![0f32; v.len()];
    for y in 0..h {
        for x in 0..w {
            out[x * h + y] = v[y * w + x];
        }
    }
    out
}

// 1 on the `side` (true: right of / below) of the cheapest seam through `cost`, 0 elsewhere.
fn seam_mask(cost: &[f32], w: usize, h: usize, vertical: bool, side: bool) -> Vec<f32> {
    let (tw, th, c) = if vertical { (w, h, cost.to_vec()) } else { (h, w, transpose(cost, w, h)) };
    let cols = min_seam(c, tw, th);
    let m: Vec<f32> = (0..tw * th).map(|i| if (i % tw > cols[i / tw]) == side { 1.0 } else { 0.0 }).collect();
    if vertical { m } else { transpose(&m, tw, th) }
}

// One layer over the blend region: straight RGBA and alpha.
struct Src {
    id: u32,
    rgba: Vec<f32>,
    alpha: Vec<f32>,
}

// Each layer is drawn over the ones below; where it overlaps them, a seam through the least
// color difference splits the overlap, the side away from its new area going to the layers below.
fn panorama_masks(s: &[Src], w: usize, h: usize) -> Vec<Vec<f32>> {
    let n = w * h;
    let mut o = vec![vec![0f32; n]; s.len()];
    let mut cov = vec![false; n];
    let mut comp = vec![0f32; n * 4];
    for (si, l) in s.iter().enumerate() {
        if si > 0 {
            let (mut x0, mut y0, mut x1, mut y1) = (usize::MAX, usize::MAX, 0, 0);
            let (mut sx, mut sy, mut cnt) = (0f64, 0f64, 0usize);
            for y in 0..h {
                for x in 0..w {
                    let u = y * w + x;
                    if l.alpha[u] <= 0.0 {
                        continue;
                    }
                    if cov[u] {
                        (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y));
                    } else {
                        (sx, sy, cnt) = (sx + x as f64, sy + y as f64, cnt + 1);
                    }
                }
            }
            if x0 != usize::MAX {
                let (cw, ch) = (x1 - x0 + 1, y1 - y0 + 1);
                let at = |i: usize| (y0 + i / cw) * w + x0 + i % cw;
                let cost: Vec<f32> = (0..cw * ch)
                    .map(|i| {
                        let k = at(i);
                        if cov[k] && l.alpha[k] > 0.0 { (0..3).map(|c| (comp[k * 4 + c] - l.rgba[k * 4 + c]).abs()).sum() } else { 1000.0 }
                    })
                    .collect();
                let vertical = ch >= cw;
                let side = cnt > 0
                    && if vertical { sx / cnt as f64 > x0 as f64 + cw as f64 / 2.0 } else { sy / cnt as f64 > y0 as f64 + ch as f64 / 2.0 };
                let a = seam_mask(&cost, cw, ch, vertical, side);
                for (i, v) in a.into_iter().enumerate() {
                    let k = at(i);
                    if l.alpha[k] > 0.0 && cov[k] {
                        o[si][k] = v;
                        for below in o.iter_mut().take(si) {
                            below[k] *= 1.0 - v;
                        }
                    }
                }
            }
        }
        for u in 0..n {
            if l.alpha[u] <= 0.0 {
                continue;
            }
            if !cov[u] {
                o[si][u] = 1.0;
            }
            cov[u] = true;
            let hv = o[si][u];
            for c in 0..4 {
                comp[u * 4 + c] = comp[u * 4 + c] * (1.0 - hv) + l.rgba[u * 4 + c] * hv;
            }
        }
    }
    o
}

// Every pixel goes to the layer with the most local contrast there (luminance std over 7x7).
fn stack_masks(s: &[Src], w: usize, h: usize) -> Vec<Vec<f32>> {
    let contrast: Vec<Vec<f32>> = s
        .iter()
        .map(|l| {
            let lum = luminance(&l.rgba);
            let sq: Vec<f32> = lum.iter().map(|v| v * v).collect();
            let (mean, sq) = (box_blur(&lum, w, h, 3), box_blur(&sq, w, h, 3));
            mean.iter().zip(sq).map(|(m, q)| (q - m * m).max(0.0).sqrt()).collect()
        })
        .collect();
    let mut o = vec![vec![0f32; w * h]; s.len()];
    for u in 0..w * h {
        let best = (0..s.len()).filter(|&i| s[i].alpha[u] > 0.0).fold(None, |b: Option<usize>, i| match b {
            Some(j) if contrast[j][u] >= contrast[i][u] => Some(j),
            _ => Some(i),
        });
        if let Some(i) = best {
            o[i][u] = 1.0;
        }
    }
    o
}

// Gain and offset per color channel (gain 0.5..2) so `l` matches the mean and spread of `base`
// where `weight` is set.
fn tone_match(l: &mut [f32], base: &[f32], weight: &[f32]) {
    for c in 0..3 {
        let (mut u, mut s, mut t, mut ss, mut tt) = (0f64, 0f64, 0f64, 0f64, 0f64);
        for (i, &wt) in weight.iter().enumerate() {
            if wt <= 0.0 {
                continue;
            }
            let (a, b) = (l[i * 4 + c] as f64, base[i * 4 + c] as f64);
            (u, s, t, ss, tt) = (u + wt as f64, s + wt as f64 * a, t + wt as f64 * b, ss + wt as f64 * a * a, tt + wt as f64 * b * b);
        }
        if u <= 0.0 {
            continue;
        }
        let (ma, mb) = (s / u, t / u);
        let (va, vb) = ((ss / u - ma * ma).max(0.0), (tt / u - mb * mb).max(0.0));
        let k = if va > 1e-8 { (vb / va).sqrt() } else { 1.0 }.clamp(0.5, 2.0);
        let off = mb - k * ma;
        for px in l.chunks_exact_mut(4) {
            px[c] = (px[c] as f64 * k + off) as f32;
        }
    }
}

/// Merge to HDR Pro, one tile at a time: every exposure adds its tile, then `write` stores the
/// weighted mean (hat weights, each exposure scaled by 2^-stops) in the new 32-bit layer "HDR".
pub struct HdrAcc {
    pub doc: Document,
    sum: Vec<f64>,
    wsum: Vec<f64>,
}

impl HdrAcc {
    pub fn new(width: u32, height: u32) -> Result<HdrAcc, String> {
        let mut doc = Document::new(width, height, 32)?;
        doc.nodes[0].name = "HDR".into();
        Ok(HdrAcc { doc, sum: vec![0.0; TILE_PIXELS * 3], wsum: vec![0.0; TILE_PIXELS * 3] })
    }

    pub fn add(&mut self, src: &Document, tx: u32, ty: u32, stops: f64) -> Result<(), String> {
        if (src.width, src.height) != (self.doc.width, self.doc.height) {
            return Err("Merge to HDR Pro needs every exposure at the same pixel size.".into());
        }
        let px = src.composite_tile_premul(tx, ty);
        let f = 2f64.powf(-stops);
        for p in 0..TILE_PIXELS {
            let a = px[p * 4 + 3];
            for c in 0..3 {
                let v = if a > 0.0 { (px[p * 4 + c] / a) as f64 } else { 0.0 };
                let wt = 1.0 - (2.0 * v.clamp(0.0, 1.0) - 1.0).abs();
                self.sum[p * 3 + c] += wt * v * f;
                self.wsum[p * 3 + c] += wt;
            }
        }
        Ok(())
    }

    pub fn write(&mut self, tx: u32, ty: u32) {
        let (w, h) = (self.doc.width as usize, self.doc.height as usize);
        let mut buf = vec![0f32; TILE_PIXELS * 4];
        for p in 0..TILE_PIXELS {
            if tx as usize * TILE + p % TILE >= w || ty as usize * TILE + p / TILE >= h {
                continue;
            }
            for c in 0..3 {
                let ws = self.wsum[p * 3 + c];
                buf[p * 4 + c] = if ws > 0.0 { (self.sum[p * 3 + c] / ws) as f32 } else { 0.0 };
            }
            buf[p * 4 + 3] = 1.0;
        }
        self.sum.fill(0.0);
        self.wsum.fill(0.0);
        let tile = Tile { id: self.doc.alloc_tile_id(), px: Arc::new(Pixels::from_straight(32, &buf)) };
        if let Kind::Pixel(t) = &mut self.doc.nodes[0].kind {
            t.put(tx as i32, ty as i32, Some(tile));
        }
    }
}

impl Document {
    // The pixel layers among `ids` (all of them for None), bottom first.
    fn pixel_stack(&self, ids: Option<&[u32]>) -> Vec<u32> {
        fn walk(nodes: &[Node], want: Option<&HashSet<u32>>, out: &mut Vec<u32>) {
            for n in nodes {
                match &n.kind {
                    Kind::Group(c) => walk(c, want, out),
                    Kind::Pixel(_) if want.is_none_or(|w| w.contains(&n.id)) => out.push(n.id),
                    _ => {}
                }
            }
        }
        let want: Option<HashSet<u32>> = ids.map(|i| i.iter().copied().collect());
        let mut out = Vec::new();
        walk(&self.nodes, want.as_ref(), &mut out);
        out
    }

    // Straight RGBA of layer `id` over document rect `r`.
    fn straight_plane(&self, id: u32, r: [i32; 4]) -> Result<Vec<f32>, String> {
        let mut d = self.rgba_plane(self.node(id)?.pixel_tiles()?, r, None).data;
        for px in d.chunks_exact_mut(4) {
            if px[3] > 0.0 {
                for c in 0..3 {
                    px[c] /= px[3];
                }
            }
        }
        Ok(d)
    }

    // The lens of the bottom layer and, for each layer above it with a fit, the transform taking its
    // lens output onto the bottom one. With `distortion` or a curved projection, the distortion and
    // focal length shared by the set are the grid values with the least total reprojection error.
    fn align_fits(&self, layers: &[u32], proj: Projection, distortion: bool, max_features: usize) -> Result<Option<(Lens, Vec<(u32, [f64; 9], Lens)>)>, String> {
        for &id in layers {
            self.check_pixel_edit(id)?;
            // The Background is the bottom reference, which only a lens correction moves (align_layers).
            if self.node(id)?.locks.position && self.background_id() != Some(id) {
                return Err("layer position is locked".into());
            }
        }
        let gray = |id: u32| -> Result<Option<(Gray, [i32; 4])>, String> {
            let Some(b) = self.layer_bounds(id)? else { return Ok(None) };
            check_area(b)?;
            let v = luminance(&self.straight_plane(id, b)?);
            Ok(Some((Gray { w: b[2] as usize, h: b[3] as usize, v }, b)))
        };
        let Some((rg, rb)) = gray(layers[0])? else { return Ok(None) };
        let rf = harris(&rg, max_features);
        let mut sets = Vec::new();
        for &id in &layers[1..] {
            let Some((g, b)) = gray(id)? else { continue };
            let pairs: Vec<Pair> = match_features(&g, &harris(&g, max_features), &rg, &rf)
                .into_iter()
                .map(|(f, t)| ((f.0 + b[0] as f64, f.1 + b[1] as f64), (t.0 + rb[0] as f64, t.1 + rb[1] as f64)))
                .collect();
            sets.push((id, b, pairs));
        }
        let fits = |k: f64, f: f64| {
            let rl = Lens::of(rb, k, f, proj);
            sets.iter().map(move |(id, b, pairs)| {
                let l = Lens::of(*b, k, f, proj);
                let mapped: Vec<Pair> = pairs.iter().map(|(a, t)| (l.fwd(*a), rl.fwd(*t))).collect();
                (*id, proj.fit(&mapped).filter(invertible), l, mapped)
            })
        };
        let total = |k: f64, f: f64| -> f64 { fits(k, f).map(|(_, m, _, p)| m.map_or(9.0 * p.len() as f64, |m| cost(&m, &p))).sum() };
        let (mut k, mut f) = (0.0, rb[2].max(rb[3]) as f64);
        if distortion || proj.curved() {
            let ks: Vec<f64> = if distortion { (-30..=30).map(|i| i as f64 * 0.01).collect() } else { vec![0.0] };
            // Longest focal length first, so a flat set (any long focal length fits) stays least warped.
            let fs: Vec<f64> = if proj.curved() { (0..60).rev().map(|i| rb[2] as f64 * 0.3 * 1.06f64.powi(i)).collect() } else { vec![f] };
            let mut best = (f64::MAX, k, f);
            let try_at = |best: &mut (f64, f64, f64), k: f64, f: f64| {
                let c = total(k, f);
                if c < best.0 - 1e-9 {
                    *best = (c, k, f);
                }
            };
            ks.iter().for_each(|&k| fs.iter().for_each(|&f| try_at(&mut best, k, f)));
            let (k0, f0) = (best.1, best.2);
            if distortion {
                (-10..=10).for_each(|i| try_at(&mut best, k0 + i as f64 * 0.001, f0));
            }
            let k1 = best.1;
            if proj.curved() {
                (-6..=6).for_each(|i| try_at(&mut best, k1, f0 * 1.005f64.powi(i * 2)));
            }
            (k, f) = (best.1, best.2);
        }
        let out = fits(k, f).filter_map(|(id, m, l, _)| m.map(|m| (id, m, l))).collect();
        Ok(Some((Lens::of(rb, k, f, proj), out)))
    }

    // Resamples layer `id` (bilinear) through its lens inverse and the inverse of `m`.
    fn lens_warp(&self, id: u32, m: &[f64; 9], lens: &Lens) -> Result<Option<Warped>, String> {
        let Some(b) = self.layer_bounds(id)? else { return Ok(None) };
        let mi = super::canvas::invert3(m).ok_or("No layer could be aligned.")?;
        let src = self.rgba_plane(self.node(id)?.pixel_tiles()?, b, None).data;
        let (sw, sh) = (b[2] as i64, b[3] as i64);
        let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        for i in 0..=64 {
            let t = i as f64 / 64.0;
            let (ex, ey) = (b[0] as f64 + t * (sw - 1) as f64, b[1] as f64 + t * (sh - 1) as f64);
            for p in [(ex, b[1] as f64), (ex, (b[1] as i64 + sh - 1) as f64), (b[0] as f64, ey), ((b[0] as i64 + sw - 1) as f64, ey)] {
                let q = map(m, lens.fwd(p));
                if q.0.is_finite() && q.1.is_finite() {
                    (x0, y0, x1, y1) = (x0.min(q.0), y0.min(q.1), x1.max(q.0), y1.max(q.1));
                }
            }
        }
        if x0 > x1 || (x1 - x0) * (y1 - y0) > super::transform::MAX_PIXELS as f64 {
            return Err("transform result is too large".into());
        }
        let r = [x0.floor() as i32 - 2, y0.floor() as i32 - 2, (x1.ceil() - x0.floor()) as i32 + 5, (y1.ceil() - y0.floor()) as i32 + 5];
        check_area(r)?;
        let (w, h) = (r[2] as usize, r[3] as usize);
        let (mut rgba, mut s) = (vec![0f32; w * h * 4], vec![0f32; w * h]);
        for y in 0..h {
            for x in 0..w {
                let q = map(&mi, ((r[0] + x as i32) as f64, (r[1] + y as i32) as f64));
                let Some((sx, sy)) = lens.inv(q) else { continue };
                let (sx, sy) = (sx - b[0] as f64, sy - b[1] as f64);
                if !(sx > -1.0 && sy > -1.0 && sx < sw as f64 && sy < sh as f64) {
                    continue;
                }
                let (fx, fy) = (sx.floor(), sy.floor());
                let (ax, ay) = ((sx - fx) as f32, (sy - fy) as f32);
                let u = y * w + x;
                for (dx, dy, wt) in [(0, 0, (1.0 - ax) * (1.0 - ay)), (1, 0, ax * (1.0 - ay)), (0, 1, (1.0 - ax) * ay), (1, 1, ax * ay)] {
                    let (ix, iy) = (fx as i64 + dx, fy as i64 + dy);
                    if wt > 0.0 && (0..sw).contains(&ix) && (0..sh).contains(&iy) {
                        let at = ((iy * sw + ix) * 4) as usize;
                        for c in 0..4 {
                            rgba[u * 4 + c] += wt * src[at + c];
                        }
                    }
                }
                let a = rgba[u * 4 + 3];
                if a > 1e-6 {
                    rgba[u * 4..u * 4 + 3].iter_mut().for_each(|c| *c /= a);
                }
                s[u] = ((sx + b[0] as f64 - lens.c.0).hypot(sy + b[1] as f64 - lens.c.1) / lens.rho) as f32;
            }
        }
        Ok(Some(Warped { id, r, rgba, s }))
    }

    // Aligns `layers` onto the bottom one; a lens correction or curved projection resamples every
    // layer, the bottom one included. Returns how many layers above the bottom one moved.
    fn align_layers(&mut self, layers: &[u32], proj: Projection, vignette: bool, distortion: bool, max_features: usize) -> Result<u32, String> {
        let Some((rl, fits)) = self.align_fits(layers, proj, distortion, max_features)? else { return Ok(0) };
        if fits.is_empty() {
            return Ok(0);
        }
        if !vignette && rl.identity() {
            for (id, m, _) in &fits {
                self.transform_layer_with(*id, m, Interp::Bicubic, false)?;
            }
            return Ok(fits.len() as u32);
        }
        let mut ws = Vec::with_capacity(fits.len() + 1);
        for (id, m, l) in std::iter::once((layers[0], [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0], rl)).chain(fits.iter().copied()) {
            ws.extend(self.lens_warp(id, &m, &l)?);
        }
        if vignette {
            devignette(&mut ws);
        }
        // Resampling the reference leaves transparent edges, which the Background cannot hold.
        if self.background_id() == Some(layers[0]) {
            self.layer_from_background(layers[0], "Layer 0")?;
        }
        for wp in &ws {
            let (r, w) = (wp.r, wp.r[2] as usize);
            let tiles = self.render_tiles_with(r, None, true, |ox, oy, buf| {
                for p in 0..TILE_PIXELS {
                    let (x, y) = (ox + (p % TILE) as i32 - r[0], oy + (p / TILE) as i32 - r[1]);
                    if x >= 0 && y >= 0 && x < r[2] && y < r[3] {
                        let at = (y as usize * w + x as usize) * 4;
                        buf[p * 4..p * 4 + 4].copy_from_slice(&wp.rgba[at..at + 4]);
                    }
                }
                true
            })?;
            *self.node_mut(wp.id)?.pixel_tiles_mut()? = tiles;
        }
        Ok(fits.len() as u32)
    }

    /// Edit > Auto-Align Layers: moves every selected pixel layer onto the bottom one by `proj`,
    /// with optional Vignette Removal and Geometric Distortion correction. Returns how many layers moved.
    pub fn auto_align(&mut self, ids: &[u32], proj: Projection, vignette: bool, distortion: bool) -> Result<u32, String> {
        self.check_idle()?;
        let layers = self.pixel_stack(Some(ids));
        if layers.len() < 2 {
            return Err("Select at least two pixel layers to align.".into());
        }
        match self.align_layers(&layers, proj, vignette, distortion, 400)? {
            0 => Err("No layer could be aligned.".into()),
            n => Ok(n),
        }
    }

    /// Edit > Auto-Blend Layers: gives every selected pixel layer a (feathered) mask, by seams for a
    /// panorama or by local contrast for a stack; `seamless` first matches each layer's tones to
    /// the bottom one where they overlap.
    pub fn auto_blend(&mut self, ids: &[u32], stack: bool, seamless: bool) -> Result<(), String> {
        self.check_idle()?;
        let layers = self.pixel_stack(Some(ids));
        let fail = || "Auto-Blend needs at least two overlapping pixel layers.".to_string();
        if layers.len() < 2 {
            return Err(fail());
        }
        let mut region: Option<[i32; 4]> = None;
        for &id in &layers {
            self.check_pixel_edit(id)?;
            self.refuse_background(id, "a layer mask")?;
            if let Some(b) = self.layer_bounds(id)? {
                region = Some(region.map_or(b, |r| {
                    let (x0, y0) = (r[0].min(b[0]), r[1].min(b[1]));
                    [x0, y0, (r[0] + r[2]).max(b[0] + b[2]) - x0, (r[1] + r[3]).max(b[1] + b[3]) - y0]
                }));
            }
        }
        let r = region.ok_or_else(fail)?;
        check_area(r)?;
        let (w, h) = (r[2] as usize, r[3] as usize);
        let mut srcs = Vec::with_capacity(layers.len());
        for &id in &layers {
            let rgba = self.straight_plane(id, r)?;
            let alpha = rgba.chunks_exact(4).map(|c| c[3]).collect();
            srcs.push(Src { id, rgba, alpha });
        }
        let masks = if stack { stack_masks(&srcs, w, h) } else { panorama_masks(&srcs, w, h) };
        let (base, rest) = srcs.split_first_mut().expect("two layers");
        if seamless {
            for l in rest.iter_mut() {
                let overlap: Vec<f32> = base.alpha.iter().zip(&l.alpha).map(|(a, b)| if *a > 0.0 && *b > 0.0 { 1.0 } else { 0.0 }).collect();
                tone_match(&mut l.rgba, &base.rgba, &overlap);
            }
        }
        let kernel = gaussian_kernel(3.0);
        let fill = |data: &[f32], ch: usize, ox: i32, oy: i32, buf: &mut [f32]| {
            for p in 0..TILE_PIXELS {
                let (x, y) = (ox + (p % TILE) as i32 - r[0], oy + (p / TILE) as i32 - r[1]);
                if x >= 0 && y >= 0 && (x as usize) < w && (y as usize) < h {
                    let at = (y as usize * w + x as usize) * ch;
                    buf[p * ch..(p + 1) * ch].copy_from_slice(&data[at..at + ch]);
                }
            }
            true
        };
        for (i, l) in srcs.iter().enumerate() {
            if seamless && i > 0 {
                let t = self.render_tiles_with(r, None, true, |ox, oy, buf| fill(&l.rgba, 4, ox, oy, buf))?;
                *self.node_mut(l.id)?.pixel_tiles_mut()? = t;
            }
            let m = convolve(&masks[i], w, h, &kernel);
            let tiles = self.render_tiles_with(r, Some(0), true, |ox, oy, buf| fill(&m, 1, ox, oy, buf))?;
            self.node_mut(l.id)?.mask = Some(Mask { enabled: true, default: 0, tiles, linked: true });
        }
        Ok(())
    }

    /// File > Automate > Photomerge: Auto-Align of all pixel layers by `proj` (with the lens
    /// corrections), then, with `blend`, a seamless panorama Auto-Blend. Returns how many layers
    /// moved; without `blend` a merge that aligns nothing fails.
    pub fn photomerge(&mut self, proj: Projection, blend: bool, vignette: bool, distortion: bool) -> Result<u32, String> {
        self.check_idle()?;
        let layers = self.pixel_stack(None);
        if layers.len() < 2 {
            return Err("Photomerge needs at least two pixel layers.".into());
        }
        let n = self.align_layers(&layers, proj, vignette, distortion, 800)?;
        if n == 0 && !blend {
            return Err("No layer could be aligned.".into());
        }
        if blend {
            self.auto_blend(&layers, false, true)?;
        }
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A deterministic texture of overlapping gray rectangles, sampled at document pixel (x, y).
    fn texture(x: i32, y: i32) -> u8 {
        let mut v = 40u32;
        let mut s = 7u32;
        for _ in 0..60 {
            s = s.wrapping_mul(1_103_515_245).wrapping_add(12345);
            let (rx, ry) = ((s >> 8) % 300, (s >> 16) % 300);
            let (rw, rh, g) = (10 + (s >> 4) % 40, 10 + (s >> 12) % 40, (s >> 20) % 200);
            if (x as u32).wrapping_sub(rx) < rw && (y as u32).wrapping_sub(ry) < rh {
                v = (v + g) % 256;
            }
        }
        v as u8
    }

    // Fills layer `id` over [x0, x1) x [y0, y1) with `f(x, y)` as opaque RGB.
    fn paint(d: &mut Document, id: u32, rect: [i32; 4], f: impl Fn(i32, i32) -> [u8; 3]) {
        for ty in 0..d.tiles_y() {
            for tx in 0..d.tiles_x() {
                let mut buf = vec![0u8; TILE_BYTES_U8];
                for p in 0..TILE_PIXELS {
                    let (x, y) = ((tx as usize * TILE + p % TILE) as i32, (ty as usize * TILE + p / TILE) as i32);
                    if x >= rect[0] && x < rect[2] && y >= rect[1] && y < rect[3] {
                        let c = f(x, y);
                        buf[p * 4..p * 4 + 4].copy_from_slice(&[c[0], c[1], c[2], 255]);
                    }
                }
                d.set_tile_rgba8(id, tx, ty, &buf).unwrap();
            }
        }
    }

    fn px(d: &Document, id: u32, x: i32, y: i32) -> [f32; 4] {
        let t = d.node(id).unwrap().pixel_tiles().unwrap().get(x / TILE as i32, y / TILE as i32);
        t.map_or([0.0; 4], |t| t.px.rgba_f32(((y % TILE as i32) * TILE as i32 + x % TILE as i32) as usize))
    }

    fn mask(d: &Document, id: u32, x: i32, y: i32) -> f32 {
        let m = d.node(id).unwrap().mask.as_ref().expect("mask");
        m.tiles.get(x / TILE as i32, y / TILE as i32).map_or(m.default as f32, |t| t.px.mask_f32(((y % TILE as i32) * TILE as i32 + x % TILE as i32) as usize))
    }

    #[test]
    fn auto_align_moves_a_shifted_copy_back_onto_the_bottom_layer() {
        for reposition in [false, true] {
            let mut d = Document::new(256, 256, 8).unwrap();
            paint(&mut d, 1, [0, 0, 256, 256], |x, y| [texture(x, y); 3]);
            let top = d.add_layer("shifted", 1).unwrap();
            // The top layer shows the texture moved by (+7, -5).
            paint(&mut d, top, [20, 20, 230, 230], |x, y| [texture(x - 7, y + 5); 3]);
            assert_eq!(d.auto_align(&[top, 1], if reposition { Projection::Reposition } else { Projection::Auto }, false, false).unwrap(), 1);
            let mut off = 0;
            for (x, y) in [(60, 60), (100, 140), (150, 90), (190, 180)] {
                let (a, b) = (px(&d, 1, x, y)[0], px(&d, top, x, y)[0]);
                if (a - b).abs() > 2.0 / 255.0 {
                    off += 1;
                }
            }
            assert_eq!(off, 0, "reposition {reposition}: the aligned layer matches the bottom one");
            assert_eq!(d.layer_bounds(top).unwrap().map(|b| [b[0], b[1]]), Some([13, 25]));
        }
    }

    // The Background is the reference: it stays put and stays the Background, unless a lens
    // correction resamples it; then it becomes a normal layer, as its edges turn transparent.
    #[test]
    fn auto_align_takes_the_background_as_the_reference() {
        let build = || {
            let mut d = Document::new(256, 256, 8).unwrap();
            paint(&mut d, 1, [0, 0, 256, 256], |x, y| [texture(x, y); 3]);
            d.background_from_layer(1, [255, 255, 255]).unwrap();
            let top = d.add_layer("shifted", 1).unwrap();
            paint(&mut d, top, [20, 20, 230, 230], |x, y| [texture(x - 7, y + 5); 3]);
            (d, top)
        };
        let (mut d, top) = build();
        let before = px(&d, 1, 100, 100);
        assert_eq!(d.auto_align(&[1, top], Projection::Reposition, false, false).unwrap(), 1);
        assert_eq!(d.background_id(), Some(1));
        assert_eq!(px(&d, 1, 100, 100), before);
        assert!((px(&d, top, 100, 140)[0] - px(&d, 1, 100, 140)[0]).abs() < 3.0 / 255.0, "the layer moved onto the Background");
        let (mut d, top) = build();
        assert_eq!(d.auto_align(&[1, top], Projection::Reposition, true, false).unwrap(), 1);
        assert_eq!(d.background_id(), None);
        let n = d.node(1).unwrap();
        assert!(n.name == "Layer 0" && !n.locks.transparency && !n.locks.position);
        // A layer that has to move still refuses a position lock.
        let (mut d, top) = build();
        d.set_props(top, r#"{"locks":{"position":true}}"#).unwrap();
        assert_eq!(d.auto_align(&[1, top], Projection::Reposition, false, false).unwrap_err(), "layer position is locked");
    }

    #[test]
    fn auto_align_refuses_featureless_layers_and_single_layers() {
        let mut d = Document::new(64, 64, 8).unwrap();
        paint(&mut d, 1, [0, 0, 64, 64], |_, _| [128; 3]);
        let top = d.add_layer("flat", 1).unwrap();
        paint(&mut d, top, [0, 0, 64, 64], |_, _| [90; 3]);
        assert_eq!(d.auto_align(&[1, top], Projection::Auto, false, false).unwrap_err(), "No layer could be aligned.");
        assert_eq!(d.auto_align(&[1], Projection::Auto, false, false).unwrap_err(), "Select at least two pixel layers to align.");
    }

    #[test]
    fn auto_blend_panorama_splits_the_overlap_by_a_seam() {
        let mut d = Document::new(128, 64, 8).unwrap();
        paint(&mut d, 1, [0, 0, 80, 64], |_, _| [255, 0, 0]);
        let top = d.add_layer("right", 1).unwrap();
        paint(&mut d, top, [48, 0, 128, 64], |_, _| [0, 0, 255]);
        d.auto_blend(&[1, top], false, false).unwrap();
        assert!(mask(&d, 1, 10, 30) > 0.99 && mask(&d, top, 120, 30) > 0.99);
        assert!(mask(&d, 1, 120, 30) < 0.01, "the bottom mask hides its empty side");
        // In the overlap the masks split the pixels between the layers.
        let (a, b) = (mask(&d, 1, 50, 30), mask(&d, top, 50, 30));
        assert!(a > 0.9 && b < 0.1 || a < 0.1 && b > 0.9, "{a} {b}");
        let (a, b) = (mask(&d, 1, 77, 30), mask(&d, top, 77, 30));
        assert!(a < 0.1 && b > 0.9, "{a} {b}: the right edge of the overlap goes to the right layer");
        assert!(d.auto_blend(&[1], false, false).is_err());
    }

    #[test]
    fn auto_blend_stack_keeps_the_sharpest_layer_per_pixel_and_seamless_matches_tones() {
        let mut d = Document::new(64, 32, 8).unwrap();
        let checker = |x: i32, y: i32| if (x / 2 + y / 2) % 2 == 0 { [250; 3] } else { [10; 3] };
        paint(&mut d, 1, [0, 0, 64, 32], move |x, y| if x < 32 { checker(x, y) } else { [128; 3] });
        let top = d.add_layer("b", 1).unwrap();
        paint(&mut d, top, [0, 0, 64, 32], move |x, y| if x >= 32 { checker(x, y) } else { [128; 3] });
        d.auto_blend(&[1, top], true, false).unwrap();
        assert!(mask(&d, 1, 8, 16) > 0.99 && mask(&d, top, 8, 16) < 0.01);
        assert!(mask(&d, top, 56, 16) > 0.99 && mask(&d, 1, 56, 16) < 0.01);

        let mut d = Document::new(64, 32, 8).unwrap();
        paint(&mut d, 1, [0, 0, 64, 32], |x, _| [(x * 4) as u8; 3]);
        let top = d.add_layer("dark", 1).unwrap();
        paint(&mut d, top, [16, 0, 64, 32], |x, _| [(x * 2) as u8; 3]);
        d.auto_blend(&[1, top], false, true).unwrap();
        for x in [20, 40, 60] {
            let (a, b) = (px(&d, 1, x, 5)[0], px(&d, top, x, 5)[0]);
            assert!((a - b).abs() < 2.0 / 255.0, "x {x}: {a} vs {b}");
        }
    }

    #[test]
    fn photomerge_aligns_and_blends_every_pixel_layer() {
        let mut d = Document::new(256, 256, 8).unwrap();
        paint(&mut d, 1, [0, 0, 160, 256], |x, y| [texture(x, y); 3]);
        let top = d.add_layer("right", 1).unwrap();
        paint(&mut d, top, [90, 0, 256, 256], |x, y| [texture(x - 4, y - 3); 3]);
        assert_eq!(d.photomerge(Projection::Auto, true, false, false).unwrap(), 1);
        assert!(d.node(1).unwrap().mask.is_some() && d.node(top).unwrap().mask.is_some());
        let (a, b) = (px(&d, 1, 130, 120)[0], px(&d, top, 130, 120)[0]);
        assert!((a - b).abs() < 3.0 / 255.0, "{a} vs {b}");
        let mut one = Document::new(32, 32, 8).unwrap();
        assert_eq!(one.photomerge(Projection::Auto, true, false, false).unwrap_err(), "Photomerge needs at least two pixel layers.");
    }

    #[test]
    fn hdr_merge_weights_each_exposure_by_its_hat_and_stops() {
        let mut dark = Document::new(300, 20, 8).unwrap();
        paint(&mut dark, 1, [0, 0, 300, 20], |_, _| [64; 3]);
        let mut bright = Document::new(300, 20, 8).unwrap();
        paint(&mut bright, 1, [0, 0, 300, 20], |_, _| [128; 3]);
        let mut acc = HdrAcc::new(300, 20).unwrap();
        for tx in 0..2 {
            acc.add(&dark, tx, 0, 0.0).unwrap();
            acc.add(&bright, tx, 0, 1.0).unwrap();
            acc.write(tx, 0);
        }
        let (v0, v1) = (64.0 / 255.0f64, 128.0 / 255.0f64);
        let hat = |v: f64| 1.0 - (2.0 * v - 1.0).abs();
        let want = (hat(v0) * v0 + hat(v1) * v1 * 0.5) / (hat(v0) + hat(v1));
        let d = &acc.doc;
        assert_eq!((d.depth, d.nodes[0].name.as_str()), (32, "HDR"));
        for x in [5, 290] {
            let p = px(d, 1, x, 10);
            assert!((p[0] as f64 - want).abs() < 1e-5 && p[3] == 1.0, "{p:?}");
        }
        assert_eq!(px(d, 1, 300, 10)[3], 0.0, "off-canvas pixels stay empty");
        let small = Document::new(10, 10, 8).unwrap();
        assert!(acc.add(&small, 0, 0, 0.0).is_err());
    }

    // Mean absolute red difference of layers `a` and `b` where both are opaque (every 3rd pixel of `r`).
    fn mean_diff(d: &Document, a: u32, b: u32, r: [i32; 4]) -> f32 {
        let (mut sum, mut n) = (0f32, 0);
        for y in (r[1]..r[3]).step_by(3) {
            for x in (r[0]..r[2]).step_by(3) {
                let (p, q) = (px(d, a, x, y), px(d, b, x, y));
                if p[3] > 0.999 && q[3] > 0.999 {
                    (sum, n) = (sum + (p[0] - q[0]).abs(), n + 1);
                }
            }
        }
        assert!(n > 200, "{n} overlap samples");
        sum / n as f32
    }

    // A camera turned by `yaw` (focal 200 px, 240 x 180 px) looking at the texture on a cylinder or sphere.
    fn curved_view(spherical: bool, yaw: f64) -> impl Fn(i32, i32) -> [u8; 3] {
        move |x, y| {
            let (dx, dy, f) = (x as f64 - 119.5, y as f64 - 89.5, 200.0);
            let (rx, rz) = (dx * yaw.cos() + f * yaw.sin(), -dx * yaw.sin() + f * yaw.cos());
            let v = if spherical { dy.atan2(rx.hypot(rz)) } else { dy / rx.hypot(rz) };
            [texture((f * rx.atan2(rz) + 110.0).round() as i32, (f * v + 100.0).round() as i32); 3]
        }
    }

    #[test]
    fn cylindrical_and_spherical_estimate_the_focal_length_and_align_a_turned_camera() {
        for (proj, spherical) in [(Projection::Cylindrical, false), (Projection::Spherical, true)] {
            let mut d = Document::new(240, 180, 8).unwrap();
            paint(&mut d, 1, [0, 0, 240, 180], curved_view(spherical, 0.0));
            let top = d.add_layer("turned", 1).unwrap();
            paint(&mut d, top, [0, 0, 240, 180], curved_view(spherical, 0.3));
            let (rl, fits) = d.align_fits(&[1, top], proj, false, 400).unwrap().unwrap();
            assert!((rl.f - 200.0).abs() < 16.0, "{proj:?}: focal {}", rl.f);
            let m = fits[0].1;
            assert!((m[2] - 60.0).abs() < 2.0 && m[5].abs() < 2.0, "{proj:?}: shift {m:?}");
            assert_eq!(d.auto_align(&[1, top], proj, false, false).unwrap(), 1);
            let e = mean_diff(&d, 1, top, [60, 10, 230, 170]);
            assert!(e < 0.05, "{proj:?}: the turned layer lies on the bottom one ({e})");
        }
    }

    #[test]
    fn collage_fits_a_similarity_and_aligns_a_rotated_scaled_copy() {
        let (ang, sc, tx, ty) = (6f64.to_radians(), 1.08, 5.0, -3.0);
        let sim = move |x: f64, y: f64| {
            let (dx, dy) = (x - 128.0, y - 128.0);
            (128.0 + sc * (ang.cos() * dx - ang.sin() * dy) + tx, 128.0 + sc * (ang.sin() * dx + ang.cos() * dy) + ty)
        };
        let mut d = Document::new(256, 256, 8).unwrap();
        paint(&mut d, 1, [0, 0, 256, 256], |x, y| [texture(x, y); 3]);
        let top = d.add_layer("turned", 1).unwrap();
        paint(&mut d, top, [30, 30, 226, 226], move |x, y| {
            let (u, v) = sim(x as f64, y as f64);
            [texture(u.round() as i32, v.round() as i32); 3]
        });
        let (_, fits) = d.align_fits(&[1, top], Projection::Collage, false, 400).unwrap().unwrap();
        let m = fits[0].1;
        let (a, b) = (sc * ang.cos(), sc * ang.sin());
        assert!((m[0] - a).abs() < 0.01 && (m[3] - b).abs() < 0.01, "{m:?}");
        assert!(m[0] == m[4] && m[1] == -m[3] && m[6] == 0.0 && m[7] == 0.0, "a similarity: {m:?}");
        let (cx, cy) = map(&m, (128.0, 128.0));
        assert!((cx - 133.0).abs() < 1.5 && (cy - 125.0).abs() < 1.5, "{cx} {cy}");
        assert_eq!(d.auto_align(&[1, top], Projection::Collage, false, false).unwrap(), 1);
        let e = mean_diff(&d, 1, top, [60, 60, 200, 200]);
        assert!(e < 0.05, "aligned copy differs by {e}");
    }

    #[test]
    fn geometric_distortion_is_estimated_with_the_alignment_and_undone() {
        let k0 = -0.15;
        let lens = Lens::of([0, 0, 256, 256], k0, 1.0, Projection::Auto);
        // Two barrel-distorted views of the texture, the second moved by (40, 25).
        let view = move |ox: f64, oy: f64| {
            move |x: i32, y: i32| {
                let (u, v) = lens.undistort((x as f64, y as f64));
                [texture((u + ox).round() as i32, (v + oy).round() as i32); 3]
            }
        };
        let mut d = Document::new(256, 256, 8).unwrap();
        paint(&mut d, 1, [0, 0, 256, 256], view(20.0, 30.0));
        let top = d.add_layer("moved", 1).unwrap();
        paint(&mut d, top, [0, 0, 256, 256], view(60.0, 55.0));
        let (rl, _) = d.align_fits(&[1, top], Projection::Auto, true, 400).unwrap().unwrap();
        assert!((rl.k - k0).abs() < 0.02, "k {}", rl.k);
        let mut plain = d.clone();
        assert_eq!(d.auto_align(&[1, top], Projection::Reposition, false, true).unwrap(), 1);
        assert_eq!(plain.auto_align(&[1, top], Projection::Reposition, false, false).unwrap(), 1);
        let (e, e0) = (mean_diff(&d, 1, top, [30, 30, 200, 200]), mean_diff(&plain, 1, top, [30, 30, 200, 200]));
        assert!(e < 0.04 && e < e0 * 0.6, "corrected {e}, shift only {e0}");
    }

    #[test]
    fn vignette_removal_divides_out_the_radial_falloff_of_every_layer() {
        let scene = |x: i32, y: i32| (60.0 + 0.6 * texture(x, y) as f64) / 255.0;
        let vig = |r: [i32; 4], x: i32, y: i32| {
            let l = Lens::of([r[0], r[1], r[2] - r[0], r[3] - r[1]], 0.0, 1.0, Projection::Auto);
            1.0 - 0.3 * ((x as f64 - l.c.0).hypot(y as f64 - l.c.1) / l.rho).powi(2)
        };
        let (ra, rb) = ([0, 0, 200, 200], [120, 0, 320, 200]);
        let mut d = Document::new(320, 200, 8).unwrap();
        paint(&mut d, 1, ra, move |x, y| [(scene(x, y) * vig(ra, x, y) * 255.0).round() as u8; 3]);
        let top = d.add_layer("right", 1).unwrap();
        paint(&mut d, top, rb, move |x, y| [(scene(x - 7, y + 4) * vig(rb, x, y) * 255.0).round() as u8; 3]);
        assert!((px(&d, 1, 3, 3)[0] as f64 - scene(3, 3)).abs() > 0.05, "the corners start dark");
        assert_eq!(d.auto_align(&[1, top], Projection::Reposition, true, false).unwrap(), 1);
        for (id, x, y) in [(1, 3, 3), (1, 190, 195), (1, 100, 100), (1, 5, 150), (top, 300, 150), (top, 120, 10), (top, 200, 100), (top, 305, 190)] {
            let v = px(&d, id, x, y)[0] as f64;
            assert!((v - scene(x, y)).abs() < 0.025, "layer {id} at ({x}, {y}): {v} vs {}", scene(x, y));
        }
    }

    // A 256 x 4 px 32-bit radiance ramp from 2^-4 to 2^12, toned by `params` to 8 bits; the red row.
    fn tone_ramp(params: &str) -> Vec<f32> {
        let mut d = Document::new(256, 4, 32).unwrap();
        let mut buf = vec![0f32; TILE_PIXELS * 4];
        for p in 0..TILE_PIXELS {
            let v = 2f32.powf((p % TILE) as f32 / 16.0 - 4.0);
            buf[p * 4..p * 4 + 4].copy_from_slice(&[v, v, v, 1.0]);
        }
        let tile = Tile { id: d.alloc_tile_id(), px: Arc::new(Pixels::from_straight(32, &buf)) };
        if let Kind::Pixel(t) = &mut d.nodes[0].kind {
            t.put(0, 0, Some(tile));
        }
        d.tone_layer(1, &format!(r#"{{"kind":"hdr_toning","params":{{"radius":16,"strength":0.5,"detail":30,"shadow":0,"highlight":0,"exposure":0,"gamma":1,"vibrance":0,"saturation":0,{params}}}}}"#)).unwrap();
        d.convert_depth(8).unwrap();
        (0..256).map(|x| px(&d, 1, x, 2)[0]).collect()
    }

    #[test]
    fn merge_to_hdr_tone_mapping_maps_a_radiance_ramp_into_range_in_order() {
        for method in ["local_adaptation", "equalize_histogram", "exposure_gamma", "highlight_compression"] {
            let row = tone_ramp(&format!(r#""method":"{method}""#));
            assert!(row.iter().all(|v| (0.0..=1.0).contains(v)), "{method}");
            assert!(row[24..232].windows(2).all(|w| w[1] >= w[0] - 2.0 / 255.0), "{method}: brighter radiance stays brighter");
            assert!(row[232] - row[24] > 0.4, "{method}: spread {} .. {}", row[24], row[232]);
        }
        let plain = tone_ramp(r#""method":"local_adaptation""#);
        assert_eq!(tone_ramp(r#""method":"local_adaptation","curve":[[0,0],[255,255]]"#), plain, "a straight curve changes nothing");
        let inverted = tone_ramp(r#""method":"local_adaptation","curve":[[0,255],[255,0]]"#);
        for x in [40, 128, 220] {
            assert!((inverted[x] - (1.0 - plain[x])).abs() < 3.0 / 255.0, "x {x}: {} vs {}", inverted[x], plain[x]);
        }
        let mut d = Document::new(8, 8, 32).unwrap();
        assert!(d.tone_layer(1, r#"{"kind":"hdr_toning","params":{"method":"local_adaptation","radius":16,"strength":0.5,"detail":30,"shadow":0,"highlight":0,"exposure":0,"gamma":1,"vibrance":0,"saturation":0,"curve":[[0,0]]}}"#).is_err());
    }
}
