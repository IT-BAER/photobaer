//! Lens Correction profiles (lensfun calibration models, imported by the user) and the Adaptive Wide
//! Angle constraint warp. app/src/filters/lensProfiles.ts and awa.ts mirror this math.

use serde_json::{json, Value};

pub const PROFILE_MODELS: [&str; 4] = ["none", "ptlens", "poly3", "poly5"];
pub const DIRS: [&str; 3] = ["free", "horizontal", "vertical"];

pub fn default_profile() -> Value {
    json!({ "name": "", "model": "none", "k": [0.0, 0.0, 0.0], "tca": [1.0, 0.0, 0.0, 1.0, 0.0, 0.0], "vig": [0.0, 0.0, 0.0], "geometric": true, "chromatic": true, "vignette": true })
}

fn nums(v: Option<&Value>, n: usize) -> Option<Vec<f64>> {
    let a = v?.as_array().filter(|a| a.len() == n)?;
    a.iter().map(|x| x.as_f64().filter(|x| x.is_finite() && x.abs() <= 100.0)).collect()
}

/// A profile `{ name, model, k[3], tca[6], vig[3], geometric, chromatic, vignette }`: distortion
/// coefficients, TCA (vr, cr, br, vb, cb, bb) and pa vignetting at the document's focal length.
pub fn check_profile(v: &Value) -> Result<Value, String> {
    let bad = || "must be a lens profile { name, model, k[3], tca[6], vig[3], geometric, chromatic, vignette }".to_string();
    let o = v.as_object().filter(|o| o.len() == 8).ok_or_else(bad)?;
    let name = o.get("name").and_then(Value::as_str).filter(|s| s.chars().count() <= 256).ok_or_else(bad)?;
    let model = o.get("model").and_then(Value::as_str).filter(|m| PROFILE_MODELS.contains(m)).ok_or_else(bad)?;
    let (k, tca, vig) = (nums(o.get("k"), 3).ok_or_else(bad)?, nums(o.get("tca"), 6).ok_or_else(bad)?, nums(o.get("vig"), 3).ok_or_else(bad)?);
    let flag = |key: &str| o.get(key).and_then(Value::as_bool).ok_or_else(bad);
    Ok(json!({ "name": name, "model": model, "k": k, "tca": tca, "vig": vig, "geometric": flag("geometric")?, "chromatic": flag("chromatic")?, "vignette": flag("vignette")? }))
}

/// A checked profile with its unticked parts turned off.
pub struct Profile {
    model: usize,
    k: [f64; 3],
    tca: [f64; 6],
    vig: [f64; 3],
}

impl Profile {
    pub fn read(v: Option<&Value>) -> Profile {
        let on = |k: &str| v.and_then(|v| v.get(k)).and_then(Value::as_bool).unwrap_or(false);
        let arr = |k: &str, n: usize| nums(v.and_then(|v| v.get(k)), n);
        let model = v.and_then(|v| v.get("model")).and_then(Value::as_str).and_then(|m| PROFILE_MODELS.iter().position(|x| *x == m)).unwrap_or(0);
        let k = arr("k", 3).filter(|_| on("geometric")).map_or([0.0; 3], |a| [a[0], a[1], a[2]]);
        let tca = arr("tca", 6).filter(|_| on("chromatic")).map_or([1.0, 0.0, 0.0, 1.0, 0.0, 0.0], |a| std::array::from_fn(|i| a[i]));
        let vig = arr("vig", 3).filter(|_| on("vignette")).map_or([0.0; 3], |a| [a[0], a[1], a[2]]);
        Profile { model: if on("geometric") { model } else { 0 }, k, tca, vig }
    }

    pub fn active(&self) -> bool {
        self.model != 0 || self.tca != [1.0, 0.0, 0.0, 1.0, 0.0, 0.0] || self.vig != [0.0; 3]
    }

    /// Distorted over undistorted radius at `r` (1 = half the short image side).
    pub fn distort(&self, r: f64) -> f64 {
        let [a, b, c] = self.k;
        match self.model {
            1 => a * r * r * r + b * r * r + c * r + 1.0 - a - b - c,
            2 => 1.0 - a + a * r * r,
            3 => 1.0 + a * r * r + b * r * r * r * r,
            _ => 1.0,
        }
    }

    /// The red (`c` 0) or blue (`c` 2) radius scale at distorted radius `r`; green is the reference.
    pub fn tca(&self, c: usize, r: f64) -> f64 {
        let t = match c {
            0 => &self.tca[..3],
            2 => &self.tca[3..],
            _ => return 1.0,
        };
        t[0] + t[1] * r + t[2] * r * r
    }

    /// The gain that undoes pa vignetting at `r` (1 = half the image diagonal).
    pub fn vignette_gain(&self, r: f64) -> f64 {
        let e = r * r;
        1.0 / (1.0 + self.vig[0] * e + self.vig[1] * e * e + self.vig[2] * e * e * e).max(0.05)
    }
}

/// An Adaptive Wide Angle constraint: endpoints `a`, `b` and the arc point `m` as fractions of the
/// layer bounds (source image), `dir` 0 free, 1 horizontal, 2 vertical.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Constraint {
    pub a: (f64, f64),
    pub m: (f64, f64),
    pub b: (f64, f64),
    pub dir: usize,
}

fn unit(o: &Value) -> Option<(f64, f64)> {
    let c = |k: &str| o.get(k)?.as_f64().filter(|n| (0.0..=1.0).contains(n));
    Some((c("x")?, c("y")?)).filter(|_| o.as_object().is_some_and(|o| o.len() == 2))
}

fn constraint(o: &Value) -> Option<Constraint> {
    let o2 = o.as_object().filter(|o| o.len() == 4)?;
    let dir = DIRS.iter().position(|d| Some(*d) == o2.get("dir").and_then(Value::as_str))?;
    Some(Constraint { a: unit(o2.get("a")?)?, m: unit(o2.get("m")?)?, b: unit(o2.get("b")?)?, dir })
}

pub fn check_constraints(v: &Value) -> Result<Value, String> {
    let list: Option<Vec<Constraint>> = v.as_array().filter(|a| a.len() <= 64).and_then(|a| a.iter().map(constraint).collect());
    let list = list.ok_or("must be at most 64 constraints { a, m, b, dir } with points { x, y } in 0..=1 and dir free, horizontal or vertical")?;
    let pt = |p: (f64, f64)| json!({ "x": p.0, "y": p.1 });
    Ok(Value::Array(list.iter().map(|c| json!({ "a": pt(c.a), "m": pt(c.m), "b": pt(c.b), "dir": DIRS[c.dir] })).collect()))
}

pub fn constraints(v: Option<&Value>) -> Vec<Constraint> {
    v.and_then(Value::as_array).map_or_else(Vec::new, |a| a.iter().filter_map(constraint).collect())
}

/// The angle (radians) that turns direction (dx, dy) to the nearest horizontal (`dir` 1) or vertical (2).
pub fn level_turn(dx: f64, dy: f64, dir: usize) -> f64 {
    let a = dy.atan2(dx) - if dir == 2 { std::f64::consts::FRAC_PI_2 } else { 0.0 };
    -(a - (a / std::f64::consts::PI).round() * std::f64::consts::PI)
}

/// A smooth displacement field through control points: Gaussian radial basis functions with a
/// small ridge, so the fit stays stable for many points on one line.
pub struct Warp {
    at: Vec<(f64, f64)>,
    w: Vec<(f64, f64)>,
    s2: f64,
}

impl Warp {
    /// `pairs`: (position, displacement) in px; `sigma` the falloff in px.
    pub fn fit(pairs: &[((f64, f64), (f64, f64))], sigma: f64) -> Warp {
        let n = pairs.len();
        let s2 = (sigma * sigma).max(1.0);
        let phi = |p: (f64, f64), q: (f64, f64)| (-((p.0 - q.0).powi(2) + (p.1 - q.1).powi(2)) / s2).exp();
        let mut m: Vec<Vec<f64>> = (0..n).map(|i| (0..n).map(|j| phi(pairs[i].0, pairs[j].0) + if i == j { 1e-6 } else { 0.0 }).collect()).collect();
        let mut rhs: Vec<(f64, f64)> = pairs.iter().map(|p| p.1).collect();
        // Gaussian elimination with partial pivoting.
        for c in 0..n {
            let piv = (c..n).max_by(|&a, &b| m[a][c].abs().total_cmp(&m[b][c].abs())).unwrap_or(c);
            m.swap(c, piv);
            rhs.swap(c, piv);
            let d = m[c][c];
            if d.abs() < 1e-12 {
                continue;
            }
            for r in c + 1..n {
                let f = m[r][c] / d;
                if f == 0.0 {
                    continue;
                }
                for k in c..n {
                    m[r][k] -= f * m[c][k];
                }
                rhs[r] = (rhs[r].0 - f * rhs[c].0, rhs[r].1 - f * rhs[c].1);
            }
        }
        let mut w = vec![(0.0, 0.0); n];
        for c in (0..n).rev() {
            let (mut x, mut y) = rhs[c];
            for k in c + 1..n {
                x -= m[c][k] * w[k].0;
                y -= m[c][k] * w[k].1;
            }
            w[c] = if m[c][c].abs() < 1e-12 { (0.0, 0.0) } else { (x / m[c][c], y / m[c][c]) };
        }
        Warp { at: pairs.iter().map(|p| p.0).collect(), w, s2 }
    }

    pub fn is_empty(&self) -> bool {
        self.at.is_empty()
    }

    pub fn at(&self, x: f64, y: f64) -> (f64, f64) {
        self.at.iter().zip(&self.w).fold((0.0, 0.0), |acc, (p, w)| {
            let g = (-((x - p.0).powi(2) + (y - p.1).powi(2)) / self.s2).exp();
            (acc.0 + w.0 * g, acc.1 + w.1 * g)
        })
    }
}

/// Samples along each ruled constraint chord (output px) and where the warp moves it: the chord turns
/// about its middle to the nearest horizontal or vertical. Returns (target, displacement) pairs.
pub fn ruled_pairs(chords: &[((f64, f64), (f64, f64), usize)]) -> Vec<((f64, f64), (f64, f64))> {
    const K: usize = 7;
    let mut out = Vec::new();
    for &(a, b, dir) in chords.iter().filter(|c| c.2 != 0) {
        let (mx, my) = ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
        let t = level_turn(b.0 - a.0, b.1 - a.1, dir);
        let (cos, sin) = (t.cos(), t.sin());
        for i in 0..K {
            let s = i as f64 / (K - 1) as f64;
            let (px, py) = (a.0 + (b.0 - a.0) * s, a.1 + (b.1 - a.1) * s);
            let (dx, dy) = (px - mx, py - my);
            let target = (mx + dx * cos - dy * sin, my + dx * sin + dy * cos);
            out.push((target, (px - target.0, py - target.1)));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profiles_check_and_turn_parts_off() {
        assert_eq!(check_profile(&default_profile()).unwrap(), default_profile());
        let mut p = default_profile();
        p["model"] = json!("fisheye");
        assert!(check_profile(&p).is_err(), "unknown model");
        let mut p = default_profile();
        p["k"] = json!([0.0, 1.0]);
        assert!(check_profile(&p).is_err(), "k needs three numbers");
        assert!(!Profile::read(Some(&default_profile())).active(), "the default is no correction");
        let p = json!({ "name": "x", "model": "ptlens", "k": [0.01, -0.03, 0.0], "tca": [1.001, 0.0, 0.0, 0.999, 0.0, 0.0], "vig": [-0.4, 0.0, 0.0], "geometric": true, "chromatic": false, "vignette": true });
        let prof = Profile::read(Some(&check_profile(&p).unwrap()));
        assert!(prof.active());
        assert!((prof.distort(1.0) - 1.0).abs() < 1e-12, "ptlens keeps r = 1");
        assert!((prof.distort(0.5) - (0.01 * 0.125 - 0.03 * 0.25 + 1.0 - 0.01 + 0.03)).abs() < 1e-12);
        assert_eq!(prof.tca(0, 1.0), 1.0, "chromatic unticked");
        assert!((prof.vignette_gain(1.0) - 1.0 / 0.6).abs() < 1e-12);
        let poly = |m: &str, k: [f64; 3], r: f64| Profile { model: PROFILE_MODELS.iter().position(|x| *x == m).unwrap(), k, tca: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0], vig: [0.0; 3] }.distort(r);
        assert!((poly("poly3", [0.1, 0.0, 0.0], 0.5) - (0.9 + 0.025)).abs() < 1e-12);
        assert!((poly("poly5", [0.1, 0.2, 0.0], 0.5) - (1.0 + 0.025 + 0.0125)).abs() < 1e-12);
    }

    #[test]
    fn constraints_check_and_level() {
        let c = json!([{ "a": { "x": 0.1, "y": 0.2 }, "m": { "x": 0.5, "y": 0.25 }, "b": { "x": 0.9, "y": 0.3 }, "dir": "horizontal" }]);
        assert_eq!(check_constraints(&c).unwrap(), c);
        assert_eq!(constraints(Some(&c))[0].dir, 1);
        assert!(check_constraints(&json!([{ "a": { "x": 1.5, "y": 0.2 }, "m": { "x": 0.5, "y": 0.25 }, "b": { "x": 0.9, "y": 0.3 }, "dir": "free" }])).is_err());
        assert!(check_constraints(&json!([])).is_ok(), "no constraints");
        let deg = |dx: f64, dy: f64, dir| level_turn(dx, dy, dir).to_degrees();
        assert!((deg(10.0, 1.0, 1) + 5.710593).abs() < 1e-5, "a line falling right turns up");
        assert!((deg(-10.0, -1.0, 1) + 5.710593).abs() < 1e-5, "same line drawn backwards");
        assert!((deg(1.0, 10.0, 2) - 5.710593).abs() < 1e-5, "near vertical turns upright");
    }

    #[test]
    fn warp_passes_through_its_controls() {
        let pairs = ruled_pairs(&[((10.0, 20.0), (90.0, 40.0), 1)]);
        assert_eq!(pairs.len(), 7);
        assert!(pairs.iter().all(|(t, _)| (t.1 - 30.0).abs() < 1e-9), "targets lie on the level line through the middle");
        let w = Warp::fit(&pairs, 100.0);
        for (t, d) in &pairs {
            let e = w.at(t.0, t.1);
            assert!((e.0 - d.0).abs() < 0.05 && (e.1 - d.1).abs() < 0.05, "{e:?} vs {d:?}");
        }
    }
}
