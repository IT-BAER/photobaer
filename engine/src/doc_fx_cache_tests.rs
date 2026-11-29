//! Layer effects cached in layer space: a moved layer reuses its effect planes, and every tile
//! matches the per-document-tile path (`FX_LEGACY`).

use super::compositor::{FX_LEGACY, FX_RENDERS, SHAPE_RASTERS, VECTOR_PLANES};
use super::*;
use serde_json::{json, Value};

const W: u32 = 600;
const H: u32 = 500;

fn contour() -> Value {
    json!({ "name": "Linear", "points": [[0.0, 0.0], [255.0, 255.0]], "mode": "point", "anti_alias": false })
}

fn gradient(align: bool) -> Value {
    json!({
        "gradient": {
            "method": "classic",
            "color_stops": [
                { "position": 0.0, "color": [255, 0, 0], "midpoint": 0.5 },
                { "position": 1.0, "color": [0, 0, 255], "midpoint": 0.5 }
            ],
            "opacity_stops": [
                { "position": 0.0, "opacity": 1.0, "midpoint": 0.5 },
                { "position": 1.0, "opacity": 0.5, "midpoint": 0.5 }
            ]
        },
        "style": "linear", "angle": 30.0, "scale": 1.0, "reverse": false, "dither": false,
        "align_with_layer": align, "offset": [0.0, 0.0]
    })
}

fn pattern(linked: bool) -> Value {
    json!({ "pattern_id": "p", "scale": 1.0, "angle": 0.0, "linked": linked, "offset": [0.0, 0.0] })
}

fn shadow(noise: f64) -> Value {
    json!({
        "present": true, "enabled": true, "blend": "multiply", "opacity": 0.75, "color": [0, 0, 0],
        "use_global_light": true, "angle": 120.0, "distance": 4.0, "spread": 0.2, "size": 6.0,
        "contour": contour(), "noise": noise, "knocks_out": false
    })
}

fn glow(technique: &str, source: &str) -> Value {
    json!({
        "present": true, "enabled": true, "blend": "screen", "opacity": 0.8,
        "fill": { "type": "color", "color": [255, 255, 0] }, "technique": technique, "spread": 0.1,
        "size": 6.0, "range": 0.5, "jitter": 0.0, "noise": 0.0, "contour": contour(), "source": source
    })
}

fn stroke(position: &str, fill: Value) -> Value {
    json!({
        "present": true, "enabled": true, "size": 3.0, "position": position, "blend": "normal",
        "opacity": 1.0, "overprint": false, "fill": fill
    })
}

fn bevel(style: &str, technique: &str) -> Value {
    json!({
        "present": true, "enabled": true, "style": style, "technique": technique, "depth": 1.0,
        "direction": "up", "size": 5.0, "soften": 1.0, "use_global_light": true, "angle": 60.0,
        "altitude": 30.0, "gloss_contour": contour(), "highlight_blend": "screen",
        "highlight_color": [255, 255, 255], "highlight_opacity": 0.75, "shadow_blend": "multiply",
        "shadow_color": [0, 0, 0], "shadow_opacity": 0.75
    })
}

/// A style with no effects, then `f`.
fn style(f: impl Fn(&mut Value)) -> String {
    let mut s = json!({
        "enabled": true, "scale": 1.0, "drop_shadows": [], "inner_shadows": [], "color_overlays": [],
        "gradient_overlays": [], "pattern_overlays": [], "strokes": [], "outer_glow": null, "inner_glow": null,
        "bevel": null, "contour": null, "texture": null, "satin": null
    });
    f(&mut s);
    s.to_string()
}

fn overlay(v: Value, key: &str) -> Value {
    let mut o = json!({ "present": true, "enabled": true, "blend": "normal", "opacity": 0.7 });
    o[key] = v;
    o
}

/// Every effect alone, some together, and the cases that stay on the per-tile path.
fn styles() -> Vec<(&'static str, String)> {
    let mut grad = gradient(true);
    grad["type"] = "gradient".into();
    let mut pat = pattern(true);
    pat["type"] = "pattern".into();
    vec![
        ("drop shadow", style(|s| s["drop_shadows"] = json!([shadow(0.0)]))),
        ("outer glow precise", style(|s| s["outer_glow"] = glow("precise", "edge"))),
        ("outer glow softer", style(|s| s["outer_glow"] = glow("softer", "edge"))),
        ("inner glow center", style(|s| s["inner_glow"] = glow("precise", "center"))),
        ("stroke outside", style(|s| s["strokes"] = json!([stroke("outside", json!({ "type": "solid", "color": [0, 128, 0] }))]))),
        ("stroke inside gradient", style(|s| s["strokes"] = json!([stroke("inside", grad.clone())]))),
        ("stroke center pattern", style(|s| s["strokes"] = json!([stroke("center", pat.clone())]))),
        ("bevel inner smooth", style(|s| s["bevel"] = bevel("inner", "smooth"))),
        ("bevel outer chisel", style(|s| s["bevel"] = bevel("outer", "chisel_hard"))),
        ("satin", style(|s| {
            s["satin"] = json!({
                "present": true, "enabled": true, "blend": "multiply", "opacity": 0.5, "color": [0, 0, 0],
                "angle": 19.0, "distance": 5.0, "size": 6.0, "contour": contour(), "invert": false
            })
        })),
        ("color overlay", style(|s| s["color_overlays"] = json!([overlay(json!([0, 200, 0]), "color")]))),
        ("gradient overlay aligned", style(|s| s["gradient_overlays"] = json!([overlay(gradient(true), "gradient")]))),
        ("pattern overlay linked", style(|s| s["pattern_overlays"] = json!([overlay(pattern(true), "pattern")]))),
        ("shadow, gradient, stroke", style(|s| {
            s["drop_shadows"] = json!([shadow(0.0)]);
            s["gradient_overlays"] = json!([overlay(gradient(true), "gradient")]);
            s["strokes"] = json!([stroke("outside", json!({ "type": "solid", "color": [0, 0, 0] }))]);
        })),
        // Read the absolute position: these stay on the per-tile path.
        ("noise", style(|s| s["drop_shadows"] = json!([shadow(0.4)]))),
        ("gradient overlay on the document", style(|s| s["gradient_overlays"] = json!([overlay(gradient(false), "gradient")]))),
        ("pattern overlay unlinked", style(|s| s["pattern_overlays"] = json!([overlay(pattern(false), "pattern")]))),
        ("inner shadow", style(|s| s["inner_shadows"] = json!([shadow(0.0)]))),
    ]
}

/// A soft-edged, colored ellipse of 140 x 110 px at (60, 50) on a layer above a white background.
fn doc_with(style: &str) -> (Document, u32) {
    let mut d = Document::new(W, H, 8).unwrap();
    d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
    let id = d.add_layer("fx", 1).unwrap();
    let (w, h) = (140usize, 110usize);
    let mut px = vec![0u8; w * h * 4];
    for y in 0..h {
        for x in 0..w {
            let (u, v) = ((x as f64 + 0.5) / w as f64 * 2.0 - 1.0, (y as f64 + 0.5) / h as f64 * 2.0 - 1.0);
            let r = (u * u + v * v).sqrt();
            let a = ((1.0 - r) * 12.0).clamp(0.0, 1.0);
            let o = (y * w + x) * 4;
            px[o..o + 4].copy_from_slice(&[(x * 255 / w) as u8, (y * 255 / h) as u8, 90, (a * 255.0).round() as u8]);
        }
    }
    d.put_rgba8(id, 60, 50, w as u32, h as u32, &px).unwrap();
    let pat: Vec<u8> = (0..16 * 16).flat_map(|i| [(i * 13 % 256) as u8, (i * 7 % 256) as u8, 40, 255]).collect();
    let blob = d.blob_add(&pat).unwrap();
    d.set_document_m3(&json!({ "patterns": [{ "id": "p", "name": "P", "width": 16, "height": 16, "blob": blob }] }).to_string())
        .unwrap();
    d.set_style(id, style).unwrap();
    (d, id)
}

/// Every tile of levels 0-3 as premultiplied f32, through the layer-space path or the legacy one.
fn render(d: &Document, legacy: bool) -> Vec<Vec<f32>> {
    FX_LEGACY.with(|c| c.set(legacy));
    let mut out = Vec::new();
    for level in 0..4 {
        let (nx, ny) = d.level_tiles(level);
        for ty in 0..ny {
            for tx in 0..nx {
                out.push(Document::run_program(&d.program(level, tx, ty).unwrap()));
            }
        }
    }
    FX_LEGACY.with(|c| c.set(false));
    out
}

fn assert_same(new: &[Vec<f32>], old: &[Vec<f32>], what: &str) {
    for (t, (a, b)) in new.iter().zip(old).enumerate() {
        if let Some(i) = (0..a.len()).find(|&i| a[i].to_bits() != b[i].to_bits()) {
            let max = a.iter().zip(b).map(|(x, y)| (x - y).abs()).fold(0.0f32, f32::max);
            panic!("{what}: tile #{t} differs first at float {i} ({} vs {}), max diff {max}", a[i], b[i]);
        }
    }
}

// Cumulative moves: odd offsets, a whole tile, partly off the right and bottom edges, then off the top left.
const MOVES: [(i32, i32); 6] = [(37, 13), (-21, 77), (256, 0), (5, -3), (300, 280), (-760, -500)];

#[test]
fn a_moved_layer_reuses_its_effect_planes() {
    for name in ["shadow, gradient, stroke", "drop shadow", "stroke outside"] {
        moved_layer_reuses(name);
    }
}

fn moved_layer_reuses(name: &str) {
    let (mut d, id) = doc_with(&styles().into_iter().find(|s| s.0 == name).unwrap().1);
    render(&d, false);
    for (dx, dy) in [(37, 13), (256, 0), (-5, 3)] {
        d.offset_layer(id, dx, dy).unwrap();
        FX_RENDERS.with(|c| c.set(0));
        let (nx, ny) = d.level_tiles(0);
        for ty in 0..ny {
            for tx in 0..nx {
                Document::run_program(&d.program(0, tx, ty).unwrap());
            }
        }
        assert_eq!(FX_RENDERS.with(|c| c.get()), 0, "{name} moved by ({dx}, {dy}): no effect plane renders again");
    }
}

#[test]
fn layer_space_effects_match_the_per_tile_path_after_moves() {
    for (name, s) in styles() {
        let (mut d, id) = doc_with(&s);
        assert_same(&render(&d, false), &render(&d, true), name);
        for (dx, dy) in MOVES {
            d.offset_layer(id, dx, dy).unwrap();
            assert_same(&render(&d, false), &render(&d, true), &format!("{name} after ({dx}, {dy})"));
        }
    }
}

#[test]
fn masks_and_layer_options_match_the_per_tile_path() {
    let base = styles().into_iter().find(|s| s.0 == "shadow, gradient, stroke").unwrap().1;
    let cases: Vec<(&str, Box<dyn Fn(&mut Document, u32)>)> = vec![
        ("raster mask hiding effects", Box::new(|d, id| {
            d.add_mask(id, true).unwrap();
            let m: Vec<u8> = (0..TILE * TILE).map(|i| (255 - (i % TILE) * 255 / TILE) as u8).collect();
            d.set_mask_tile8(id, 0, 0, &m).unwrap();
            let mut b = serde_json::to_value(Blending::default()).unwrap();
            b["layer_mask_hides_effects"] = true.into();
            d.set_blending(id, &b.to_string()).unwrap();
        })),
        ("transparent shapes off", Box::new(|d, id| {
            let mut b = serde_json::to_value(Blending::default()).unwrap();
            b["transparency_shapes"] = false.into();
            d.set_blending(id, &b.to_string()).unwrap();
        })),
        ("knockout", Box::new(|d, id| {
            let mut b = serde_json::to_value(Blending::default()).unwrap();
            b["knockout"] = "shallow".into();
            d.set_blending(id, &b.to_string()).unwrap();
        })),
        ("vector mask", Box::new(|d, id| {
            let p = |x: f64, y: f64| json!([x, y, x, y, x, y]);
            let vm = json!({
                "path": { "fill_rule": "nonzero", "subpaths": [
                    { "closed": true, "op": "combine", "points": [p(70.0, 55.0), p(180.0, 60.0), p(150.0, 150.0), p(65.0, 140.0)] }
                ] },
                "enabled": true, "linked": true, "inverted": false, "density": 1.0, "feather": 2.0
            });
            d.set_vector_mask(id, &vm.to_string()).unwrap();
        })),
        ("vector mask feathered past the cap, inverted", Box::new(|d, id| d.set_vector_mask(id, &vector_mask(80.0, true)).unwrap())),
        ("vector mask, no feather", Box::new(|d, id| d.set_vector_mask(id, &vector_mask(0.0, false)).unwrap())),
        ("fill 0.5 in multiply", Box::new(|d, id| d.set_props(id, r#"{"fill":0.5,"blend":"multiply"}"#).unwrap())),
    ];
    for (name, setup) in cases {
        let (mut d, id) = doc_with(&base);
        setup(&mut d, id);
        assert_same(&render(&d, false), &render(&d, true), name);
        for (dx, dy) in MOVES {
            d.offset_layer(id, dx, dy).unwrap();
            assert_same(&render(&d, false), &render(&d, true), &format!("{name} after ({dx}, {dy})"));
        }
    }
}

#[test]
fn a_moved_vector_masked_layer_reuses_its_effect_planes() {
    let shadow = styles().into_iter().find(|s| s.0 == "drop shadow").unwrap().1;
    let pixel = |s: &str| doc_with(s);
    for (kind, make) in [("pixel", &pixel as &dyn Fn(&str) -> (Document, u32)), ("shape", &shape_doc)] {
        for feather in [0.0, 2.0] {
            let (mut d, id) = make(&shadow);
            d.set_vector_mask(id, &vector_mask(feather, false)).unwrap();
            assert_same(&render(&d, false), &render(&d, true), &format!("{kind} feather {feather}"));
            let moves = [(37, 13), (256, 0), (-5, 3)];
            for (i, &(dx, dy)) in moves.iter().enumerate() {
                d.offset_layer(id, dx, dy).unwrap();
                let renders = level0_renders(&d);
                assert_eq!(renders, 0, "{kind} feather {feather} moved by ({dx}, {dy}): no effect plane renders again");
                // The same moves on a new document: nothing cached.
                let (mut fresh, fid) = make(&shadow);
                fresh.set_vector_mask(fid, &vector_mask(feather, false)).unwrap();
                moves[..=i].iter().for_each(|&(mx, my)| fresh.offset_layer(fid, mx, my).unwrap());
                let what = format!("{kind} feather {feather} after ({dx}, {dy})");
                assert_same(&level0(&d, false), &level0(&fresh, false), &what);
                assert_same(&render(&d, false), &render(&d, true), &what);
            }
        }
    }
}

// Level 0 tiles after a move of a 2000 x 2000 px vector-masked layer with a drop shadow: per document
// tile (the path vector-masked layers took before) and from layer-space windows.
// cargo test --release --manifest-path engine/Cargo.toml bench_vector_masked_move -- --ignored --nocapture
#[test]
#[ignore = "timing guide, not a gate"]
fn bench_vector_masked_move() {
    use std::time::Instant;
    let p = |x: f64, y: f64| json!([x, y, x, y, x, y]);
    let vm = json!({
        "path": { "fill_rule": "nonzero", "subpaths": [
            { "closed": true, "op": "combine", "points": [p(210.3, 160.7), p(2050.13, 230.9), p(1900.77, 2010.41), p(150.2, 1800.6)] }
        ] },
        "enabled": true, "linked": true, "inverted": false, "density": 1.0, "feather": 0.0
    })
    .to_string();
    for legacy in [true, false] {
        let mut d = Document::new(2400, 2400, 8).unwrap();
        d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
        let id = d.add_layer("big", 1).unwrap();
        let n = 2000usize;
        let px: Vec<u8> = (0..n * n).flat_map(|i| [(i % 251) as u8, (i / n % 253) as u8, 9, 255]).collect();
        d.put_rgba8(id, 100, 100, n as u32, n as u32, &px).unwrap();
        d.set_style(id, &styles().into_iter().find(|s| s.0 == "drop shadow").unwrap().1).unwrap();
        d.set_vector_mask(id, &vm).unwrap();
        level0(&d, legacy);
        let mut ms: Vec<f64> = (0..5)
            .map(|i| {
                d.offset_layer(id, if i % 2 == 0 { 37 } else { -21 }, 13).unwrap();
                let t = Instant::now();
                level0(&d, legacy);
                t.elapsed().as_secs_f64() * 1000.0
            })
            .collect();
        ms.sort_by(f64::total_cmp);
        let (nx, ny) = d.level_tiles(0);
        println!("bench_vector_masked_move: {}: {:.1} ms for {} tiles after a move", if legacy { "per tile" } else { "layer space" }, ms[ms.len() / 2], nx * ny);
    }
}

/// A linked vector mask over a quad around `doc_with`'s ellipse, at fractional points.
fn vector_mask(feather: f64, inverted: bool) -> String {
    let p = |x: f64, y: f64| json!([x, y, x, y, x, y]);
    json!({
        "path": { "fill_rule": "nonzero", "subpaths": [
            { "closed": true, "op": "combine", "points": [p(70.25, 55.5), p(180.75, 60.0), p(150.5, 150.25), p(65.0, 140.75)] }
        ] },
        "enabled": true, "linked": true, "inverted": inverted, "density": 0.9, "feather": feather
    })
    .to_string()
}

/// The tiles of `level` and the effect plane renders they took.
fn level_renders(d: &Document, level: u32, legacy: bool) -> (Vec<Vec<f32>>, usize) {
    FX_LEGACY.with(|c| c.set(legacy));
    FX_RENDERS.with(|c| c.set(0));
    let (nx, ny) = d.level_tiles(level);
    let out = (0..ny).flat_map(|ty| (0..nx).map(move |tx| (tx, ty))).map(|(tx, ty)| Document::run_program(&d.program(level, tx, ty).unwrap())).collect();
    FX_LEGACY.with(|c| c.set(false));
    (out, fx_renders())
}

// Vector masks feathered past `FEATHER_MAX` (80 px: 80 and 40 level px at levels 0 and 1) or reaching
// past the canvas edge: a move by whole level px reuses every effect window, and every tile after
// any move equals a new document's with the same moves and nothing cached, and the per-tile path.
#[test]
fn vector_masks_past_the_feather_cap_or_the_canvas_edge_reuse_their_planes_after_moves() {
    let shadow = styles().into_iter().find(|s| s.0 == "drop shadow").unwrap().1;
    let p = |x: f64, y: f64| json!([x, y, x, y, x, y]);
    // The ellipse moved into the top left corner under a quad that reaches past the canvas.
    let edge = |feather: f64| {
        json!({
            "path": { "fill_rule": "nonzero", "subpaths": [
                { "closed": true, "op": "combine", "points": [p(-20.25, -10.5), p(130.75, 2.0), p(120.5, 110.25), p(3.0, 100.75)] }
            ] },
            "enabled": true, "linked": true, "inverted": false, "density": 0.9, "feather": feather
        })
        .to_string()
    };
    let pixel = |s: &str| doc_with(s);
    let makes: [(&str, &dyn Fn(&str) -> (Document, u32)); 2] = [("pixel", &pixel), ("shape", &shape_doc)];
    for (kind, make) in makes {
        for (feather, at_edge) in [(80.0, false), (2.0, true), (80.0, true)] {
            let setup = || {
                let (mut d, id) = make(&shadow);
                if at_edge {
                    d.offset_layer(id, -55, -45).unwrap();
                    d.set_vector_mask(id, &edge(feather)).unwrap();
                } else {
                    d.set_vector_mask(id, &vector_mask(feather, false)).unwrap();
                }
                (d, id)
            };
            for level in [0, 1] {
                for moves in [[(4, 2), (-2, 6)], [(3, -1), (-5, 7)]] {
                    let (mut d, id) = setup();
                    level_renders(&d, level, false);
                    for (i, &(dx, dy)) in moves.iter().enumerate() {
                        d.offset_layer(id, dx, dy).unwrap();
                        let what = format!("{kind} feather {feather} at edge {at_edge}, level {level}, after {:?}", &moves[..=i]);
                        let (tiles, renders) = level_renders(&d, level, false);
                        if level == 0 || (dx % 2 == 0 && dy % 2 == 0) {
                            assert_eq!(renders, 0, "{what}: no effect plane renders again");
                        }
                        let (mut fresh, fid) = setup();
                        moves[..=i].iter().for_each(|&(mx, my)| fresh.offset_layer(fid, mx, my).unwrap());
                        assert_same(&tiles, &level_renders(&fresh, level, false).0, &format!("{what}, vs nothing cached"));
                        assert_same(&tiles, &level_renders(&fresh, level, true).0, &format!("{what}, vs the per-tile path"));
                    }
                }
            }
        }
    }
}

/// `doc_with`'s ellipse and a second, partly transparent pixel layer in a group that carries `s`.
fn group_doc(s: &str) -> (Document, u32) {
    let (mut d, a) = doc_with(&style(|_| {}));
    let b = d.add_layer("b", a).unwrap();
    let px: Vec<u8> = (0..60 * 40).flat_map(|i| [20, (i % 60 * 4) as u8, 200, if i % 7 == 0 { 0 } else { 255 }]).collect();
    d.put_rgba8(b, 150, 120, 60, 40, &px).unwrap();
    let g = d.add_group("g", b).unwrap();
    d.move_node(a, g, 0).unwrap();
    d.move_node(b, g, 1).unwrap();
    d.set_style(g, s).unwrap();
    (d, g)
}

/// Moves a group as the Move tool does: every pixel, smart, shape and text layer in it.
fn offset_group(d: &mut Document, g: u32, dx: i32, dy: i32) {
    fn leaves(n: &Node, out: &mut Vec<u32>) {
        match &n.kind {
            Kind::Group(c) => c.iter().for_each(|c| leaves(c, out)),
            Kind::Pixel(_) | Kind::Smart(_) | Kind::Shape(_) | Kind::Text(_) => out.push(n.id),
            _ => {}
        }
    }
    let mut ids = Vec::new();
    leaves(d.node(g).unwrap(), &mut ids);
    ids.into_iter().for_each(|id| d.offset_layer(id, dx, dy).unwrap());
}

fn level0_renders(d: &Document) -> usize {
    FX_RENDERS.with(|c| c.set(0));
    let (nx, ny) = d.level_tiles(0);
    (0..ny).for_each(|ty| (0..nx).for_each(|tx| drop(Document::run_program(&d.program(0, tx, ty).unwrap()))));
    fx_renders()
}

#[test]
fn group_effects_match_the_per_tile_path_after_moves() {
    for (name, s) in styles() {
        let (mut d, g) = group_doc(&s);
        assert_same(&render(&d, false), &render(&d, true), &format!("group {name}"));
        for (dx, dy) in MOVES {
            offset_group(&mut d, g, dx, dy);
            assert_same(&render(&d, false), &render(&d, true), &format!("group {name} after ({dx}, {dy})"));
        }
    }
    // A group mask and a vector mask stay put while the content moves; a masked fill inside covers the canvas.
    let base = styles().into_iter().find(|s| s.0 == "shadow, gradient, stroke").unwrap().1;
    let cases: Vec<(&str, Box<dyn Fn(&mut Document, u32)>)> = vec![
        ("group mask", Box::new(|d, g| {
            d.add_mask(g, true).unwrap();
            let m: Vec<u8> = (0..TILE * TILE).map(|i| (255 - (i % TILE) * 255 / TILE) as u8).collect();
            d.set_mask_tile8(g, 0, 0, &m).unwrap();
        })),
        ("group vector mask", Box::new(|d, g| d.set_vector_mask(g, &vector_mask(2.0, false)).unwrap())),
        ("fill layer in the group", Box::new(|d, g| {
            let Kind::Group(c) = &d.node(g).unwrap().kind else { unreachable!() };
            let top = c[c.len() - 1].id;
            let solid = json!({ "name": "Fill", "content": { "type": "solid", "color": [0, 90, 0] } }).to_string();
            let f = d.add_fill_layer(top, &solid).unwrap();
            d.set_props(f, r#"{"opacity":0.4}"#).unwrap();
        })),
        ("knockout group", Box::new(|d, g| {
            let mut b = serde_json::to_value(Blending::default()).unwrap();
            b["knockout"] = "shallow".into();
            d.set_blending(g, &b.to_string()).unwrap();
        })),
    ];
    for (name, setup) in cases {
        let (mut d, g) = group_doc(&base);
        setup(&mut d, g);
        assert_same(&render(&d, false), &render(&d, true), name);
        for (dx, dy) in MOVES {
            offset_group(&mut d, g, dx, dy);
            assert_same(&render(&d, false), &render(&d, true), &format!("{name} after ({dx}, {dy})"));
        }
    }
}

#[test]
fn a_moved_group_reuses_its_effect_planes() {
    for name in ["drop shadow", "stroke outside", "outer glow softer"] {
        let (mut d, g) = group_doc(&styles().into_iter().find(|s| s.0 == name).unwrap().1);
        render(&d, false);
        for (dx, dy) in [(37, 13), (256, 0), (-5, 3)] {
            offset_group(&mut d, g, dx, dy);
            assert_eq!(level0_renders(&d), 0, "group {name} moved by ({dx}, {dy}): no effect plane renders again");
        }
    }
}

/// A solid fill layer whose mask (hiding the rest of the canvas) shows a soft ellipse in tile (0, 0).
fn fill_doc(s: &str) -> (Document, u32) {
    let mut d = Document::new(W, H, 8).unwrap();
    d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
    d.select_rect(60.0, 50.0, 140.0, 110.0, Mode::New).unwrap();
    let solid = json!({ "name": "Fill", "content": { "type": "solid", "color": [30, 140, 200] } }).to_string();
    let f = d.add_fill_layer(1, &solid).unwrap();
    let pat: Vec<u8> = (0..16 * 16).flat_map(|i| [(i * 13 % 256) as u8, (i * 7 % 256) as u8, 40, 255]).collect();
    let blob = d.blob_add(&pat).unwrap();
    d.set_document_m3(&json!({ "patterns": [{ "id": "p", "name": "P", "width": 16, "height": 16, "blob": blob }] }).to_string())
        .unwrap();
    let m: Vec<u8> = (0..TILE * TILE)
        .map(|i| {
            let (u, v) = (((i % TILE) as f64 - 130.0) / 70.0, ((i / TILE) as f64 - 105.0) / 55.0);
            (((1.0 - u.hypot(v)) * 12.0).clamp(0.0, 1.0) * 255.0).round() as u8
        })
        .collect();
    d.set_mask_tile8(f, 0, 0, &m).unwrap();
    d.set_style(f, s).unwrap();
    (d, f)
}

#[test]
fn masked_fill_layer_effects_match_the_per_tile_path_after_mask_moves() {
    for (name, s) in styles() {
        let (mut d, f) = fill_doc(&s);
        assert_same(&render(&d, false), &render(&d, true), &format!("fill {name}"));
        for (dx, dy) in MOVES {
            d.offset_mask(f, dx, dy).unwrap();
            assert_same(&render(&d, false), &render(&d, true), &format!("fill {name} after ({dx}, {dy})"));
        }
    }
}

#[test]
fn a_masked_fill_layer_reuses_its_effect_planes_after_a_mask_move() {
    for name in ["drop shadow", "stroke outside", "outer glow softer"] {
        let (mut d, f) = fill_doc(&styles().into_iter().find(|s| s.0 == name).unwrap().1);
        render(&d, false);
        for (dx, dy) in [(37, 13), (256, 0), (-5, 3)] {
            d.offset_mask(f, dx, dy).unwrap();
            assert_eq!(level0_renders(&d), 0, "fill {name} mask moved by ({dx}, {dy}): no effect plane renders again");
        }
    }
}

// Level 0 tiles after a 1 px move of a group with a drop shadow: per document tile (the path groups
// took before) and from layer-space windows.
// cargo test --release --manifest-path engine/Cargo.toml bench_group_move -- --ignored --nocapture
#[test]
#[ignore = "timing guide, not a gate"]
fn bench_group_move() {
    use std::time::Instant;
    for legacy in [true, false] {
        let (mut d, id) = inner_doc();
        d.set_style(id, &style(|_| {})).unwrap();
        d.set_blending(id, &serde_json::to_string(&Blending::default()).unwrap()).unwrap();
        let g = d.add_group("g", id).unwrap();
        d.move_node(id, g, 0).unwrap();
        d.set_style(g, &styles().into_iter().find(|s| s.0 == "drop shadow").unwrap().1).unwrap();
        level0(&d, legacy);
        let mut ms: Vec<f64> = (0..8)
            .map(|i| {
                offset_group(&mut d, g, if i % 2 == 0 { 1 } else { -1 }, 0);
                let t = Instant::now();
                level0(&d, legacy);
                t.elapsed().as_secs_f64() * 1000.0
            })
            .collect();
        ms.sort_by(f64::total_cmp);
        let (nx, ny) = d.level_tiles(0);
        println!("bench_group_move: {}: {:.1} ms for {} tiles after a 1 px move", if legacy { "per tile" } else { "layer space" }, ms[ms.len() / 2], nx * ny);
    }
}

/// A 900 x 700 px pixel layer at (150, 120) on a 1400 x 1100 canvas.
fn big_doc(style: &str) -> (Document, u32) {
    let mut d = Document::new(1400, 1100, 8).unwrap();
    let id = d.add_layer("big", 1).unwrap();
    let (w, h) = (900usize, 700usize);
    let px: Vec<u8> = (0..w * h).flat_map(|i| [(i % 251) as u8, (i / w % 253) as u8, 9, if (i % w + i / w) % 97 < 80 { 255 } else { 0 }]).collect();
    d.put_rgba8(id, 150, 120, w as u32, h as u32, &px).unwrap();
    d.set_style(id, style).unwrap();
    (d, id)
}

#[test]
fn a_layer_over_many_tiles_reuses_its_effect_planes() {
    let (mut d, id) = big_doc(&styles().into_iter().find(|s| s.0 == "shadow, gradient, stroke").unwrap().1);
    let all = |d: &Document| {
        let (nx, ny) = d.level_tiles(0);
        (0..ny).flat_map(|ty| (0..nx).map(move |tx| (tx, ty))).map(|(tx, ty)| Document::run_program(&d.program(0, tx, ty).unwrap())).collect::<Vec<_>>()
    };
    all(&d);
    d.offset_layer(id, 37, 13).unwrap();
    FX_RENDERS.with(|c| c.set(0));
    let moved = all(&d);
    let renders = FX_RENDERS.with(|c| c.get());
    assert_same(&moved, &render(&d, true)[..moved.len()], "big layer");
    assert!(renders <= 8, "moved by (37, 13): only the windows at the new edge render, got {renders}");
}

#[test]
fn color_under_alpha_0_keeps_the_effect_planes_after_a_move() {
    // PSD layers keep color under alpha 0; tile (1, 0) holds only that, so a move may drop it.
    let s = styles().into_iter().find(|s| s.0 == "shadow, gradient, stroke").unwrap().1;
    let mut d = Document::new(W, H, 8).unwrap();
    let id = d.add_layer("psd", 1).unwrap();
    let (w, h) = (520usize, 300usize);
    let px: Vec<u8> = (0..w * h)
        .flat_map(|i| {
            let (x, y) = (i % w, i / w);
            let inside = (x as f64 - 100.0).hypot(y as f64 - 120.0) < 90.0;
            [200, (x % 256) as u8, (y % 256) as u8, if inside { 255 } else { 0 }]
        })
        .collect();
    d.put_rgba8(id, 0, 0, w as u32, h as u32, &px).unwrap();
    d.set_style(id, &s).unwrap();
    render(&d, false);
    for (dx, dy) in [(37, 13), (-5, 3)] {
        d.offset_layer(id, dx, dy).unwrap();
        FX_RENDERS.with(|c| c.set(0));
        let (nx, ny) = d.level_tiles(0);
        (0..ny).for_each(|ty| (0..nx).for_each(|tx| drop(Document::run_program(&d.program(0, tx, ty).unwrap()))));
        assert_eq!(FX_RENDERS.with(|c| c.get()), 0, "moved by ({dx}, {dy}): no effect plane renders again");
        assert_same(&render(&d, false), &render(&d, true), &format!("after ({dx}, {dy})"));
    }
}

/// An anti-aliased ellipse shape layer over 140 x 110 px at (60.5, 50.25) above a white background.
fn shape_doc(style: &str) -> (Document, u32) {
    let mut d = Document::new(W, H, 8).unwrap();
    d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
    let live = json!({ "type": "ellipse", "bounds": [60.5, 50.25, 200.5, 160.25] });
    let fill = json!({ "type": "solid", "color": [30, 140, 200] });
    let id = d.new_shape(&json!({ "name": "Ellipse", "live": live, "fill": fill, "stroke": null }).to_string()).unwrap();
    let pat: Vec<u8> = (0..16 * 16).flat_map(|i| [(i * 13 % 256) as u8, (i * 7 % 256) as u8, 40, 255]).collect();
    let blob = d.blob_add(&pat).unwrap();
    d.set_document_m3(&json!({ "patterns": [{ "id": "p", "name": "P", "width": 16, "height": 16, "blob": blob }] }).to_string())
        .unwrap();
    d.set_style(id, style).unwrap();
    (d, id)
}

#[test]
fn shape_layer_effects_match_the_per_tile_path_after_moves() {
    for (name, s) in styles() {
        let (mut d, id) = shape_doc(&s);
        assert_same(&render(&d, false), &render(&d, true), &format!("shape {name}"));
        for (dx, dy) in MOVES {
            d.offset_layer(id, dx, dy).unwrap();
            assert_same(&render(&d, false), &render(&d, true), &format!("shape {name} after ({dx}, {dy})"));
        }
    }
}

#[test]
fn a_moved_shape_layer_reuses_its_effect_planes() {
    for name in ["shadow, gradient, stroke", "drop shadow", "outer glow softer"] {
        let (mut d, id) = shape_doc(&styles().into_iter().find(|s| s.0 == name).unwrap().1);
        render(&d, false);
        for (dx, dy) in [(37, 13), (256, 0), (-5, 3)] {
            d.offset_layer(id, dx, dy).unwrap();
            FX_RENDERS.with(|c| c.set(0));
            let (nx, ny) = d.level_tiles(0);
            (0..ny).for_each(|ty| (0..nx).for_each(|tx| drop(Document::run_program(&d.program(0, tx, ty).unwrap()))));
            assert_eq!(FX_RENDERS.with(|c| c.get()), 0, "shape {name} moved by ({dx}, {dy}): no effect plane renders again");
        }
    }
}

#[test]
fn a_shape_stroke_past_the_path_bounds_matches_the_per_tile_path() {
    // Miter tips of a thick outside stroke on a sharp star reach far past the path bounds.
    // The largest valid miter limit must not overflow the reach to infinity.
    for (name, miter) in [("drop shadow", 20.0), ("outer glow softer", 20.0), ("drop shadow", f64::MAX)] {
        let (mut d, id) = shape_doc(&styles().into_iter().find(|s| s.0 == name).unwrap().1);
        let star = json!({ "type": "polygon", "bounds": [70.0, 40.0, 230.0, 200.0], "sides": 5, "star_inset": 0.85, "radius": 0.0 });
        let stroke = json!({ "enabled": true, "width": 14.0, "align": "outside", "cap": "butt", "join": "miter", "miter_limit": miter,
            "dash": [], "dash_offset": 0.0, "content": { "type": "solid", "color": [200, 40, 0] }, "opacity": 1.0, "blend": "normal" });
        d.set_shape(id, &json!({ "live": star, "fill": null, "stroke": stroke }).to_string()).unwrap();
        assert_same(&render(&d, false), &render(&d, true), &format!("star {name}"));
        for (dx, dy) in MOVES {
            d.offset_layer(id, dx, dy).unwrap();
            assert_same(&render(&d, false), &render(&d, true), &format!("star {name} after ({dx}, {dy})"));
        }
    }
}

/// An ellipse at odd fractional bounds on a 2000 x 1600 canvas, so most windows stay clear of the edges.
fn big_shape_doc(fill: Value, style: &str) -> (Document, u32) {
    let mut d = Document::new(2000, 1600, 8).unwrap();
    d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
    let pat: Vec<u8> = (0..16 * 16).flat_map(|i| [(i * 13 % 256) as u8, (i * 7 % 256) as u8, 40, 255]).collect();
    let blob = d.blob_add(&pat).unwrap();
    d.set_document_m3(&json!({ "patterns": [{ "id": "p", "name": "P", "width": 16, "height": 16, "blob": blob }] }).to_string())
        .unwrap();
    let live = json!({ "type": "ellipse", "bounds": [700.3, 600.7, 1300.1, 1050.9] });
    let id = d.new_shape(&json!({ "name": "Ellipse", "live": live, "fill": fill, "stroke": null }).to_string()).unwrap();
    d.set_style(id, style).unwrap();
    (d, id)
}

fn level0(d: &Document, legacy: bool) -> Vec<Vec<f32>> {
    FX_LEGACY.with(|c| c.set(legacy));
    let (nx, ny) = d.level_tiles(0);
    let out = (0..ny).flat_map(|ty| (0..nx).map(move |tx| (tx, ty))).map(|(tx, ty)| Document::run_program(&d.program(0, tx, ty).unwrap())).collect();
    FX_LEGACY.with(|c| c.set(false));
    out
}

#[test]
fn a_moved_shape_layer_reuses_its_rasters() {
    let solid = json!({ "type": "solid", "color": [30, 140, 200] });
    for name in ["drop shadow", "shadow, gradient, stroke"] {
        let (mut d, id) = big_shape_doc(solid.clone(), &styles().into_iter().find(|s| s.0 == name).unwrap().1);
        level0(&d, false);
        for (dx, dy) in [(37, 13), (-5, 3)] {
            d.offset_layer(id, dx, dy).unwrap();
            SHAPE_RASTERS.with(|c| c.set(0));
            FX_RENDERS.with(|c| c.set(0));
            let moved = level0(&d, false);
            let counts = (SHAPE_RASTERS.with(|c| c.get()), FX_RENDERS.with(|c| c.get()));
            assert_eq!(counts, (0, 0), "{name} moved by ({dx}, {dy}): no shape raster and no plane render");
            assert_same(&moved, &level0(&d, true), &format!("{name} after ({dx}, {dy})"));
        }
    }
}

#[test]
fn a_moved_pattern_shape_matches_the_per_tile_path() {
    // Pattern content is anchored at the document origin, so a move changes the pixels.
    let mut fill = pattern(true);
    fill["type"] = "pattern".into();
    let (mut d, id) = big_shape_doc(fill, &styles().into_iter().find(|s| s.0 == "drop shadow").unwrap().1);
    level0(&d, false);
    for (dx, dy) in [(37, 13), (-5, 3)] {
        d.offset_layer(id, dx, dy).unwrap();
        assert_same(&level0(&d, false), &level0(&d, true), &format!("pattern shape after ({dx}, {dy})"));
    }
}

// The Move tool's float: the 15 level 0 display tiles of a 1015 x 493 px view with only a styled layer
// visible and its effect planes cached, on the window grid and after a move off it.
// cargo test --release --manifest-path engine/Cargo.toml bench_float_tiles -- --ignored --nocapture
#[test]
#[ignore = "timing guide, not a gate"]
fn bench_float_tiles() {
    use std::time::Instant;
    let median = |mut v: Vec<f64>| {
        v.sort_by(f64::total_cmp);
        v[v.len() / 2]
    };
    for name in ["drop shadow", "shadow, gradient, stroke"] {
        let mut d = Document::new(2000, 1600, 8).unwrap();
        d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
        let id = d.add_layer("big", 1).unwrap();
        let (w, h) = (1500usize, 1200usize);
        let px: Vec<u8> = (0..w * h).flat_map(|i| [(i % 251) as u8, (i / w % 253) as u8, 9, if (i % w + i / w) % 97 < 80 { 255 } else { 0 }]).collect();
        d.put_rgba8(id, 150, 120, w as u32, h as u32, &px).unwrap();
        d.set_style(id, &styles().into_iter().find(|s| s.0 == name).unwrap().1).unwrap();
        d.set_props(1, r#"{"visible":false}"#).unwrap();
        // 1015 x 493 px at (300, 200): tiles 1..=5 x 0..=2.
        let tiles: Vec<(u32, u32)> = (0..3).flat_map(|ty| (1..6).map(move |tx| (tx, ty))).collect();
        for moved in [false, true] {
            if moved {
                d.offset_layer(id, 37, 13).unwrap();
            }
            tiles.iter().for_each(|&(tx, ty)| drop(d.display_tile(0, tx, ty).unwrap()));
            FX_RENDERS.with(|c| c.set(0));
            let (mut whole, mut prog, mut run, mut rest) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
            for _ in 0..40 {
                let t = Instant::now();
                tiles.iter().for_each(|&(tx, ty)| drop(d.display_tile(0, tx, ty).unwrap()));
                whole.push(t.elapsed().as_secs_f64() * 1000.0 / tiles.len() as f64);
                let (mut a, mut b, mut c) = (0.0, 0.0, 0.0);
                for &(tx, ty) in &tiles {
                    let t = Instant::now();
                    let p = d.program(0, tx, ty).unwrap();
                    a += t.elapsed().as_secs_f64();
                    let t = Instant::now();
                    let v = Document::run_program(&p);
                    b += t.elapsed().as_secs_f64();
                    let t = Instant::now();
                    drop(compositor::quantize_premul(&d.profile_map(d.mode_map(0, v))));
                    c += t.elapsed().as_secs_f64();
                }
                let per = 1000.0 / tiles.len() as f64;
                (prog.push(a * per), run.push(b * per), rest.push(c * per));
            }
            assert_eq!(fx_renders(), 0, "every plane comes from the cache");
            println!(
                "bench_float_tiles: {name}{}: {:.3} ms/tile (program {:.3}, run {:.3}, map and quantize {:.3})",
                if moved { ", moved" } else { "" }, median(whole), median(prog), median(run), median(rest)
            );
        }
        // Quantizing a display tile costs about what quantizing a plane of the same floats does.
        let v = Document::run_program(&d.program(0, 2, 1).unwrap());
        let time = |f: &dyn Fn()| {
            median((0..40).map(|_| (Instant::now(), f()).0.elapsed().as_secs_f64() * 1000.0).collect())
        };
        let tile = time(&|| drop(std::hint::black_box(compositor::quantize_premul(&v))));
        let plane = time(&|| drop(std::hint::black_box(Pixels::from_straight(8, &v))));
        println!("bench_float_tiles: {name}: quantizing a tile {tile:.3} ms, a plane {plane:.3} ms");
        assert!(tile < 2.0 * plane, "{name}: quantizing a tile takes {tile:.3} ms, a plane {plane:.3} ms");
    }
}

/// A 600 x 450 px layer with an inner and a drop shadow, knocking out shallow, at (700, 600) on a white
/// 2000 x 1600 canvas: every effect window stays clear of the canvas edges.
fn inner_doc() -> (Document, u32) {
    let mut s: Value = serde_json::from_str(&styles().into_iter().find(|s| s.0 == "inner shadow").unwrap().1).unwrap();
    s["drop_shadows"] = json!([shadow(0.0)]);
    let mut d = Document::new(2000, 1600, 8).unwrap();
    d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
    let id = d.add_layer("inner", 1).unwrap();
    let (w, h) = (600usize, 450usize);
    let px: Vec<u8> = (0..w * h).flat_map(|i| [(i % 251) as u8, (i / w % 253) as u8, 9, if (i % w + i / w) % 97 < 80 { 255 } else { 0 }]).collect();
    d.put_rgba8(id, 700, 600, w as u32, h as u32, &px).unwrap();
    d.set_style(id, &s.to_string()).unwrap();
    let mut b = serde_json::to_value(Blending::default()).unwrap();
    b["knockout"] = "shallow".into();
    d.set_blending(id, &b.to_string()).unwrap();
    (d, id)
}

#[test]
fn inner_shadows_and_knockout_reuse_their_planes_inside_the_canvas() {
    let (mut d, id) = inner_doc();
    level0(&d, false);
    for (dx, dy) in [(37, 13), (-5, 3)] {
        d.offset_layer(id, dx, dy).unwrap();
        FX_RENDERS.with(|c| c.set(0));
        let moved = level0(&d, false);
        assert_eq!(fx_renders(), 0, "moved by ({dx}, {dy}): no effect plane renders again");
        assert_same(&moved, &level0(&d, true), &format!("after ({dx}, {dy})"));
    }
}

// Level 0 tiles of a moved layer with an inner shadow: per document tile (the path inner shadows took
// before) and from layer-space windows.
// cargo test --release --manifest-path engine/Cargo.toml bench_inner_shadow_move -- --ignored --nocapture
#[test]
#[ignore = "timing guide, not a gate"]
fn bench_inner_shadow_move() {
    use std::time::Instant;
    for legacy in [true, false] {
        let (mut d, id) = inner_doc();
        level0(&d, legacy);
        let mut ms: Vec<f64> = (0..8)
            .map(|i| {
                let by = if i % 2 == 0 { 37 } else { -37 };
                d.offset_layer(id, by, by / 3).unwrap();
                let t = Instant::now();
                level0(&d, legacy);
                t.elapsed().as_secs_f64() * 1000.0
            })
            .collect();
        ms.sort_by(f64::total_cmp);
        let (nx, ny) = d.level_tiles(0);
        println!("bench_inner_shadow_move: {}: {:.1} ms for {} tiles after a move", if legacy { "per tile" } else { "layer space" }, ms[ms.len() / 2], nx * ny);
    }
}

#[test]
fn display_region_is_the_display_tiles_unpremultiplied_like_image_data() {
    let (mut d, _) = doc_with(&styles().into_iter().find(|s| s.0 == "drop shadow").unwrap().1);
    d.set_props(1, r#"{"visible":false}"#).unwrap();
    // A canvas ImageData stores c * 255 / a rounded half to even, clamped.
    let even = |v: f64| {
        let f = v.floor();
        (if v - f > 0.5 || (v - f == 0.5 && f % 2.0 == 1.0) { f + 1.0 } else { f }).min(255.0) as u8
    };
    for (level, x0, y0, w, h) in [(0u32, 37u32, 21u32, 300u32, 260u32), (1, 0, 0, 300, 250)] {
        let got = d.display_region(&Default::default(), level, x0, y0, w, h).unwrap().expect("the layer shows");
        let tiles: HashMap<(u32, u32), Option<Vec<u8>>> = (0..2).flat_map(|ty| (0..3).map(move |tx| (tx, ty))).map(|(tx, ty)| ((tx, ty), d.display_tile(level, tx, ty).unwrap())).collect();
        for y in y0..y0 + h {
            for x in x0..x0 + w {
                let i = ((y % 256) * 256 + x % 256) as usize * 4;
                let want = tiles[&(x / 256, y / 256)].as_ref().map_or([0; 4], |t| match t[i + 3] {
                    0 => [0; 4],
                    a => [0, 1, 2].map(|c| even(t[i + c] as f64 * 255.0 / a as f64)).into_iter().chain([a]).collect::<Vec<_>>().try_into().unwrap(),
                });
                let o = ((y - y0) * w + x - x0) as usize * 4;
                assert_eq!(got[o..o + 4], want, "level {level} at ({x}, {y})");
            }
        }
    }
    assert!(d.display_region(&Default::default(), 0, 450, 380, 60, 60).unwrap().is_none(), "nothing shows there");
}

/// The draw programs of the display tiles of `level` over doc rect `view` (document px).
fn view_programs(d: &Document, level: u32, view: [f64; 4]) -> Vec<compositor::Program> {
    let (nx, ny) = d.level_tiles(level);
    let t = (TILE << level) as f64;
    let span = |a: f64, b: f64, n: u32| (a / t).floor().max(0.0) as u32..((b / t).ceil() as u32).min(n);
    let (xs, ys) = (span(view[0], view[0] + view[2], nx), span(view[1], view[1] + view[3], ny));
    ys.flat_map(|ty| xs.clone().map(move |tx| (tx, ty))).map(|(tx, ty)| d.program(level, tx, ty).unwrap()).collect()
}

/// The display tiles of `level` over doc rect `view` (document px).
fn view_tiles(d: &Document, level: u32, view: [f64; 4], legacy: bool) -> Vec<Vec<f32>> {
    FX_LEGACY.with(|c| c.set(legacy));
    let (nx, ny) = d.level_tiles(level);
    let t = (TILE << level) as f64;
    let span = |a: f64, b: f64, n: u32| (a / t).floor().max(0.0) as u32..((b / t).ceil() as u32).min(n);
    let (xs, ys) = (span(view[0], view[0] + view[2], nx), span(view[1], view[1] + view[3], ny));
    let out = ys.flat_map(|ty| xs.clone().map(move |tx| (tx, ty))).map(|(tx, ty)| Document::run_program(&d.program(level, tx, ty).unwrap())).collect();
    FX_LEGACY.with(|c| c.set(false));
    out
}

fn fx_renders() -> usize {
    FX_RENDERS.with(|c| c.get())
}

// Plane renders of the view after a drop by `by`, with the view drawn before the drag and, with
// `ahead`, the windows rendered ahead one per call while the layer still sits where it started.
fn drop_renders(d: &mut Document, id: u32, level: u32, view: [f64; 4], by: (i32, i32), ahead: bool) -> usize {
    view_tiles(d, level, view, false);
    for call in 0.. {
        if !ahead {
            break;
        }
        assert!(call < 500, "the prerender ends");
        let before = fx_renders();
        let more = d.fx_prerender(id, level, view, by.0, by.1).unwrap();
        assert_eq!(fx_renders() - before, more as usize, "one window per call");
        if !more {
            break;
        }
    }
    d.offset_layer(id, by.0, by.1).unwrap();
    FX_RENDERS.with(|c| c.set(0));
    let dropped = view_tiles(d, level, view, false);
    let n = fx_renders();
    assert_same(&dropped, &view_tiles(d, level, view, true), &format!("dropped by {by:?} at level {level}"));
    n
}

#[test]
fn effect_windows_rendered_ahead_draw_the_drop_with_no_plane_render() {
    let s = styles().into_iter().find(|s| s.0 == "shadow, gradient, stroke").unwrap().1;
    // Level px past the canvas differ from level px inside it, so the level 1 drop stays on the canvas.
    // Off the level grid (odd px at level 1) the windows render on a moved copy of the document.
    let cases = [
        (0, [0.0, 0.0, 500.0, 400.0], (-400, -350)),
        (0, [0.0, 0.0, 500.0, 400.0], (-37, -301)),
        (1, [800.0, 600.0, 500.0, 400.0], (300, 200)),
        (1, [800.0, 600.0, 500.0, 400.0], (301, 199)),
        (2, [0.0, 0.0, 1400.0, 1100.0], (-133, 61)),
    ];
    for (level, view, by) in cases {
        let (mut d, id) = big_doc(&s);
        assert!(drop_renders(&mut d, id, level, view, by, false) > 0, "{by:?} at level {level} shows windows not drawn before");
        let (mut d, id) = big_doc(&s);
        assert_eq!(drop_renders(&mut d, id, level, view, by, true), 0, "{by:?} at level {level}: every window was rendered ahead");
    }
}

#[test]
fn group_effect_windows_rendered_ahead_off_the_level_grid_draw_the_drop_with_no_plane_render() {
    let s = styles().into_iter().find(|s| s.0 == "drop shadow").unwrap().1;
    let (mut d, g) = group_doc(&s);
    let (level, view, by) = (1, [0.0, 0.0, 600.0, 500.0], (37, -13));
    view_tiles(&d, level, view, false);
    let mut calls = 0;
    while d.fx_prerender(g, level, view, by.0, by.1).unwrap() {
        calls += 1;
        assert!(calls < 100, "the prerender ends");
    }
    assert!(calls > 0, "windows render ahead");
    offset_group(&mut d, g, by.0, by.1);
    FX_RENDERS.with(|c| c.set(0));
    let dropped = view_tiles(&d, level, view, false);
    assert_eq!(fx_renders(), 0, "every window was rendered ahead");
    assert_same(&dropped, &view_tiles(&d, level, view, true), "group dropped off the grid");
}

#[test]
fn shape_effect_windows_rendered_ahead_draw_the_drop_with_no_plane_render() {
    let solid = json!({ "type": "solid", "color": [30, 140, 200] });
    for name in ["drop shadow", "shadow, gradient, stroke"] {
        let style = styles().into_iter().find(|s| s.0 == name).unwrap().1;
        let (mut d, id) = big_shape_doc(solid.clone(), &style);
        assert_eq!(drop_renders(&mut d, id, 0, [0.0, 0.0, 600.0, 500.0], (-500, -400), true), 0, "{name}");
    }
}

/// A 1600 x 1200 px pixel layer at (400, 300) on a white 3000 x 2000 canvas, styled with `style`.
fn drop_doc(style: &str) -> (Document, u32) {
    let mut d = Document::new(3000, 2000, 8).unwrap();
    d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
    let id = d.add_layer("big", 1).unwrap();
    let (w, h) = (1600usize, 1200usize);
    let px: Vec<u8> = (0..w * h).flat_map(|i| [(i % 251) as u8, (i / w % 253) as u8, 9, if (i % w + i / w) % 97 < 80 { 255 } else { 0 }]).collect();
    d.put_rgba8(id, 400, 300, w as u32, h as u32, &px).unwrap();
    d.set_style(id, style).unwrap();
    (d, id)
}

// The drop of a Move tool drag: the layer moves from where the view showed it and the view's display
// tiles draw again, with no effects and with a drop shadow, after a short and a long drag, with and
// without the windows rendered ahead (`fx_prerender`).
// cargo test --release --manifest-path engine/Cargo.toml bench_drop -- --ignored --nocapture
#[test]
#[ignore = "timing guide, not a gate"]
fn bench_drop() {
    use std::time::Instant;
    let none = style(|_| {});
    let shadow = styles().into_iter().find(|s| s.0 == "drop shadow").unwrap().1;
    for (level, view) in [(0u32, [700.0, 400.0, 1600.0, 1000.0]), (1, [0.0, 0.0, 3000.0, 2000.0])] {
        for (name, s) in [("no effects", &none), ("drop shadow", &shadow)] {
            for by in [(5, 3), (613, 417)] {
                for ahead in [false, true] {
                    if ahead && name == "no effects" {
                        continue;
                    }
                    let ms: Vec<(f64, f64)> = (0..5)
                        .map(|_| {
                            let (mut d, id) = drop_doc(s);
                            view_tiles(&d, level, view, false);
                            while ahead && d.fx_prerender(id, level, view, by.0, by.1).unwrap() {}
                            // The view's tiles: draw programs (what a GPU display builds), then run on the CPU.
                            let t = Instant::now();
                            d.offset_layer(id, by.0, by.1).unwrap();
                            let programs = view_programs(&d, level, view);
                            let built = t.elapsed().as_secs_f64() * 1000.0;
                            programs.iter().for_each(|p| drop(Document::run_program(p)));
                            (built, t.elapsed().as_secs_f64() * 1000.0)
                        })
                        .collect();
                    let median = |mut v: Vec<f64>| {
                        v.sort_by(f64::total_cmp);
                        v[v.len() / 2]
                    };
                    let (built, all) = (median(ms.iter().map(|m| m.0).collect()), median(ms.iter().map(|m| m.1).collect()));
                    let ahead = if ahead { ", rendered ahead" } else { "" };
                    println!("bench_drop: level {level}, {name}, drag {by:?}{ahead}: {built:.1} ms to the programs, {all:.1} ms run");
                }
            }
        }
    }
}

// `bench_drop`'s drop at levels 0 and 1, short and long, with and without the windows rendered
// ahead: the view's tiles equal a new document's with the same move and nothing cached.
#[test]
fn a_dropped_layer_draws_like_a_document_with_nothing_cached() {
    let shadow = styles().into_iter().find(|s| s.0 == "drop shadow").unwrap().1;
    for (level, view) in [(0u32, [700.0, 400.0, 1600.0, 1000.0]), (1, [0.0, 0.0, 3000.0, 2000.0])] {
        for by in [(5, 3), (613, 417)] {
            for ahead in [false, true] {
                let (mut d, id) = drop_doc(&shadow);
                view_tiles(&d, level, view, false);
                while ahead && d.fx_prerender(id, level, view, by.0, by.1).unwrap() {}
                d.offset_layer(id, by.0, by.1).unwrap();
                let (mut fresh, fid) = drop_doc(&shadow);
                fresh.offset_layer(fid, by.0, by.1).unwrap();
                let what = format!("level {level}, drag {by:?}, ahead {ahead}");
                assert_same(&view_tiles(&d, level, view, false), &view_tiles(&fresh, level, view, false), &what);
            }
        }
    }
}

#[test]
fn a_vector_masked_window_renders_its_mask_plane_once_per_miss() {
    let shadow = styles().into_iter().find(|s| s.0 == "drop shadow").unwrap().1;
    let (mut d, id) = doc_with(&shadow);
    d.set_vector_mask(id, &vector_mask(2.0, false)).unwrap();
    VECTOR_PLANES.with(|c| c.set(0));
    let renders = level0_renders(&d);
    assert!(renders > 0);
    assert_eq!(VECTOR_PLANES.with(|c| c.get()), renders, "one plane for the hash and the render of each window");
}

// Why these windows hit after a pure move: the vector mask plane moves with the mask. A feather
// past `FEATHER_MAX` blurs on a coarse grid anchored on the path, and the blur reads real coverage
// past the canvas edge.
#[test]
fn vector_mask_planes_past_the_feather_cap_or_at_the_canvas_edge_move_with_a_pure_move() {
    let mask = |feather: f64, dx: f64, dy: f64| {
        let mut m: VectorMask = serde_json::from_str(&vector_mask(feather, false)).unwrap();
        m.path.translate(dx, dy);
        m
    };
    let plane = |m: &VectorMask, level: u32, x0: i64, y0: i64| vector::feather_plane(m, level, x0, y0, 96, 96, vector::FEATHER_MAX);
    for (feather, base, by) in [(80.0, (0.0, 0.0), (5, 3)), (80.0, (0.0, 0.0), (8, 4)), (2.0, (-66.0, 0.0), (3, 0)), (2.0, (0.0, 0.0), (3, 0))] {
        for level in [0, 1] {
            let s = 1 << level;
            let (bx, by0) = (base.0 * s as f64, base.1 * s as f64);
            let (dx, dy) = (by.0 as i64, by.1 as i64);
            let moved = mask(feather, bx + (dx * s) as f64, by0 + (dy * s) as f64);
            assert_eq!(
                plane(&mask(feather, bx, by0), level, -20, 40),
                plane(&moved, level, -20 + dx, 40 + dy),
                "feather {feather} at {base:?} moved by {by:?} level px at level {level}"
            );
        }
    }
}
