//! The document's color profile: Edit > Assign Profile and Convert to Profile, and the transform
//! from the document's profile to the display (sRGB).

use super::*;
use crate::icc::{Curve, Intent, Lut, Profile, SRGB, Space, Transform};
use serde::{Deserialize, Serialize};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

/// The profile a document is tagged with: a built-in profile by name, or a profile file.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocProfile {
    pub name: String,
    /// The ICC file as base64; none for built-in profiles.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icc: Option<String>,
}

impl DocProfile {
    pub fn of(p: &Profile) -> DocProfile {
        DocProfile { name: p.name.clone(), icc: p.icc_bytes.as_deref().map(b64_encode) }
    }

    pub fn resolve(&self) -> Result<Profile, String> {
        match &self.icc {
            Some(b) => Profile::parse(&b64_decode(b)?),
            None => Profile::builtin(&self.name).ok_or_else(|| format!("unknown built-in profile \"{}\"", self.name)),
        }
    }
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            s.push(if i <= c.len() { B64[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    s
}

fn b64_decode(s: &str) -> Result<Vec<u8>, String> {
    let s = s.trim_end_matches('=').as_bytes();
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0);
    for &c in s {
        let v = B64.iter().position(|&b| b == c).ok_or("invalid base64 in the document profile")? as u32;
        acc = acc << 6 | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Ok(out)
}

// Display tables by (profile, gray document); None where the display needs no change.
thread_local! {
    static DISPLAY: RefCell<HashMap<(DocProfile, bool), Option<Rc<Lut>>>> = RefCell::new(HashMap::new());
}

fn display_lut(p: &DocProfile, gray: bool) -> Option<Rc<Lut>> {
    if p.name == SRGB && p.icc.is_none() {
        return None;
    }
    let key = (p.clone(), gray);
    if let Some(l) = DISPLAY.with(|c| c.borrow().get(&key).cloned()) {
        return l;
    }
    let lut = (|| {
        let src = p.resolve().ok()?;
        // Sampled before the gamut clip, so cells at the gamut edge interpolate a smooth function.
        let t = Transform::new(&src, &Profile::builtin(SRGB)?, Intent::Relative, true).ok()?.unclipped();
        let lut = Lut::new(&t, if gray { 1024 } else { 33 });
        // A profile that displays like sRGB keeps the GPU draw path.
        let same = (0..27).all(|k| {
            let c = [k / 9, k / 3 % 3, k % 3].map(|v| v as f32 / 2.0);
            let o = lut.apply(c);
            (0..3).all(|i| (o[i].clamp(0.0, 1.0) - if gray { c[0] } else { c[i] }).abs() < 0.5 / 255.0)
        });
        (!same).then(|| Rc::new(lut))
    })();
    DISPLAY.with(|c| {
        let mut c = c.borrow_mut();
        if c.len() > 16 {
            c.clear();
        }
        c.insert(key, lut.clone());
    });
    lut
}

// Edit > Color Settings > Blend RGB Colors Using Gamma, app-wide (0 = off), and its tables by
// (document profile, gamma).
thread_local! {
    static BLEND_GAMMA: Cell<f32> = const { Cell::new(0.0) };
    static BLEND_TABLES: RefCell<HashMap<(Option<DocProfile>, u32), Option<Arc<BlendGamma>>>> = RefCell::new(HashMap::new());
}

/// Blend RGB Colors Using Gamma for every document: `gamma` in 1..=2.2 (1 = linear light), 0 = off.
pub fn set_blend_gamma(gamma: f32) {
    BLEND_GAMMA.with(|g| g.set(gamma));
}

const BLEND_STEPS: usize = 16384;

/// Tables between an RGB document's numbers and the same colors encoded with the blend gamma;
/// `key` names the pair for cache keys.
pub(super) struct BlendGamma {
    to: [Vec<f32>; 3],
    from: [Vec<f32>; 3],
    pub(super) key: u64,
}

fn blend_lerp(t: &[f32], v: f32) -> f32 {
    let x = v.clamp(0.0, 1.0) * BLEND_STEPS as f32;
    let i = (x as usize).min(BLEND_STEPS - 1);
    t[i] + (t[i + 1] - t[i]) * (x - i as f32)
}

impl BlendGamma {
    fn new(trc: &[Curve; 3], gamma: f64, key: u64) -> BlendGamma {
        let n = BLEND_STEPS as f64;
        let tables = |c: &Curve| {
            let to = (0..=BLEND_STEPS).map(|k| c.eval(k as f64 / n).max(0.0).powf(1.0 / gamma) as f32).collect::<Vec<_>>();
            // The tone curve is increasing, so its inverse is found by bisection.
            let from = (0..=BLEND_STEPS)
                .map(|k| {
                    let y = (k as f64 / n).powf(gamma);
                    let (mut lo, mut hi) = (0.0f64, 1.0f64);
                    for _ in 0..32 {
                        let m = (lo + hi) / 2.0;
                        if c.eval(m) < y { lo = m } else { hi = m }
                    }
                    ((lo + hi) / 2.0) as f32
                })
                .collect::<Vec<_>>();
            (to, from)
        };
        let first = tables(&trc[0]);
        let [a, b, c] = [0, 1, 2].map(|i| if trc[i] == trc[0] { first.clone() } else { tables(&trc[i]) });
        BlendGamma { to: [a.0, b.0, c.0], from: [a.1, b.1, c.1], key }
    }

    pub(super) fn to_blend(&self, c: [f32; 3]) -> [f32; 3] {
        std::array::from_fn(|i| blend_lerp(&self.to[i], c[i]))
    }

    pub(super) fn from_blend(&self, c: [f32; 3]) -> [f32; 3] {
        std::array::from_fn(|i| blend_lerp(&self.from[i], c[i]))
    }
}

/// Options of Edit > Convert to Profile.
#[derive(Deserialize, Clone, Copy, Debug, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConvertOpts {
    #[serde(default)]
    pub intent: Intent,
    #[serde(default)]
    pub black_point_compensation: bool,
    #[serde(default)]
    pub dither: bool,
}

// `dst` (N channels, 0..1) of sRGB sampled on `grid`^3 points, red slowest.
pub(super) fn srgb_grid<const N: usize>(dst: &Profile, grid: usize) -> Result<Vec<f32>, String> {
    let t = Transform::new(&Profile::builtin(SRGB).expect("built in"), dst, Intent::Relative, true)?;
    let step = 1.0 / (grid - 1) as f64;
    let mut out = Vec::with_capacity(grid * grid * grid * N);
    let mut o = [0.0f64; N];
    for r in 0..grid {
        for g in 0..grid {
            for b in 0..grid {
                t.apply(&[r as f64 * step, g as f64 * step, b as f64 * step], &mut o);
                out.extend(o.map(|v| v.clamp(0.0, 1.0) as f32));
            }
        }
    }
    Ok(out)
}

impl Document {
    pub fn profile(&self) -> Option<&DocProfile> {
        self.vector.profile.as_ref()
    }

    // The profile space that matches the document's mode.
    pub(super) fn mode_space(&self) -> Space {
        use super::color_mode::ColorMode as M;
        match &self.vector.mode {
            Some(M::Cmyk) => Space::Cmyk,
            Some(M::Lab) => Space::Lab,
            Some(M::Bitmap | M::Duotone { .. } | M::Multichannel) => Space::Gray,
            Some(M::Indexed { .. }) => Space::Rgb,
            None if self.vector.gray => Space::Gray,
            None => Space::Rgb,
        }
    }

    // The profile of the stored numbers: the tag where it matches them, else what an untagged
    // document displays as (sRGB, or gray gamma 2.2). CMYK documents store their sRGB rendering.
    fn source_profile(&self) -> Result<Profile, String> {
        use super::color_mode::ColorMode as M;
        let fallback = || Profile::builtin(if self.vector.gray { "Gray Gamma 2.2" } else { SRGB }).expect("built in");
        match &self.vector.profile {
            Some(_) if self.vector.mode == Some(M::Cmyk) => Ok(fallback()),
            Some(p) => p.resolve().map(|p| if p.space == self.mode_space() { p } else { fallback() }),
            None => Ok(fallback()),
        }
    }

    // The profile of the stored numbers, for other document modules.
    pub(super) fn source_profile_ref(&self) -> Result<Profile, String> {
        self.source_profile()
    }

    /// Edit > Assign Profile: tags the document (None = untagged) without changing pixels.
    pub fn assign_profile(&mut self, p: Option<&Profile>) -> Result<bool, String> {
        self.check_idle()?;
        if let Some(p) = p {
            use super::color_mode::ColorMode as M;
            if matches!(self.vector.mode, Some(M::Bitmap | M::Duotone { .. } | M::Multichannel)) {
                return Err("Bitmap, Duotone and Multichannel documents have no profile".into());
            }
            if p.space != self.mode_space() {
                return Err(format!("\"{}\" is not a {} profile", p.name, self.mode_space().label()));
            }
        }
        let tag = p.map(DocProfile::of);
        if tag == self.vector.profile {
            return Ok(false);
        }
        self.vector.profile = tag;
        Ok(true)
    }

    /// Edit > Convert to Profile: converts every pixel layer from the document's profile to `dst`
    /// and tags the document with it. A Gray destination makes the document Grayscale; a CMYK one
    /// makes it CMYK and stores the separation as it displays (sRGB numbers).
    pub fn convert_to_profile(&mut self, dst: &Profile, opts: ConvertOpts) -> Result<bool, String> {
        use super::color_mode::ColorMode as M;
        self.check_idle()?;
        let cmyk_doc = self.vector.mode == Some(M::Cmyk);
        let from = if cmyk_doc { Space::Rgb } else { self.mode_space() };
        if !(self.vector.mode.is_none() || cmyk_doc) || !matches!(from, Space::Rgb | Space::Gray) {
            return Err("Convert to Profile needs an RGB, CMYK or Grayscale document".into());
        }
        if !matches!(dst.space, Space::Rgb | Space::Gray | Space::Cmyk) {
            return Err(format!("\"{}\" is a {} profile; Convert to Profile converts to RGB, CMYK or Gray", dst.name, dst.space.label()));
        }
        let tag = DocProfile::of(dst);
        if self.vector.profile.as_ref() == Some(&tag) {
            return Ok(false);
        }
        let to_dev = Transform::new(&self.source_profile()?, dst, opts.intent, opts.black_point_compensation)?;
        let back = if dst.space == Space::Cmyk { Some(Transform::new(dst, &Profile::builtin(SRGB).expect("built in"), Intent::Relative, true)?) } else { None };
        let t = |i: &[f64], o: &mut [f64; 3]| match &back {
            Some(b) => {
                let mut d = [0.0; 4];
                to_dev.apply(i, &mut d);
                b.apply(&d, o);
            }
            None => to_dev.apply(i, o),
        };
        let to_gray = dst.space == Space::Gray;
        // Dither adds up to half a step of noise before the layer is stored at its depth.
        let step = if opts.dither && self.depth != 32 { 1.0 / max_value(self.depth) as f64 } else { 0.0 };
        let n = Cell::new(0u64);
        let noise = || {
            // splitmix64: every output bit depends on every bit of the pixel counter.
            let mut h = n.get().wrapping_add(1).wrapping_mul(0x9e37_79b9_7f4a_7c15);
            n.set(n.get() + 1);
            h = (h ^ (h >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            h = (h ^ (h >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            h ^= h >> 31;
            (h >> 54) as f64 / 1024.0 - 0.5
        };
        let convert = |c: [f32; 4]| {
            let mut o = [0.0f64; 3];
            if from == Space::Gray {
                t(&[c[0] as f64], &mut o);
            } else {
                t(&[c[0] as f64, c[1] as f64, c[2] as f64], &mut o);
            }
            if to_gray {
                o = [o[0]; 3];
            }
            o
        };
        let mut d = self.clone();
        d.map_layers(|c| {
            let v = convert(c).map(|v| (v + noise() * step) as f32);
            [v[0], v[1], v[2], c[3]]
        })?;
        let colors = |c: [f32; 4]| {
            let v = convert(c).map(|v| v as f32);
            [v[0], v[1], v[2], c[3]]
        };
        d.map_layer_colors(&colors)?;
        d.map_sources_and_patterns(&colors)?;
        d.vector.gray = to_gray;
        d.vector.mode = (dst.space == Space::Cmyk).then_some(M::Cmyk);
        d.vector.profile = Some(tag);
        *self = d;
        Ok(true)
    }

    /// Straight RGBA `f` (0..1) over the colors text, shape and fill layers and layer styles hold, and over
    /// rendered text, so a profile conversion keeps how they look. Adjustment layers keep their numbers, as
    /// Photoshop's Convert to Profile does without Flatten.
    fn map_layer_colors(&mut self, f: &dyn Fn([f32; 4]) -> [f32; 4]) -> Result<(), String> {
        const KEYS: [&str; 3] = ["color", "highlight_color", "shadow_color"];
        let rgb = |c: [u8; 3]| {
            let o = f([c[0] as f32 / 255.0, c[1] as f32 / 255.0, c[2] as f32 / 255.0, 1.0]);
            [0, 1, 2].map(|i| (o[i].clamp(0.0, 1.0) * 255.0).round() as u8)
        };
        // Every 8-bit RGB triple under a color key, outside the imported PSD text object.
        fn walk(v: &mut serde_json::Value, rgb: &dyn Fn([u8; 3]) -> [u8; 3]) {
            match v {
                serde_json::Value::Object(m) => {
                    for (k, x) in m.iter_mut() {
                        let triple = x.as_array().filter(|a| a.len() == 3).and_then(|a| {
                            let c: Vec<u8> = a.iter().filter_map(|n| n.as_u64().and_then(|n| u8::try_from(n).ok())).collect();
                            <[u8; 3]>::try_from(c).ok()
                        });
                        match triple {
                            Some(c) if KEYS.contains(&k.as_str()) => *x = serde_json::json!(rgb(c)),
                            _ if k != "psd" => walk(x, rgb),
                            _ => {}
                        }
                    }
                }
                serde_json::Value::Array(a) => a.iter_mut().for_each(|x| walk(x, rgb)),
                _ => {}
            }
        }
        fn map<T: Serialize + serde::de::DeserializeOwned>(v: &mut T, rgb: &dyn Fn([u8; 3]) -> [u8; 3]) -> Result<(), String> {
            let mut j = serde_json::to_value(&*v).map_err(|e| e.to_string())?;
            walk(&mut j, rgb);
            *v = serde_json::from_value(j).map_err(|e| e.to_string())?;
            Ok(())
        }
        let mut ids = Vec::new();
        super::canvas::collect_ids(&self.nodes, &mut ids);
        let depth = self.depth;
        for id in ids {
            let cache = match &self.node(id)?.kind {
                Kind::Text(t) => t.cache.as_ref().map(|c| c.coords().into_iter().filter_map(|(tx, ty)| c.get(tx, ty).map(|t| ((tx, ty), t.px.clone()))).collect::<Vec<_>>()),
                _ => None,
            };
            let fresh: Vec<_> = cache
                .unwrap_or_default()
                .into_iter()
                .map(|(at, px)| (at, edit_rgba(depth, Some(&px), &Cov::Uniform(1.0), true, &|_, c| f(c)).map(|px| Tile { id: self.alloc_tile_id(), px: Arc::new(px) })))
                .collect();
            let n = self.node_mut(id)?;
            if let Some(st) = n.style.as_mut() {
                map(st, &rgb)?;
            }
            match &mut n.kind {
                Kind::Fill(c) => map(c, &rgb)?,
                Kind::Shape(s) => map(&mut **s, &rgb)?,
                Kind::Text(t) => {
                    map(&mut t.data, &rgb)?;
                    if let Some(c) = t.cache.as_mut() {
                        for ((tx, ty), tile) in fresh {
                            c.put(tx, ty, tile);
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    // Straight RGBA `f` over placed smart objects' sources (their caches render again) and pattern pixels,
    // so they keep their look in the new profile. A shared source tile maps once; a pattern gets a new blob.
    fn map_sources_and_patterns(&mut self, f: &dyn Fn([f32; 4]) -> [f32; 4]) -> Result<(), String> {
        let mut ids = Vec::new();
        super::canvas::collect_ids(&self.nodes, &mut ids);
        let depth = self.depth;
        let mut done: HashMap<u64, Option<Tile>> = HashMap::new();
        for id in ids {
            if !matches!(self.node(id)?.kind, Kind::Smart(_)) || self.placement_source(id).is_err() {
                continue;
            }
            let src = self.smart(id)?.source_tiles.clone();
            let mut fresh = Tiles::default();
            for (tx, ty) in src.coords() {
                let old = src.get(tx, ty).expect("a listed tile");
                let tile = match done.get(&old.id) {
                    Some(t) => t.clone(),
                    None => {
                        let px = edit_rgba(depth, Some(&old.px), &Cov::Uniform(1.0), true, &|_, c| f(c));
                        let t = px.map(|px| Tile { id: self.alloc_tile_id(), px: Arc::new(px) });
                        done.insert(old.id, t.clone());
                        t
                    }
                };
                fresh.put(tx, ty, tile);
            }
            self.node_mut(id)?.smart_mut().source_tiles = fresh;
            self.render_smart(id)?;
        }
        let mut blobs: HashMap<u64, u64> = HashMap::new();
        for i in 0..self.patterns.len() {
            let (old, w, h) = (self.patterns[i].blob, self.patterns[i].width as usize, self.patterns[i].height as usize);
            if let Some(&new) = blobs.get(&old) {
                self.patterns[i].blob = new;
                continue;
            }
            let Some(b) = self.blobs.get(&old).filter(|b| b.len() == w * h * 4).cloned() else { continue };
            let out: Vec<u8> = b
                .chunks_exact(4)
                .flat_map(|p| {
                    let o = f([p[0] as f32 / 255.0, p[1] as f32 / 255.0, p[2] as f32 / 255.0, p[3] as f32 / 255.0]);
                    [0, 1, 2].map(|k| (o[k].clamp(0.0, 1.0) * 255.0).round() as u8).into_iter().chain([p[3]])
                })
                .collect();
            let new = self.alloc_tile_id();
            self.blobs.insert(new, Arc::new(out));
            blobs.insert(old, new);
            self.patterns[i].blob = new;
        }
        Ok(())
    }

    /// The profile of the stored numbers as ICC bytes, for pixels copied out of this document.
    pub fn pixels_profile_icc(&self) -> Vec<u8> {
        self.source_profile().ok().and_then(|p| p.icc()).unwrap_or_default()
    }

    /// A Grayscale document's Gray profile as an RGB matrix/TRC profile with the same tone curve and a
    /// D50 white, so R = G = B means the same neutral (formats without gray pixels); empty otherwise.
    pub fn gray_rgb_icc(&self) -> Vec<u8> {
        let Ok(p) = self.source_profile() else { return vec![] };
        match (p.space, &p.gray_trc) {
            (Space::Gray, Some(c)) => Profile::rgb(&p.name, [[0.64, 0.33], [0.3, 0.6], [0.15, 0.06]], crate::icc::D50, c.clone()).icc().unwrap_or_default(),
            _ => vec![],
        }
    }

    /// 32-bit PSD files hold linear values under a gamma 1.0 twin of their profile (Photoshop's
    /// "Linear RGB Profile"): the twin of the stored numbers' matrix/TRC or gray profile, or None
    /// when that profile is linear already or LUT-based.
    pub fn linear_twin(&self) -> Option<Profile> {
        let p = self.source_profile().ok()?;
        let linear = |c: &Curve| matches!(c, Curve::Identity) || *c == Curve::Gamma(1.0);
        let mut t = p.clone();
        match (p.space, &p.colorants, &p.trc, &p.gray_trc) {
            (Space::Rgb, Some(_), Some(trc), _) if !trc.iter().all(linear) => {
                t.trc = Some([Curve::Gamma(1.0), Curve::Gamma(1.0), Curve::Gamma(1.0)]);
                t.name = format!("{} (Linear RGB Profile)", p.name);
            }
            (Space::Gray, _, _, Some(g)) if !linear(g) => {
                t.gray_trc = Some(Curve::Gamma(1.0));
                t.name = "Linear Grayscale Profile".into();
            }
            _ => return None,
        }
        t.icc_bytes = None;
        Some(t)
    }

    /// Straight RGBA floats through the stored numbers' tone curve to the values of `linear_twin`;
    /// unchanged when there is no twin. Alpha is kept.
    pub fn to_linear_f32(&self, px: &mut [f32]) {
        let Some(p) = self.linear_twin().and(self.source_profile().ok()) else { return };
        let curves = match (&p.trc, &p.gray_trc) {
            (Some(trc), _) if p.space == Space::Rgb => trc.clone(),
            (_, Some(g)) => [g.clone(), g.clone(), g.clone()],
            _ => return,
        };
        for c in px.chunks_exact_mut(4) {
            for i in 0..3 {
                c[i] = curves[i].eval(c[i] as f64) as f32;
            }
        }
    }

    /// Straight RGBA8 `rgba` whose numbers mean profile `icc` (RGB or Gray), converted to this
    /// document's stored numbers; unchanged when the profiles match.
    pub fn convert_rgba8(&self, rgba: &[u8], icc: &[u8], opts: ConvertOpts) -> Result<Vec<u8>, String> {
        let src = Profile::parse(icc)?;
        let dst = self.source_profile()?;
        if src.icc().as_deref() == Some(icc) && dst.icc().as_deref() == Some(icc) {
            return Ok(rgba.to_vec());
        }
        let t = Transform::new(&src, &dst, opts.intent, opts.black_point_compensation)?;
        let mut out = rgba.to_vec();
        for p in out.chunks_exact_mut(4) {
            let c = [0, 1, 2].map(|i| p[i] as f64 / 255.0);
            let mut o = [0.0f64; 3];
            t.apply(if src.space == Space::Gray { &c[..1] } else { &c[..] }, &mut o);
            let o = if dst.space == Space::Gray { [o[0]; 3] } else { o };
            for i in 0..3 {
                p[i] = (o[i].clamp(0.0, 1.0) * 255.0).round() as u8;
            }
        }
        Ok(out)
    }

    /// The document profile as ICC bytes for embedding in an export; empty when there is none to
    /// embed (untagged, Lab, or a Gray profile, as exports are RGB).
    pub fn profile_icc(&self) -> Vec<u8> {
        let Some(p) = self.vector.profile.as_ref().and_then(|p| p.resolve().ok()) else { return vec![] };
        if p.space != Space::Rgb || self.mode_space() != Space::Rgb {
            return vec![];
        }
        p.icc().unwrap_or_default()
    }

    /// The ink values (C, M, Y, K in 0..1) of stored sRGB numbers through the CMYK document's
    /// profile (untagged: the default CMYK), sampled on `grid`^3 points, red slowest; empty unless
    /// the document is CMYK.
    pub fn cmyk_separation(&self, grid: usize) -> Vec<f32> {
        if self.vector.mode != Some(super::color_mode::ColorMode::Cmyk) || grid < 2 {
            return vec![];
        }
        srgb_grid::<4>(&self.cmyk_profile(), grid).unwrap_or_default()
    }

    /// The document's CMYK profile; untagged or tagged with another space: the default CMYK.
    pub(super) fn cmyk_profile(&self) -> Profile {
        let tagged = self.vector.profile.as_ref().and_then(|p| p.resolve().ok()).filter(|p| p.space == Space::Cmyk);
        tagged.unwrap_or_else(|| Profile::builtin(crate::icc::COATED_CMYK).expect("built in"))
    }

    /// L*, a*, b* of the Lab document's stored sRGB numbers in D50 (relative colorimetric), encoded
    /// as ICC 8-bit Lab (L 0..100 and a, b -128..127 to 0..1) on `grid`^3 points, red slowest;
    /// empty unless the document is Lab.
    pub fn lab_table(&self, grid: usize) -> Vec<f32> {
        if self.vector.mode != Some(super::color_mode::ColorMode::Lab) || grid < 2 {
            return vec![];
        }
        srgb_grid::<3>(&Profile::builtin(crate::icc::LAB).expect("built in"), grid).unwrap_or_default()
    }

    /// The Blend RGB Colors Using Gamma tables for this document's compositing; RGB documents
    /// below 32 bits only (32-bit documents blend linear values already).
    pub(super) fn blend_gamma(&self) -> Option<Arc<BlendGamma>> {
        let g = BLEND_GAMMA.with(Cell::get);
        if g <= 0.0 || self.depth == 32 || self.vector.mode.is_some() || self.vector.gray {
            return None;
        }
        let key = (self.vector.profile.clone(), g.to_bits());
        if let Some(t) = BLEND_TABLES.with(|c| c.borrow().get(&key).cloned()) {
            return t;
        }
        let t = self.source_profile().ok().map(|p| {
            // LUT-based profiles have no tone curve to undo; they are taken as sRGB-encoded.
            let trc = match (p.space, p.trc) {
                (Space::Rgb, Some(trc)) => trc,
                _ => [Curve::Srgb, Curve::Srgb, Curve::Srgb],
            };
            let mut h = std::hash::DefaultHasher::new();
            std::hash::Hash::hash(&key, &mut h);
            Arc::new(BlendGamma::new(&trc, g as f64, std::hash::Hasher::finish(&h)))
        });
        BLEND_TABLES.with(|c| {
            let mut c = c.borrow_mut();
            if c.len() > 8 {
                c.clear();
            }
            c.insert(key, t.clone());
        });
        t
    }

    /// The display table for this document, when its profile displays differently from sRGB.
    pub(super) fn display_profile(&self) -> Option<Rc<Lut>> {
        use super::color_mode::ColorMode as M;
        let p = self.vector.profile.as_ref()?;
        if !matches!(self.vector.mode, None | Some(M::Indexed { .. })) || self.mode_space() != p.resolve().ok()?.space {
            return None;
        }
        display_lut(p, self.vector.gray)
    }

    // Premultiplied display tile `v` through the document's profile.
    pub(super) fn profile_map(&self, mut v: Vec<f32>) -> Vec<f32> {
        let Some(lut) = self.display_profile() else { return v };
        for p in v.chunks_exact_mut(4) {
            let a = p[3];
            if a <= 0.0 {
                continue;
            }
            let o = lut.apply([0, 1, 2].map(|i| (p[i] / a).clamp(0.0, 1.0)));
            for i in 0..3 {
                p[i] = o[i].clamp(0.0, 1.0) * a;
            }
        }
        v
    }
}

#[cfg(test)]
mod tests {
    use super::super::transform::tests::{get_px, put_px};
    use super::*;

    fn reload(d: &Document) -> Document {
        let mut e = Document::from_manifest(&d.manifest()).unwrap();
        let ids: Vec<u64> = e.loading.as_ref().unwrap().pending_ids.iter().copied().collect();
        for id in ids {
            e.put_tile(id, &d.tile_bytes(id).unwrap()).unwrap();
        }
        e.finish_load().unwrap();
        e
    }

    fn shown(d: &Document, x: usize) -> [u8; 4] {
        let t = d.display_tile(0, 0, 0).unwrap().unwrap();
        t[x * 4..x * 4 + 4].try_into().unwrap()
    }

    #[test]
    fn assign_tags_without_touching_pixels_and_changes_the_display() {
        let mut d = Document::new(64, 64, 8).unwrap();
        put_px(&mut d, 1, 0, 0, [200, 50, 10, 255]);
        let adobe = Profile::builtin("Adobe RGB (1998)").unwrap();
        assert!(d.assign_profile(Some(&adobe)).unwrap());
        assert!(!d.assign_profile(Some(&adobe)).unwrap(), "same tag is no change");
        assert_eq!(get_px(&d, 1, 0, 0), [200, 50, 10, 255]);
        assert_eq!(&d.flatten_tile_rgba8(0, 0).unwrap()[..4], &[200, 50, 10, 255], "exports keep the numbers");
        let s = shown(&d, 0);
        // littleCMS: Adobe RGB (200, 50, 10) is sRGB (232, 46, 0).
        assert!(s[0].abs_diff(232) <= 1 && s[1].abs_diff(46) <= 1 && s[2] <= 1, "{s:?}");
        assert!(d.display_program(0, 0, 0, &[]).is_err(), "a converted display draws CPU tiles");
        assert_eq!(reload(&d).profile(), d.profile());
        assert!(d.assign_profile(Some(&Profile::builtin("Dot Gain 20%").unwrap())).is_err(), "Gray profile on RGB");
        assert!(d.assign_profile(None).unwrap());
        assert_eq!(shown(&d, 0), [200, 50, 10, 255]);
        assert!(d.display_program(0, 0, 0, &[]).is_ok());
    }

    #[test]
    fn convert_to_cmyk_separates_and_shows_the_print() {
        use super::super::color_mode::ColorMode;
        let mut d = Document::new(64, 64, 8).unwrap();
        put_px(&mut d, 1, 0, 0, [0, 0, 255, 255]);
        put_px(&mut d, 1, 1, 0, [150, 140, 130, 255]);
        let cmyk = Profile::builtin(crate::icc::COATED_CMYK).unwrap();
        assert!(d.convert_to_profile(&cmyk, ConvertOpts::default()).unwrap());
        assert_eq!(d.vector.mode, Some(ColorMode::Cmyk));
        assert_eq!(d.profile().unwrap().name, crate::icc::COATED_CMYK);
        let blue = get_px(&d, 1, 0, 0);
        assert!(blue[2] < 230 && blue[0] > 20, "out-of-gamut blue is clipped to what prints: {blue:?}");
        let muted = get_px(&d, 1, 1, 0);
        assert!(muted.iter().zip([150, 140, 130]).all(|(a, b)| a.abs_diff(b) <= 3), "in-gamut colors keep their look: {muted:?}");
        assert_eq!(shown(&d, 0)[..3], blue[..3], "a CMYK document shows its stored separation");
        assert!(!d.convert_to_profile(&cmyk, ConvertOpts::default()).unwrap());
        let srgb = Profile::builtin(SRGB).unwrap();
        assert!(d.convert_to_profile(&srgb, ConvertOpts::default()).unwrap());
        assert_eq!(d.vector.mode, None);
        assert_eq!(get_px(&d, 1, 0, 0)[..3], blue[..3], "back to RGB keeps the printed look");
    }

    #[test]
    fn cmyk_separation_samples_the_document_profile() {
        let mut d = Document::new(64, 64, 8).unwrap();
        assert!(d.cmyk_separation(5).is_empty(), "RGB document");
        d.convert_to_profile(&Profile::builtin(crate::icc::COATED_CMYK).unwrap(), ConvertOpts::default()).unwrap();
        let t = d.cmyk_separation(5);
        assert_eq!(t.len(), 5 * 5 * 5 * 4);
        let at = |r: usize, g: usize, b: usize| &t[((r * 5 + g) * 5 + b) * 4..][..4];
        assert!(at(4, 4, 4).iter().all(|&v| v < 0.02), "white is paper: {:?}", at(4, 4, 4));
        let black = at(0, 0, 0);
        assert!(black[3] > 0.6 && black.iter().sum::<f32>() <= 3.01, "rich black within the ink limit: {black:?}");
        let cyan = at(0, 4, 4);
        assert!(cyan[0] > 0.4 && cyan[1] < 0.05 && cyan[2] < cyan[0] / 2.0 && cyan[3] < 0.05, "cyan separates to cyan ink: {cyan:?}");
        d.assign_profile(None).unwrap();
        assert_eq!(d.cmyk_separation(5), t, "an untagged CMYK document separates through the default CMYK");
    }

    #[test]
    fn pasted_pixels_convert_from_the_source_documents_profile() {
        let adobe = Profile::builtin("Adobe RGB (1998)").unwrap();
        let mut src = Document::new(4, 4, 8).unwrap();
        src.assign_profile(Some(&adobe)).unwrap();
        let icc = src.pixels_profile_icc();
        assert_eq!(Profile::parse(&icc).unwrap().space, Space::Rgb);
        // The same numbers converted by Convert to Profile are the expected paste.
        let mut want = src.clone();
        put_px(&mut want, 1, 0, 0, [100, 150, 50, 255]);
        want.convert_to_profile(&Profile::builtin(SRGB).unwrap(), ConvertOpts::default()).unwrap();
        let dst = Document::new(4, 4, 8).unwrap();
        let got = dst.convert_rgba8(&[100, 150, 50, 255], &icc, ConvertOpts::default()).unwrap();
        assert_eq!(got, get_px(&want, 1, 0, 0).to_vec());
        assert_eq!(dst.convert_rgba8(&[100, 150, 50, 77], &dst.pixels_profile_icc(), ConvertOpts::default()).unwrap(), vec![100, 150, 50, 77], "same profile");
        let mut gray = Document::new(4, 4, 8).unwrap();
        gray.set_color_mode(&super::super::color_mode::ModeSpec::Gray).unwrap();
        gray.assign_profile(Some(&Profile::builtin("Dot Gain 20%").unwrap())).unwrap();
        let g = dst.convert_rgba8(&[128, 128, 128, 255], &gray.pixels_profile_icc(), ConvertOpts::default()).unwrap();
        // Dot Gain 20% gray 0.5 is linear 0.3; sRGB encodes that as 1.055 * 0.3^(1/2.4) - 0.055 = 0.584.
        assert_eq!(g, vec![149, 149, 149, 255]);
    }

    #[test]
    fn lab_table_is_icc_lab_d50_of_the_stored_srgb() {
        let mut d = Document::new(64, 64, 8).unwrap();
        assert!(d.lab_table(3).is_empty(), "RGB document");
        d.set_color_mode(&super::super::color_mode::ModeSpec::Lab).unwrap();
        let t = d.lab_table(3);
        assert_eq!(t.len(), 3 * 3 * 3 * 3);
        let at = |r: usize, g: usize, b: usize| {
            let v = &t[((r * 3 + g) * 3 + b) * 3..][..3];
            [v[0] as f64 * 100.0, v[1] as f64 * 255.0 - 128.0, v[2] as f64 * 255.0 - 128.0]
        };
        let near = |v: [f64; 3], e: [f64; 3]| v.iter().zip(e).all(|(a, b)| (a - b).abs() < 0.5);
        assert!(near(at(2, 2, 2), [100.0, 0.0, 0.0]), "white: {:?}", at(2, 2, 2));
        assert!(near(at(2, 0, 0), [54.29, 80.8, 69.9]), "red: {:?}", at(2, 0, 0));
        assert!(near(at(0, 0, 0), [0.0, 0.0, 0.0]), "black: {:?}", at(0, 0, 0));
    }

    #[test]
    fn convert_changes_numbers_and_keeps_the_look() {
        let mut d = Document::new(64, 64, 8).unwrap();
        put_px(&mut d, 1, 0, 0, [255, 0, 0, 255]);
        put_px(&mut d, 1, 1, 0, [30, 140, 220, 128]);
        let before = shown(&d, 1);
        let adobe = Profile::builtin("Adobe RGB (1998)").unwrap();
        assert!(d.convert_to_profile(&adobe, ConvertOpts::default()).unwrap());
        assert_eq!(get_px(&d, 1, 0, 0), [219, 0, 0, 255]);
        assert_eq!(get_px(&d, 1, 1, 0)[3], 128, "alpha stays");
        assert_eq!(d.profile().unwrap().name, "Adobe RGB (1998)");
        assert!(shown(&d, 0)[0] >= 254, "{:?}", shown(&d, 0));
        assert!(shown(&d, 1).iter().zip(before).all(|(a, b)| a.abs_diff(b) <= 2), "{:?} vs {before:?}", shown(&d, 1));
        assert!(!d.convert_to_profile(&adobe, ConvertOpts::default()).unwrap());

        let g = Profile::builtin("Gray Gamma 2.2").unwrap();
        assert!(d.convert_to_profile(&g, ConvertOpts::default()).unwrap());
        let p = get_px(&d, 1, 0, 0);
        assert!(d.vector.gray && p[0] == p[1] && p[1] == p[2], "{p:?}");
        assert!(d.convert_to_profile(&Profile::builtin(crate::icc::LAB).unwrap(), ConvertOpts::default()).is_err());
    }

    #[test]
    fn convert_maps_smart_object_sources_and_pattern_pixels_so_they_keep_their_look() {
        use serde_json::json;
        let mut d = Document::new(64, 64, 8).unwrap();
        let j = json!({ "name": "Placed", "link": { "type": "embedded", "id": "s" }, "source_blob": null, "source_size": [4, 4], "transform": [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0] });
        let id = d.place_smart(0, &j.to_string(), &[255u8, 0, 0, 255].repeat(16)).unwrap();
        let blob = d.blob_add(&[255u8, 0, 0, 255].repeat(4)).unwrap();
        d.set_document_m3(&json!({ "patterns": [{ "id": "p", "name": "P", "width": 2, "height": 2, "blob": blob }] }).to_string()).unwrap();
        let adobe = Profile::builtin("Adobe RGB (1998)").unwrap();
        assert!(d.convert_to_profile(&adobe, ConvertOpts::default()).unwrap());
        let src = d.smart(id).unwrap().source_tiles.get(0, 0).unwrap().px.rgba_f32(0).map(|c| (c * 255.0).round() as u8);
        assert_eq!(src, [219, 0, 0, 255], "the source");
        assert_eq!(get_px(&d, id, 0, 0), [219, 0, 0, 255], "the cache renders from it");
        assert!(shown(&d, 0)[0] >= 254, "{:?}", shown(&d, 0));
        let pe = &d.patterns[0];
        assert_ne!(pe.blob, blob, "a converted pattern gets a new blob");
        assert_eq!(d.blobs[&pe.blob][..4], [219, 0, 0, 255]);
        assert_eq!(d.blobs[&blob][..4], [255, 0, 0, 255], "the old blob is untouched");
        assert_eq!(reload(&d).manifest(), d.manifest());
    }

    #[test]
    fn convert_keeps_how_text_shape_fill_and_style_colors_look_and_adjustment_numbers() {
        use crate::content::{FillContent, SolidFill};
        use crate::path::ShapeData;
        use serde_json::json;
        let red = [255u8, 0, 0];
        let solid = |color| FillContent::Solid(SolidFill { color, intensity: 0.0 });
        let mut d = Document::new(64, 64, 8).unwrap();
        let fill = d.add_fill_layer(1, &json!({ "name": "f", "content": { "type": "solid", "color": red } }).to_string()).unwrap();
        let style = json!({
            "enabled": true, "scale": 1.0, "drop_shadows": [], "inner_shadows": [], "gradient_overlays": [], "pattern_overlays": [], "strokes": [],
            "color_overlays": [{ "present": true, "enabled": true, "blend": "normal", "opacity": 1.0, "color": red }],
            "outer_glow": null, "inner_glow": null, "bevel": null, "contour": null, "texture": null, "satin": null,
        });
        d.set_style(fill, &style.to_string()).unwrap();
        let shape = d.add_layer("s", fill).unwrap();
        d.node_mut(shape).unwrap().kind = Kind::Shape(Box::new(ShapeData { path: crate::geom::rect([1.0, 1.0, 9.0, 9.0], [0.0; 4]), live: None, fill: Some(solid(red)), stroke: None }));
        let text = d.add_layer("t", shape).unwrap();
        put_px(&mut d, text, 0, 0, [255, 0, 0, 255]);
        let mut data: crate::text::TextData = serde_json::from_value(super::super::m4_tests::text(json!({ "type": "point" }))).unwrap();
        data.runs[0].color = red;
        let n = d.node_mut(text).unwrap();
        let Kind::Pixel(cache) = std::mem::replace(&mut n.kind, Kind::Group(vec![])) else { unreachable!() };
        n.kind = Kind::Text(Box::new(Text { data, cache: Some(cache) }));
        let adj = d.add_layer("a", text).unwrap();
        d.node_mut(adj).unwrap().kind = Kind::Adjustment(serde_json::from_value(json!({ "kind": "photo_filter", "params": { "color": red, "density": 25.0, "preserve_luminosity": true } })).unwrap());

        assert!(d.convert_to_profile(&Profile::builtin("Adobe RGB (1998)").unwrap(), ConvertOpts::default()).unwrap());
        let conv = [219u8, 0, 0];
        let kind = |d: &Document, id: u32| d.node(id).unwrap().kind.clone();
        assert!(matches!(kind(&d, fill), Kind::Fill(FillContent::Solid(SolidFill { color, .. })) if color == conv));
        assert_eq!(d.node(fill).unwrap().style.as_ref().unwrap().color_overlays[0].color, conv);
        let Kind::Shape(s) = kind(&d, shape) else { unreachable!() };
        assert!(matches!(s.fill, Some(FillContent::Solid(SolidFill { color, .. })) if color == conv));
        let Kind::Text(t) = kind(&d, text) else { unreachable!() };
        assert_eq!(t.data.runs[0].color, conv);
        let cached = t.cache.as_ref().unwrap().get(0, 0).unwrap().px.rgba_f32(0);
        assert_eq!(cached.map(|v| (v * 255.0).round() as u8), [219, 0, 0, 255], "the rendered text converts with its color");
        let Kind::Adjustment(a) = kind(&d, adj) else { unreachable!() };
        assert_eq!(serde_json::to_value(&a).unwrap()["params"]["color"], json!(red), "adjustment layers keep their numbers");
    }

    #[test]
    fn profile_files_are_stored_in_the_manifest() {
        let mut d = Document::new(8, 8, 8).unwrap();
        let bytes = Profile::builtin("Display P3").unwrap().icc().unwrap();
        let p = Profile::parse(&bytes).unwrap();
        d.assign_profile(Some(&p)).unwrap();
        let e = reload(&d);
        assert_eq!(e.profile().unwrap().icc.as_deref().map(b64_decode).unwrap().unwrap(), bytes);
        assert_eq!(e.profile_icc(), bytes);
        assert_eq!(b64_decode(&b64_encode(&[1, 2, 3, 4, 5])).unwrap(), [1, 2, 3, 4, 5]);
        let mut bad = d.manifest();
        bad = bad.replace(&*d.profile().unwrap().icc.clone().unwrap(), "QUJD");
        assert!(Document::from_manifest(&bad).is_err(), "a broken profile file is refused");
    }

    #[test]
    fn dither_noise_has_no_column_pattern() {
        let mut d = Document::new(64, 64, 8).unwrap();
        d.fill(1, Target::Pixels, 200, 50, 10, 255).unwrap();
        d.assign_profile(Some(&Profile::builtin("Adobe RGB (1998)").unwrap())).unwrap();
        let o = ConvertOpts { dither: true, ..ConvertOpts::default() };
        d.convert_to_profile(&Profile::builtin(crate::icc::SRGB).unwrap(), o).unwrap();
        let (mut vert, mut horiz) = (0, 0);
        for y in 0..63 {
            for x in 0..63 {
                let p = get_px(&d, 1, x, y)[0];
                vert += (p != get_px(&d, 1, x, y + 1)[0]) as u32;
                horiz += (p != get_px(&d, 1, x + 1, y)[0]) as u32;
            }
        }
        assert!(vert > 0 && horiz > 0 && vert.abs_diff(horiz) * 4 < vert.max(horiz), "vertical {vert} vs horizontal {horiz} changes");
    }

    #[test]
    fn linear_twin_keeps_primaries_with_a_linear_curve() {
        let mut d = Document::new(4, 4, 32).unwrap();
        let t = d.linear_twin().expect("untagged RGB stores sRGB numbers");
        assert_eq!(t.name, "sRGB IEC61966-2.1 (Linear RGB Profile)");
        let back = Profile::parse(&t.icc().unwrap()).unwrap();
        assert_eq!(back.trc.as_ref().unwrap()[0].eval(0.5), 0.5);
        let (a, b) = (back.colorants.unwrap(), Profile::builtin(SRGB).unwrap().colorants.unwrap());
        assert!((0..9).all(|i| (a[i / 3][i % 3] - b[i / 3][i % 3]).abs() < 1e-4), "{a:?} vs {b:?}");
        let mut px = [0.5f32, 1.0, 2.0, 0.5];
        d.to_linear_f32(&mut px);
        assert!((px[0] - 0.21404).abs() < 1e-4 && px[1] == 1.0 && px[2] > 4.9 && px[3] == 0.5, "{px:?}");

        d.assign_profile(Some(&t)).unwrap();
        assert!(d.linear_twin().is_none(), "already linear");
        let mut same = [0.5f32, 0.5, 0.5, 1.0];
        d.to_linear_f32(&mut same);
        assert_eq!(same, [0.5, 0.5, 0.5, 1.0]);

        let mut g = Document::new(4, 4, 32).unwrap();
        g.convert_mode(true).unwrap();
        g.assign_profile(Some(&Profile::builtin("Dot Gain 20%").unwrap())).unwrap();
        let t = g.linear_twin().unwrap();
        assert_eq!((t.name.as_str(), t.space), ("Linear Grayscale Profile", Space::Gray));
        let mut px = [0.5f32, 0.5, 0.5, 1.0];
        g.to_linear_f32(&mut px);
        let want = Profile::builtin("Dot Gain 20%").unwrap().gray_trc.unwrap().eval(0.5) as f32;
        assert!((px[0] - want).abs() < 1e-6 && px[1] == px[0] && px[2] == px[0], "{px:?}");
    }

    #[test]
    fn gray_rgb_icc_is_an_rgb_profile_with_the_gray_tone_curve_and_a_neutral_axis() {
        let mut g = Document::new(4, 4, 8).unwrap();
        assert!(g.gray_rgb_icc().is_empty(), "RGB documents have none");
        g.convert_mode(true).unwrap();
        g.assign_profile(Some(&Profile::builtin("Dot Gain 20%").unwrap())).unwrap();
        let p = Profile::parse(&g.gray_rgb_icc()).unwrap();
        assert_eq!((p.space, p.name.as_str()), (Space::Rgb, "Dot Gain 20%"));
        let want = Profile::builtin("Dot Gain 20%").unwrap().gray_trc.unwrap().eval(0.5);
        assert!(p.trc.as_ref().unwrap().iter().all(|c| (c.eval(0.5) - want).abs() < 2e-3), "{want}");
        let m = p.colorants.unwrap();
        let white = [0, 1, 2].map(|r| m[r][0] + m[r][1] + m[r][2]);
        assert!((0..3).all(|i| (white[i] - crate::icc::D50[i]).abs() < 1e-3), "{white:?}");
    }

    #[test]
    fn blend_rgb_colors_using_gamma_blends_in_the_chosen_gamma() {
        // Black at 50 % opacity over white, with an Invert adjustment at 0 % above it.
        let build = |depth: u8| {
            let mut d = Document::new(64, 64, depth).unwrap();
            d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
            let top = d.add_layer("top", 1).unwrap();
            d.fill(top, Target::Pixels, 0, 0, 0, 255).unwrap();
            d.set_props(top, r#"{"opacity":0.5}"#).unwrap();
            let a = d.add_special(top, r#"{"name":"Invert","adjustment":{"kind":"invert","params":{}}}"#).unwrap();
            d.set_props(a, r#"{"opacity":0.0}"#).unwrap();
            d
        };
        let px = |d: &Document| d.flatten_tile_rgba8(0, 0).unwrap()[..4].to_vec();
        let d = build(8);
        let off = px(&d);
        let prog = d.display_program(0, 0, 0, &[]).unwrap();
        assert!(off[..3].iter().all(|&v| v.abs_diff(128) <= 1), "{off:?}");

        set_blend_gamma(1.0);
        // Linear 0.5 encoded as sRGB: 1.055 * 0.5^(1/2.4) - 0.055 = 0.7354.
        for d in [build(8), build(16)] {
            let lin = px(&d);
            assert!(lin[..3].iter().all(|&v| v.abs_diff(188) <= 1) && lin[3] == 255, "{lin:?}");
        }
        assert!(d.display_program(0, 0, 0, &[]).is_err(), "the GPU path draws CPU tiles");
        let mut gray = build(8);
        gray.convert_mode(true).unwrap();
        assert!(px(&gray)[0].abs_diff(128) <= 1, "Grayscale documents do not blend RGB colors");

        set_blend_gamma(0.0);
        assert_eq!(px(&d), off, "off is unchanged");
        assert_eq!(d.display_program(0, 0, 0, &[]).unwrap(), prog);
    }
}
