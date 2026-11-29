//! X-Trans demosaic after Markesteijn's single pass: green interpolated along four directions and held
//! within the neighbouring greens, red and blue from color differences to that green, and per pixel the
//! average of the directions whose CIELab result is the most homogeneous.

use super::Cfa;

// Output tile size, and the margin each tile computes around it (the stages reach 9 px in total).
const TS: usize = 256;
const M: usize = 10;
const DIRS: [(isize, isize); 4] = [(0, 1), (1, 0), (1, 1), (1, -1)];

/// What a pattern position needs, as (dy, dx) steps: its greens (3x3, else 5x5), its red and blue
/// neighbours (3x3, else 5x5), and per direction the nearest greens ahead and behind (up to 3 px) and
/// the nearest pair of its own color on both sides.
struct Site {
    greens: Vec<(isize, isize)>,
    others: [Vec<(isize, isize)>; 3],
    dirs: [(Option<isize>, Option<isize>, Option<isize>); 4],
}

fn sites(cfa: &Cfa) -> Vec<Site> {
    let at = |y: isize, x: isize| cfa.at(y.rem_euclid(6) as usize, x.rem_euclid(6) as usize);
    let near = |y: isize, x: isize, c: usize| -> Vec<(isize, isize)> {
        for rad in 1..=2isize {
            let v: Vec<_> = (-rad..=rad).flat_map(|dy| (-rad..=rad).map(move |dx| (dy, dx))).filter(|&(dy, dx)| (dy, dx) != (0, 0) && at(y + dy, x + dx) == c).collect();
            if !v.is_empty() {
                return v;
            }
        }
        Vec::new()
    };
    (0..36)
        .map(|i| {
            let (y, x) = ((i / 6) as isize, (i % 6) as isize);
            let own = at(y, x);
            let dirs = DIRS.map(|(dy, dx)| {
                let find = |s: isize| (1..=3).find(|k| at(y + dy * s * k, x + dx * s * k) == 1);
                let same = (1..=3).find(|k| at(y + dy * k, x + dx * k) == own && at(y - dy * k, x - dx * k) == own);
                (find(1), find(-1), same)
            });
            Site { greens: near(y, x, 1), others: [near(y, x, 0), Vec::new(), near(y, x, 2)], dirs }
        })
        .collect()
}

/// Camera RGB (unbalanced, like `v`), 3 floats per pixel, of the 6x6-pattern mosaic `v` (`w` x `h`);
/// `wb` balances the channels while interpolating.
pub(in crate::raw) fn demosaic(v: &[f32], w: usize, h: usize, cfa: &Cfa, wb: [f32; 3]) -> Vec<f32> {
    let mut out = vec![0f32; w * h * 3];
    demosaic_into(v, w, h, cfa, wb, 0, h, &mut out);
    out
}

/// Whether a `w` x `h` mosaic holds a whole pattern period both ways, which `fold` needs to keep the
/// pattern positions of the samples it moves in from beyond the edges.
pub(in crate::raw) fn fits(w: usize, h: usize) -> bool {
    w >= 6 && h >= 6
}

/// Bands of output rows start on multiples of this and end on one or at the image end.
pub(in crate::raw) const BAND: usize = TS;

/// The mosaic rows `r0..r1` that output rows `y0..y1` read: those rows and the tile margin, within the
/// image (`fold` maps the rows beyond the edges into this range).
pub(in crate::raw) fn band_rows(h: usize, y0: usize, y1: usize) -> (usize, usize) {
    (y0.saturating_sub(M), (y1 + M).min(h))
}

/// `demosaic` of output rows `y0..y1` (on `BAND` boundaries) into `out` (those rows), from `rows`, the
/// mosaic rows `band_rows(h, y0, y1)`; bit-identical to the same rows of the whole image.
#[allow(clippy::too_many_arguments)]
pub(in crate::raw) fn demosaic_into(rows: &[f32], w: usize, h: usize, cfa: &Cfa, wb: [f32; 3], y0: usize, y1: usize, out: &mut [f32]) {
    let sites = sites(cfa);
    let mut sc = Scratch::default();
    let src = Src { v: rows, y_off: band_rows(h, y0, y1).0, w, h, cfa, wb, sites: &sites };
    for ty in (y0..y1).step_by(TS) {
        for tx in (0..w).step_by(TS) {
            tile(&src, &mut sc, tx, ty, y0, out);
        }
    }
}

struct Src<'a> {
    // Mosaic rows from `y_off` on.
    v: &'a [f32],
    y_off: usize,
    w: usize,
    h: usize,
    cfa: &'a Cfa,
    wb: [f32; 3],
    sites: &'a [Site],
}

// Per tile, buffers of the region; per pixel the four directions side by side (colors channel first).
#[derive(Default)]
struct Scratch {
    cols: Vec<(usize, usize)>,
    bal: Vec<f32>,
    pos: Vec<u8>,
    green: Vec<[f32; 4]>,
    rgb: Vec<[[f32; 4]; 3]>,
    lab: Vec<[[f32; 4]; 3]>,
    drv: Vec<[f32; 4]>,
    homo: Vec<[u8; 4]>,
    rows: Vec<[u16; 4]>,
    col: Vec<[u16; 4]>,
    hm: Vec<[u16; 4]>,
}

// A coordinate outside 0..len moved by whole pattern periods to the nearest same-color one inside.
fn fold(c: isize, len: usize) -> usize {
    let len = len as isize;
    let c = if c < 0 { c + 6 * ((-c + 5) / 6) } else if c >= len { c - 6 * ((c - len) / 6 + 1) } else { c };
    c.clamp(0, len - 1) as usize
}

// CIELab f(t) for t >= 0; the cube root from a bit-level estimate (under 4 % off) and one Halley step
// (cubic convergence: about 1e-4 off), enough to rank homogeneity.
fn lab_f(t: f32) -> f32 {
    let y = f32::from_bits(t.to_bits() / 3 + 709_921_077);
    let y3 = y * y * y;
    let y = y * (y3 + 2.0 * t) / (2.0 * y3 + t);
    if t > 0.008856 { y } else { 7.787 * t + 16.0 / 116.0 }
}

fn add4(a: [u16; 4], b: [u16; 4]) -> [u16; 4] {
    std::array::from_fn(|d| a[d] + b[d])
}

fn sub4(a: [u16; 4], b: [u16; 4]) -> [u16; 4] {
    std::array::from_fn(|d| a[d] - b[d])
}

// Not inlined: wasm engines optimize a function between calls, so one call per tile lets the later
// tiles run optimized code.
#[inline(never)]
// `out` holds the output rows from `y0` on.
fn tile(s: &Src, sc: &mut Scratch, tx: usize, ty: usize, y0: usize, out: &mut [f32]) {
    // Region: the tile plus margin, virtual beyond the image edges.
    let (ox, oy) = (tx as isize - M as isize, ty as isize - M as isize);
    let (rw, rh) = (TS.min(s.w - tx) + 2 * M, TS.min(s.h - ty) + 2 * M);
    let n = rw * rh;
    let wi = rw as isize;
    sc.cols.clear();
    sc.cols.extend((0..rw).map(|x| (fold(ox + x as isize, s.w), (ox + x as isize).rem_euclid(6) as usize)));
    let gain: [f32; 36] = std::array::from_fn(|p| s.wb[s.cfa.at(p / 6, p % 6)]);
    sc.bal.resize(n, 0.0);
    sc.pos.resize(n, 0);
    for y in 0..rh {
        let (row, py) = (&s.v[(fold(oy + y as isize, s.h) - s.y_off) * s.w..][..s.w], (oy + y as isize).rem_euclid(6) as usize * 6);
        for (x, &(ix, px)) in sc.cols.iter().enumerate() {
            sc.pos[y * rw + x] = (py + px) as u8;
            sc.bal[y * rw + x] = row[ix] * gain[py + px];
        }
    }
    let color = |p: u8| s.cfa.at(usize::from(p / 6), usize::from(p % 6));
    // The site steps as region offsets.
    let lin = |v: &Vec<(isize, isize)>| v.iter().map(|(dy, dx)| dy * wi + dx).collect::<Vec<_>>();
    let near: Vec<(Vec<isize>, [Vec<isize>; 3])> = s.sites.iter().map(|t| (lin(&t.greens), [lin(&t.others[0]), Vec::new(), lin(&t.others[2])])).collect();
    let step = DIRS.map(|(dy, dx)| dy * wi + dx);
    // Each stage runs on the interior (pad px in) that keeps every neighbour read inside the region.

    // Green along each direction: linear between the nearest greens on both sides plus the curvature of
    // the pixel's own color, held within the greens around it.
    let (bal, pos) = (&sc.bal, &sc.pos);
    sc.green.resize(n, [0.0; 4]);
    for y in 3..rh - 3 {
        for i in y * rw + 3..y * rw + rw - 3 {
            let (site, greens) = (&s.sites[usize::from(pos[i])], &near[usize::from(pos[i])].0);
            let b = bal[i];
            if color(pos[i]) == 1 {
                sc.green[i] = [b; 4];
                continue;
            }
            let (mut lo, mut hi, mut sum) = (f32::MAX, f32::MIN, 0f32);
            for &o in greens {
                let v = bal[(i as isize + o) as usize];
                (lo, hi, sum) = (lo.min(v), hi.max(v), sum + v);
            }
            let mean = sum / greens.len().max(1) as f32;
            for d in 0..4 {
                let at = |k: isize| bal[(i as isize + k * step[d]) as usize];
                let (kf, kb, same) = site.dirs[d];
                let est = match (kf, kb) {
                    (Some(f), Some(r)) => {
                        let (ff, rf) = (f as f32, r as f32);
                        let curve = same.map_or(0.0, |k| (2.0 * b - at(k) - at(-k)) * ff * rf / (2.0 * (k * k) as f32));
                        (at(f) * rf + at(-r) * ff) / (ff + rf) + curve
                    }
                    (Some(f), None) => at(f),
                    (None, Some(r)) => at(-r),
                    (None, None) => mean,
                };
                sc.green[i][d] = if greens.is_empty() { est } else { est.clamp(lo, hi) };
            }
        }
    }

    // Red and blue per direction from the mean color difference of the nearest pixels of that color.
    sc.rgb.resize(n, [[0.0; 4]; 3]);
    let green = &sc.green;
    for y in 5..rh - 5 {
        for i in y * rw + 5..y * rw + rw - 5 {
            let others = &near[usize::from(pos[i])].1;
            let own = color(pos[i]);
            let gi = green[i];
            let mut px = [gi; 3];
            px[own] = [bal[i]; 4];
            for c in [0, 2] {
                if c == own {
                    continue;
                }
                let (mut b, mut g) = (0f32, [0f32; 4]);
                for &o in &others[c] {
                    let q = (i as isize + o) as usize;
                    b += bal[q];
                    let gq = green[q];
                    (0..4).for_each(|d| g[d] += gq[d]);
                }
                let k = 1.0 / others[c].len().max(1) as f32;
                px[c] = std::array::from_fn(|d| (gi[d] + (b - g[d]) * k).max(0.0));
            }
            sc.rgb[i] = px;
        }
    }

    // Second differences of CIELab along each direction.
    sc.lab.resize(n, [[0.0; 4]; 3]);
    for y in 5..rh - 5 {
        for i in y * rw + 5..y * rw + rw - 5 {
            let [r, g, b] = sc.rgb[i];
            // Linear sRGB to XYZ relative to D65 white.
            let xyz = |k: [f32; 3], s: f32| -> [f32; 4] { std::array::from_fn(|d| lab_f(((k[0] * r[d] + k[1] * g[d] + k[2] * b[d]) * s).max(0.0))) };
            let fx = xyz([0.4124564, 0.3575761, 0.1804375], 1.0 / 0.95047);
            let fy = xyz([0.2126729, 0.7151522, 0.0721750], 1.0);
            let fz = xyz([0.0193339, 0.1191920, 0.9503041], 1.0 / 1.08883);
            sc.lab[i] = [std::array::from_fn(|d| 116.0 * fy[d] - 16.0), std::array::from_fn(|d| 500.0 * (fx[d] - fy[d])), std::array::from_fn(|d| 200.0 * (fy[d] - fz[d]))];
        }
    }
    let lab = &sc.lab;
    sc.drv.resize(n, [0.0; 4]);
    for y in 6..rh - 6 {
        for i in y * rw + 6..y * rw + rw - 6 {
            sc.drv[i] = std::array::from_fn(|d| {
                let (l, a, b) = (&lab[i], &lab[(i as isize + step[d]) as usize], &lab[(i as isize - step[d]) as usize]);
                (0..3).map(|c| (2.0 * l[c][d] - a[c][d] - b[c][d]).powi(2)).sum()
            });
        }
    }

    // Homogeneity: per direction, the 3x3 neighbours within 8 times the smallest derivative at the pixel,
    // summed over 5x5 (sliding 5-wide row sums 7 px in, then 5-high column sums 9 px in).
    sc.homo.resize(n, [0; 4]);
    for y in 7..rh - 7 {
        for i in y * rw + 7..y * rw + rw - 7 {
            let v = sc.drv[i];
            let tr = 8.0 * v[0].min(v[1]).min(v[2]).min(v[3]);
            let mut cnt = [0u8; 4];
            for o in [i - rw - 1, i - 1, i + rw - 1] {
                let row: &[[f32; 4]; 3] = sc.drv[o..o + 3].try_into().unwrap();
                for q in row {
                    (0..4).for_each(|d| cnt[d] += u8::from(q[d] <= tr));
                }
            }
            sc.homo[i] = cnt;
        }
    }
    let wide = |h: [u8; 4]| h.map(u16::from);
    sc.rows.resize(n, [0; 4]);
    for y in 7..rh - 7 {
        let (r, homo) = (y * rw, &sc.homo);
        let mut acc = (5..10).fold([0u16; 4], |a, x| add4(a, wide(homo[r + x])));
        for x in 7..rw - 7 {
            sc.rows[r + x] = acc;
            acc = sub4(add4(acc, wide(homo[r + x + 3])), wide(homo[r + x - 2]));
        }
    }
    let (rows, col, hm) = (&sc.rows, &mut sc.col, &mut sc.hm);
    col.resize(rw, [0; 4]);
    hm.resize(n, [0; 4]);
    for x in 9..rw - 9 {
        col[x] = (7..12).fold([0u16; 4], |a, y| add4(a, rows[y * rw + x]));
    }
    for y in 9..rh - 9 {
        hm[y * rw + 9..y * rw + rw - 9].copy_from_slice(&col[9..rw - 9]);
        if y + 1 < rh - 9 {
            for x in 9..rw - 9 {
                col[x] = sub4(add4(col[x], rows[(y + 3) * rw + x]), rows[(y - 2) * rw + x]);
            }
        }
    }

    // Per pixel the mean of the directions within 1/8 of the most homogeneous one.
    let unbal = s.wb.map(|g| 1.0 / g);
    for y in M..rh - M {
        let o = ((ty + y - M - y0) * s.w + tx) * 3;
        let dst = &mut out[o..o + (rw - 2 * M) * 3];
        for (x, px) in dst.chunks_exact_mut(3).enumerate() {
            let i = y * rw + x + M;
            let hm = sc.hm[i];
            let top = hm[0].max(hm[1]).max(hm[2]).max(hm[3]);
            let keep = top - top / 8;
            let sel: [f32; 4] = hm.map(|v| if v >= keep { 1.0 } else { 0.0 });
            let k = 1.0 / (sel[0] + sel[1] + sel[2] + sel[3]);
            let rgb = &sc.rgb[i];
            for c in 0..3 {
                px[c] = (sel[0] * rgb[c][0] + sel[1] * rgb[c][1] + sel[2] * rgb[c][2] + sel[3] * rgb[c][3]) * k * unbal[c];
            }
        }
    }
}
