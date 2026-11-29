//! Built-in U.S. SWOP CMYK profiles, written by `scripts/swop-profiles.mjs` from the characterization
//! data of CGATS/SWOP TR 003-2007 (Grade 3 coated) and CGATS/SWOP TR 005-2007 (Grade 5 coated); those
//! Technical Reports are the source of the data. Perceptual tables equal the colorimetric ones.

use super::*;
use std::cell::RefCell;
use std::collections::HashMap;

pub const GRADE3: &str = "U.S. SWOP Coated Grade 3 (CGATS TR 003)";
pub const GRADE5: &str = "U.S. SWOP Coated Grade 5 (CGATS TR 005)";

const GRADE3_ICC: &[u8] = include_bytes!("swop-grade3.icc");
const GRADE5_ICC: &[u8] = include_bytes!("swop-grade5.icc");

thread_local! {
    static PARSED: RefCell<HashMap<&'static str, Profile>> = RefCell::new(HashMap::new());
}

/// The built-in SWOP profile `name`, parsed once per thread.
pub fn profile(name: &str) -> Option<Profile> {
    let (key, bytes) = match name {
        GRADE3 => (GRADE3, GRADE3_ICC),
        GRADE5 => (GRADE5, GRADE5_ICC),
        _ => return None,
    };
    if let Some(p) = PARSED.with(|m| m.borrow().get(key).cloned()) {
        return Some(p);
    }
    // Documents name a built-in profile instead of carrying its bytes.
    let p = Profile { icc_bytes: None, ..Profile::parse(bytes).expect("the built-in SWOP profiles parse") };
    PARSED.with(|m| m.borrow_mut().insert(key, p.clone()));
    Some(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn de2000(p: [f64; 3], q: [f64; 3]) -> f64 {
        let rad = std::f64::consts::PI / 180.0;
        let (c1, c2) = (p[1].hypot(p[2]), q[1].hypot(q[2]));
        let cm = (c1 + c2) / 2.0;
        let g = 0.5 * (1.0 - (cm.powi(7) / (cm.powi(7) + 25f64.powi(7))).sqrt());
        let (a1, a2) = (p[1] * (1.0 + g), q[1] * (1.0 + g));
        let (c1, c2) = (a1.hypot(p[2]), a2.hypot(q[2]));
        let hue = |b: f64, a: f64| if a == 0.0 && b == 0.0 { 0.0 } else { (b.atan2(a) / rad).rem_euclid(360.0) };
        let (h1, h2) = (hue(p[2], a1), hue(q[2], a2));
        let mut dh = h2 - h1;
        if c1 * c2 == 0.0 {
            dh = 0.0;
        } else if dh > 180.0 {
            dh -= 360.0;
        } else if dh < -180.0 {
            dh += 360.0;
        }
        let big_dh = 2.0 * (c1 * c2).sqrt() * (dh * rad / 2.0).sin();
        let (lm, cmp) = ((p[0] + q[0]) / 2.0, (c1 + c2) / 2.0);
        let hm = if c1 * c2 == 0.0 {
            h1 + h2
        } else if (h1 - h2).abs() > 180.0 {
            if h1 + h2 < 360.0 { (h1 + h2 + 360.0) / 2.0 } else { (h1 + h2 - 360.0) / 2.0 }
        } else {
            (h1 + h2) / 2.0
        };
        let t = 1.0 - 0.17 * ((hm - 30.0) * rad).cos() + 0.24 * (2.0 * hm * rad).cos() + 0.32 * ((3.0 * hm + 6.0) * rad).cos()
            - 0.2 * ((4.0 * hm - 63.0) * rad).cos();
        let sl = 1.0 + 0.015 * (lm - 50.0).powi(2) / (20.0 + (lm - 50.0).powi(2)).sqrt();
        let (sc, sh) = (1.0 + 0.045 * cmp, 1.0 + 0.015 * cmp * t);
        let rt = -2.0 * (cmp.powi(7) / (cmp.powi(7) + 25f64.powi(7))).sqrt() * (60.0 * (-((hm - 275.0) / 25.0).powi(2)).exp() * rad).sin();
        let (dl, dc, dhh) = ((q[0] - p[0]) / sl, (c2 - c1) / sc, big_dh / sh);
        (dl * dl + dc * dc + dhh * dhh + rt * dc * dhh).sqrt()
    }

    fn lab(p: &Profile, intent: Intent, d: [f64; 4]) -> [f64; 3] {
        let t = Transform::new(p, &Profile::builtin(LAB).unwrap(), intent, false).unwrap();
        let mut o = [0.0; 3];
        t.apply(&d, &mut o);
        [o[0] * 100.0, o[1] * 255.0 - 128.0, o[2] * 255.0 - 128.0]
    }

    #[test]
    fn swop_profiles_are_built_in_cmyk_working_spaces() {
        for name in [GRADE3, GRADE5] {
            assert!(builtin_names().contains(&name), "{name} is listed");
            let p = Profile::builtin(name).unwrap();
            assert_eq!((p.name.as_str(), p.space, &p.class), (name, Space::Cmyk, b"prtr"));
            assert!(p.icc_bytes.is_none(), "documents refer to {name} by name");
            let doc = crate::doc::profile::DocProfile::of(&p);
            assert_eq!(doc.resolve().unwrap().name, name);
        }
        let text = String::from_utf8_lossy(GRADE5_ICC);
        assert!(text.contains("CGATS/SWOP TR 005-2007"), "the copyright tag names the data source");
        assert!(String::from_utf8_lossy(GRADE3_ICC).contains("CGATS/SWOP TR 003-2007"));
    }

    // (C, M, Y, K in %) -> measured absolute Lab, from the TR 003 / TR 005 characterization data.
    const TR003: [([f64; 4], [f64; 3]); 13] = [
        ([0.0, 0.0, 0.0, 0.0], [92.5, 0.0, 0.0]),
        ([0.0, 100.0, 0.0, 0.0], [47.84, 72.08, -3.11]),
        ([100.0, 0.0, 0.0, 0.0], [56.99, -37.23, -44.95]),
        ([100.0, 100.0, 0.0, 0.0], [26.85, 18.1, -44.32]),
        ([70.0, 20.0, 30.0, 0.0], [58.0, -22.69, -13.36]),
        ([55.0, 55.0, 55.0, 0.0], [48.81, 5.87, 4.61]),
        ([0.0, 0.0, 100.0, 0.0], [87.97, -5.03, 88.1]),
        ([100.0, 100.0, 100.0, 0.0], [24.79, 0.22, -0.52]),
        ([40.0, 40.0, 40.0, 40.0], [42.15, 2.75, 2.12]),
        ([100.0, 100.0, 70.0, 60.0], [15.27, 2.11, -6.62]),
        ([0.0, 0.0, 0.0, 100.0], [18.06, 0.01, -0.11]),
        ([100.0, 100.0, 100.0, 100.0], [7.92, -0.37, 0.32]),
        ([40.0, 27.0, 27.0, 40.0], [46.12, -2.32, -2.91]),
    ];
    const TR005: [([f64; 4], [f64; 3]); 13] = [
        ([0.0, 0.0, 0.0, 0.0], [90.06, -0.01, 4.14]),
        ([0.0, 100.0, 0.0, 0.0], [47.64, 69.97, -3.54]),
        ([100.0, 0.0, 0.0, 0.0], [56.56, -37.98, -40.93]),
        ([100.0, 100.0, 0.0, 0.0], [26.54, 18.56, -42.01]),
        ([70.0, 20.0, 30.0, 0.0], [56.58, -21.88, -10.62]),
        ([55.0, 55.0, 55.0, 0.0], [47.73, 5.57, 5.52]),
        ([0.0, 0.0, 100.0, 0.0], [85.43, -5.82, 84.62]),
        ([100.0, 100.0, 100.0, 0.0], [24.73, 0.21, -0.12]),
        ([40.0, 40.0, 40.0, 40.0], [41.33, 2.86, 3.71]),
        ([100.0, 100.0, 70.0, 60.0], [15.34, 3.09, -6.14]),
        ([0.0, 0.0, 0.0, 100.0], [19.0, 1.01, 1.18]),
        ([100.0, 100.0, 100.0, 100.0], [9.17, -0.1, 0.01]),
        ([40.0, 27.0, 27.0, 40.0], [45.29, -2.08, -0.87]),
    ];

    #[test]
    fn swop_patches_match_the_technical_report() {
        for (name, patches) in [(GRADE3, &TR003), (GRADE5, &TR005)] {
            let p = Profile::builtin(name).unwrap();
            let mut sum = 0.0;
            for (cmyk, want) in patches {
                let got = lab(&p, Intent::Absolute, cmyk.map(|v| v / 100.0));
                let e = de2000(got, *want);
                assert!(e < 1.0, "{name} {cmyk:?}: {got:?} vs {want:?} (Delta E 2000 {e:.2})");
                sum += e;
            }
            let mean = sum / patches.len() as f64;
            assert!(mean < 0.5, "{name}: mean Delta E 2000 {mean:.2}");
            assert!(de2000(lab(&p, Intent::Relative, [0.0; 4]), [100.0, 0.0, 0.0]) < 0.1, "{name}: paper is the relative white");
        }
    }

    #[test]
    fn swop_separations_round_trip_with_medium_gcr_and_the_ink_limit() {
        let lab_p = Profile::builtin(LAB).unwrap();
        for name in [GRADE3, GRADE5] {
            let p = Profile::builtin(name).unwrap();
            let to = Transform::new(&lab_p, &p, Intent::Relative, false).unwrap();
            let sep = |l: [f64; 3]| {
                let mut d = [0.0; 4];
                to.apply(&[l[0] / 100.0, (l[1] + 128.0) / 255.0, (l[2] + 128.0) / 255.0], &mut d);
                d
            };
            for target in [[50.0, 0.0, 0.0], [70.0, 20.0, 30.0], [40.0, -20.0, -30.0], [85.0, -5.0, 60.0], [30.0, 0.0, 0.0], [55.0, 35.0, -5.0]] {
                let d = sep(target);
                assert!(d.iter().sum::<f64>() <= 3.0 + 1e-3, "{name} {target:?}: ink limit {d:?}");
                let back = lab(&p, Intent::Relative, d);
                assert!(de2000(back, target) < 1.5, "{name} {target:?} -> {d:?} -> {back:?}");
            }
            assert!(sep([100.0, 0.0, 0.0]).iter().all(|&v| v < 0.005), "{name}: white is bare paper");
            let mid = sep([50.0, 0.0, 0.0]);
            assert!(mid[3] > 0.1 && mid[3] < 0.4 && mid[0] > mid[3], "{name}: a mid gray keeps CMY with some black {mid:?}");
            let black = sep([0.0, 0.0, 0.0]);
            assert!(black[3] > 0.95 && black.iter().sum::<f64>() > 2.9, "{name}: rich black at the ink limit {black:?}");
        }
    }
}
