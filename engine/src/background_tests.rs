//! The Background layer: single, bottom, opaque, locked; refused edits; both conversions;
//! merges; Canvas Size; manifest round trip and old manifests.

use super::*;
use crate::resample::Interp;

const STYLE: &str = r#"{"enabled":true,"scale":1,"drop_shadows":[],"inner_shadows":[],"color_overlays":[],"gradient_overlays":[],"pattern_overlays":[],"strokes":[],"outer_glow":null,"inner_glow":null,"bevel":null,"contour":null,"texture":null,"satin":null}"#;

const VMASK: &str = r#"{"path":{"fill_rule":"nonzero","subpaths":[]},"enabled":true,"linked":true,"inverted":false,"density":1,"feather":0}"#;
const BLENDING: &str = r#"{"blend_if":{"gray":{"source":[0,0,255,255],"destination":[0,0,255,255]},"red":{"source":[0,0,255,255],"destination":[0,0,255,255]},"green":{"source":[0,0,255,255],"destination":[0,0,255,255]},"blue":{"source":[0,0,255,255],"destination":[0,0,255,255]}},"channels":[true,false,true],"knockout":"none","blend_interior":false,"blend_clipped":true,"transparency_shapes":true,"layer_mask_hides_effects":false,"vector_mask_hides_effects":false}"#;

fn idx(x: i32, y: i32) -> usize {
    (y * TILE as i32 + x) as usize
}

fn px(d: &Document, id: u32, x: i32, y: i32) -> [f32; 4] {
    let t = TILE as i32;
    d.node(id).unwrap().pixel_tiles().unwrap().get(x / t, y / t).map_or([0.0; 4], |tl| tl.px.rgba_f32(idx(x % t, y % t)))
}

// A 300x20 document whose white Background is node 1, with "A" (2) and "B" (3) above it.
fn doc(depth: u8) -> Document {
    let mut d = Document::new(300, 20, depth).unwrap();
    d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
    d.background_from_layer(1, [255, 255, 255]).unwrap();
    d.add_layer("A", 1).unwrap();
    d.add_layer("B", 2).unwrap();
    d
}

fn order(d: &Document) -> Vec<u32> {
    d.nodes.iter().map(|n| n.id).collect()
}

// At most one flag, only on the bottom top-level pixel layer, locked and opaque on the canvas.
fn assert_invariant(d: &Document) {
    fn count(ns: &[Node]) -> usize {
        ns.iter().map(|n| usize::from(n.background) + if let Kind::Group(c) = &n.kind { count(c) } else { 0 }).sum()
    }
    let flagged = count(&d.nodes);
    assert!(flagged <= 1, "at most one Background");
    let Some(bg) = d.background_id() else {
        assert_eq!(flagged, 0, "a flag off the bottom");
        return;
    };
    let n = d.node(bg).unwrap();
    assert!(matches!(n.kind, Kind::Pixel(_)) && n.locks.transparency && n.locks.position);
    assert!(n.mask.is_none() && n.vector_mask.is_none() && n.style.is_none());
    assert!(n.opacity == 1.0 && n.fill == 1.0 && n.blend == Blend::Normal && !n.clipping);
    for y in 0..d.height as i32 {
        for x in 0..d.width as i32 {
            assert_eq!(px(d, bg, x, y)[3], 1.0, "opaque at ({x}, {y})");
        }
    }
}

#[test]
fn a_new_background_is_the_locked_opaque_bottom_layer() {
    for depth in [8, 16, 32] {
        let d = doc(depth);
        assert_eq!(d.background_id(), Some(1));
        assert_eq!(d.node(1).unwrap().name, "Background");
        assert_invariant(&d);
        // Past the canvas stays empty so Canvas Size can extend it.
        assert_eq!(px(&d, 1, 300, 0), [0.0; 4]);
    }
    // A plain new document has none.
    assert_eq!(Document::new(4, 4, 8).unwrap().background_id(), None);
}

#[test]
fn only_one_background() {
    let mut d = doc(8);
    assert!(d.background_from_layer(3, [0, 0, 0]).unwrap_err().contains("already has a Background"));
    assert_invariant(&d);
}

#[test]
fn the_background_stays_at_the_bottom_and_nothing_goes_below_it() {
    let mut d = doc(8);
    for (parent, index) in [(0, 1), (0, 2)] {
        assert!(d.move_node(1, parent, index).is_err());
    }
    let g = d.add_group("g", 3).unwrap();
    assert!(d.move_node(1, g, 0).is_err(), "not into a group");
    assert!(d.move_node(3, 0, 0).is_err(), "nothing below it");
    d.move_node(1, 0, 0).unwrap();
    d.move_node(3, 0, 1).unwrap();
    assert_eq!(order(&d), [1, 3, 2, g]);
    assert!(d.group_nodes(&[1, 3]).is_err(), "not grouped");
    assert_invariant(&d);
}

#[test]
fn the_background_refuses_what_would_change_its_look_or_unlock_it() {
    let mut d = doc(8);
    let refused: Vec<(&str, Result<(), String>)> = vec![
        ("opacity", d.clone().set_props(1, r#"{"opacity":0.5}"#)),
        ("fill", d.clone().set_props(1, r#"{"fill":0.5}"#)),
        ("blend", d.clone().set_props(1, r#"{"blend":"multiply"}"#)),
        ("clipping", d.clone().set_props(1, r#"{"clipping":true}"#)),
        ("transparency lock", d.clone().set_props(1, r#"{"locks":{"transparency":false}}"#)),
        ("position lock", d.clone().set_props(1, r#"{"locks":{"position":false}}"#)),
        ("mask", d.clone().add_mask(1, true)),
        ("vector mask", d.clone().set_vector_mask(1, VMASK)),
        ("style", d.clone().set_style(1, STYLE)),
        ("clear style", d.clone().clear_style(1)),
        ("blending", d.clone().set_blending(1, BLENDING)),
        ("clear", d.clone().clear(1, Target::Pixels)),
    ];
    for (what, r) in refused {
        assert!(r.is_err(), "{what} must be refused");
    }
    // The same inputs are valid on a normal layer.
    let mut n = d.clone();
    n.set_vector_mask(2, VMASK).unwrap();
    n.set_blending(2, BLENDING).unwrap();
    n.set_style(2, STYLE).unwrap();
    let mut sel = d.clone();
    sel.select_rect(0.0, 0.0, 4.0, 4.0, Mode::New).unwrap();
    assert!(sel.add_mask_from_selection(1, false).is_err());
    // Neutral values, a name and visibility pass.
    d.set_props(1, r#"{"opacity":1,"fill":1,"blend":"normal","clipping":false,"visible":false,"name":"Bg","locks":{"pixels":true}}"#).unwrap();
    assert_invariant(&d);
}

#[test]
fn painting_and_filling_keep_it_opaque() {
    let mut d = doc(8);
    d.fill(1, Target::Pixels, 9, 8, 7, 0).unwrap();
    d.select_rect(2.0, 2.0, 5.0, 5.0, Mode::New).unwrap();
    d.fill(1, Target::Pixels, 1, 2, 3, 0).unwrap();
    assert_invariant(&d);
}

#[test]
fn a_duplicate_is_a_normal_layer() {
    let mut d = doc(8);
    let c = d.duplicate_node(1).unwrap();
    let n = d.node(c).unwrap();
    assert!(!n.background && !n.locks.transparency && !n.locks.position);
    assert_eq!(d.background_id(), Some(1));
    assert_invariant(&d);
}

#[test]
fn layer_from_background_makes_it_a_free_normal_layer() {
    let mut d = doc(8);
    assert!(d.layer_from_background(2, "x").is_err(), "only the Background");
    d.layer_from_background(1, "Layer 0").unwrap();
    let n = d.node(1).unwrap();
    assert!(!n.background && !n.locks.transparency && !n.locks.position && n.name == "Layer 0");
    assert_eq!(d.background_id(), None);
    d.set_props(1, r#"{"opacity":0.5,"blend":"multiply"}"#).unwrap();
    d.move_node(1, 0, 2).unwrap();
    d.add_mask(1, true).unwrap();
    assert_eq!(order(&d), [2, 3, 1]);
}

#[test]
fn background_from_layer_moves_it_down_fills_transparency_and_drops_masks_and_style() {
    for depth in [8, 16, 32] {
        let mut d = Document::new(20, 10, depth).unwrap();
        let g = d.add_group("g", 1).unwrap();
        let a = d.add_layer("A", 0).unwrap();
        d.move_node(a, g, 0).unwrap();
        d.select_rect(0.0, 0.0, 10.0, 10.0, Mode::New).unwrap();
        d.fill(a, Target::Pixels, 255, 0, 0, 255).unwrap();
        d.deselect().unwrap();
        d.add_mask(a, true).unwrap();
        d.set_style(a, STYLE).unwrap();
        d.set_props(a, r#"{"opacity":0.5,"blend":"screen"}"#).unwrap();
        d.background_from_layer(a, [0, 0, 255]).unwrap();
        assert_eq!(d.nodes[0].id, a, "{depth}: at the bottom");
        assert_eq!(d.node(a).unwrap().name, "Background");
        assert_invariant(&d);
        let close = |v: [f32; 4], w: [f32; 4]| v.iter().zip(w).all(|(a, b)| (a - b).abs() < 0.01);
        assert!(close(px(&d, a, 1, 1), [0.5, 0.0, 0.5, 1.0]), "{depth}: half red over blue {:?}", px(&d, a, 1, 1));
        assert!(close(px(&d, a, 15, 1), [0.0, 0.0, 1.0, 1.0]), "{depth}: transparency takes the color");
    }
    let mut d = Document::new(4, 4, 8).unwrap();
    let g = d.add_group("g", 1).unwrap();
    assert!(d.background_from_layer(g, [0; 3]).is_err(), "a group cannot be the Background");
}

#[test]
fn merging_onto_the_background_or_flattening_keeps_one() {
    let mut d = doc(8);
    d.fill(3, Target::Pixels, 255, 0, 0, 128).unwrap();
    let m = d.merge_nodes(&[1, 2, 3], false, true).unwrap();
    assert_eq!(d.background_id(), Some(m));
    assert_eq!(d.node(m).unwrap().name, "Background");
    assert_invariant(&d);
    // Stamp Visible (keep) makes a normal layer on top.
    let mut d = doc(8);
    let s = d.merge_nodes(&[1, 2, 3], true, true).unwrap();
    assert_eq!(d.background_id(), Some(1));
    assert!(!d.node(s).unwrap().background);
    assert_invariant(&d);
    // A merge without the Background leaves it alone.
    let mut d = doc(8);
    d.merge_nodes(&[2, 3], false, true).unwrap();
    assert_eq!(d.background_id(), Some(1));
    assert_invariant(&d);
}

#[test]
fn canvas_size_extends_the_background_with_the_color_and_others_with_transparency() {
    let mut d = doc(8);
    assert!(d.clone().canvas_size(310, 30, (-1, -1), None).is_err(), "the Background needs a color");
    d.canvas_size(310, 30, (-1, -1), Some([1.0, 0.0, 0.0, 1.0])).unwrap();
    assert_eq!(px(&d, 1, 305, 25), [1.0, 0.0, 0.0, 1.0]);
    assert_eq!(px(&d, 1, 0, 0), [1.0, 1.0, 1.0, 1.0]);
    assert_invariant(&d);
    let mut d = Document::new(4, 4, 8).unwrap();
    d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
    d.canvas_size(6, 6, (-1, -1), Some([1.0, 0.0, 0.0, 1.0])).unwrap();
    assert_eq!(px(&d, 1, 5, 5), [0.0; 4], "without a Background the new area is transparent");
}

// Reloads `d` from its manifest and tiles.
fn reload(d: &Document) -> Document {
    let manifest = d.manifest();
    let mut l = Document::from_manifest(&manifest).unwrap();
    let ids: Vec<u64> = l.loading.as_ref().unwrap().slots.keys().copied().collect();
    for id in ids {
        l.put_tile(id, &d.tile_bytes(id).unwrap()).unwrap();
    }
    l.finish_load().unwrap();
    assert_eq!(l.manifest(), manifest);
    l
}

#[test]
fn the_manifest_keeps_the_background() {
    let d = doc(16);
    let m: serde_json::Value = serde_json::from_str(&d.manifest()).unwrap();
    assert_eq!(m["version"], MANIFEST_VERSION);
    assert_eq!(m["layers"][0]["background"], true);
    assert!(m["layers"][1].get("background").is_none(), "only written when set");
    let l = reload(&d);
    assert_eq!(l.background_id(), Some(1));
    assert_invariant(&l);
}

#[test]
fn an_old_manifest_without_the_field_has_no_background() {
    let mut d = Document::new(8, 8, 8).unwrap();
    d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
    let l = reload(&d);
    assert_eq!(l.background_id(), None);
    assert!(!l.manifest().contains("\"background\""));
}

#[test]
fn a_misplaced_or_changed_background_flag_is_dropped_on_load() {
    let d = doc(8);
    let mut m: serde_json::Value = serde_json::from_str(&d.manifest()).unwrap();
    // The file still opens; only the flag goes, so a missed refusal never costs the document.
    let flags = |m: &serde_json::Value| {
        let l = Document::from_manifest(&m.to_string()).unwrap();
        l.nodes.iter().map(|n| n.background).collect::<Vec<_>>()
    };
    let mut moved = m.clone();
    moved["layers"][1]["background"] = true.into();
    moved["layers"][1]["locks"] = serde_json::json!({"transparency": true, "pixels": false, "position": true});
    moved["layers"][0]["background"] = false.into();
    assert_eq!(flags(&moved), [false, false, false], "not on the bottom");
    let mut two = m.clone();
    two["layers"][1]["background"] = true.into();
    assert_eq!(flags(&two), [true, false, false], "two of them");
    m["layers"][0]["opacity"] = 0.5.into();
    assert_eq!(flags(&m), [false, false, false], "not plain");
    let mut blended = d.manifest().parse::<serde_json::Value>().unwrap();
    blended["layers"][0]["blending"]["knockout"] = "shallow".into();
    assert_eq!(flags(&blended), [false, false, false], "blending options");
    let mut interior = d.manifest().parse::<serde_json::Value>().unwrap();
    interior["layers"][0]["blending"]["channels"] = serde_json::json!([true, false, true]);
    assert_eq!(flags(&interior), [false, false, false], "channel restriction");
}

#[test]
fn auto_blend_refuses_the_background() {
    let mut d = doc(8);
    d.fill(2, Target::Pixels, 255, 0, 0, 255).unwrap();
    d.fill(3, Target::Pixels, 0, 0, 255, 255).unwrap();
    let e = d.auto_blend(&[1, 2, 3], false, false).unwrap_err();
    assert!(e.contains("Background"), "{e}");
    assert_invariant(&d);
}

#[test]
fn a_layer_comp_never_restyles_the_background() {
    let mut d = doc(8);
    d.layer_from_background(1, "").unwrap();
    d.fill(2, Target::Pixels, 255, 0, 0, 255).unwrap();
    d.set_props(2, r#"{"opacity":0.5,"fill":0.5,"blend":"multiply"}"#).unwrap();
    d.set_style(2, STYLE).unwrap();
    let comp = d.capture_layer_comp("before").unwrap();
    d.background_from_layer(2, [255, 255, 255]).unwrap();
    d.set_props(3, r#"{"visible":false}"#).unwrap();
    d.apply_layer_comp(comp).unwrap();
    assert_invariant(&d);
    assert!(d.node(3).unwrap().visible, "the rest of the comp still applies");
}

#[test]
fn fill_background_closes_what_crop_rotate_and_filters_open() {
    let red = [1.0, 0.0, 0.0, 1.0];
    // A crop past the canvas, an arbitrary rotation, a perspective crop past the canvas and an
    // Offset that clears its undefined area all leave holes, which take the color.
    let ops: [(&str, fn(&mut Document)); 5] = [
        ("reveal", |d| {
            d.fill(2, Target::Pixels, 0, 0, 255, 255).unwrap();
            d.offset_layer(2, -10, -10).unwrap();
            assert!(d.reveal_all().unwrap());
        }),
        ("crop", |d| assert!(d.apply_crop([-5.0, -5.0, 310.0, 30.0], true).unwrap())),
        ("rotate", |d| assert!(d.rotate_canvas(30.0, Interp::Bicubic).unwrap())),
        ("perspective", |d| d.perspective_crop(&[-10.0, -10.0, 310.0, -10.0, 310.0, 30.0, -10.0, 30.0], 320, 40, Interp::Bilinear).unwrap()),
        ("offset", |d| {
            let f = r#"{"kind":"other.offset","params":{"horizontal":7,"vertical":0,"undefinedAreas":"setToBackground"}}"#;
            d.apply_filter(1, Target::Pixels, f, None, 1.0).unwrap();
        }),
    ];
    for (name, op) in ops {
        let mut d = doc(8);
        op(&mut d);
        assert_eq!(px(&d, 1, 0, 0)[3], 0.0, "{name} leaves a hole");
        assert!(d.fill_background([255, 0, 0]).unwrap(), "{name}");
        assert_eq!(px(&d, 1, 0, 0), red, "{name}");
        assert_invariant(&d);
        assert!(!d.fill_background([0, 255, 0]).unwrap(), "{name}: an opaque Background stays");
    }
    // Partly covered edge pixels go over the color; untouched pixels stay.
    let mut d = doc(16);
    d.apply_crop([-5.0, 0.0, 305.0, 20.0], true).unwrap();
    d.fill_background([255, 0, 0]).unwrap();
    assert_eq!((px(&d, 1, 4, 3), px(&d, 1, 5, 3)), (red, [1.0; 4]));
    // Without a Background nothing changes.
    let mut d = doc(8);
    d.layer_from_background(1, "").unwrap();
    d.apply_crop([-5.0, -5.0, 310.0, 30.0], true).unwrap();
    assert!(!d.fill_background([255, 0, 0]).unwrap());
    assert_eq!(px(&d, 1, 0, 0), [0.0; 4]);
}

// The hole colour belongs to the layer, not the caller: a Background always gets one, a normal layer never.
#[test]
fn the_hole_of_a_selected_move_follows_the_layer_not_the_callers_colour() {
    let shift = [1.0, 0.0, 40.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
    let red = [255, 0, 0];
    let mut d = doc(8);
    d.fill(2, Target::Pixels, 0, 0, 255, 255).unwrap();
    d.select_rect(0.0, 0.0, 10.0, 10.0, Mode::New).unwrap();
    let before = px(&d, 1, 5, 5);
    // Neither entry point may leave a transparent hole in the Background.
    assert!(d.transform_selected_pixels(1, &shift, Interp::Nearest, None, false).is_err());
    assert_eq!(px(&d, 1, 5, 5), before, "refused before it changes anything");
    let mut e = crate::EngineCore::new(d.clone());
    assert!(e.move_selected_pixels(1, 40, 0, false, None).is_err());
    assert_eq!(px(&e.doc, 1, 5, 5), before);
    // A copy leaves no hole, so it needs no colour.
    d.transform_selected_pixels(1, &shift, Interp::Nearest, None, true).unwrap();
    assert_invariant(&d);
    // The colour fills the Background's hole.
    let mut d = doc(8);
    d.select_rect(0.0, 0.0, 10.0, 10.0, Mode::New).unwrap();
    d.transform_selected_pixels(1, &shift, Interp::Nearest, Some(red), false).unwrap();
    assert_eq!(px(&d, 1, 5, 5), [1.0, 0.0, 0.0, 1.0]);
    assert_invariant(&d);
    // A normal layer takes no colour: its hole is transparent.
    let mut d = doc(8);
    d.fill(2, Target::Pixels, 0, 0, 255, 255).unwrap();
    d.select_rect(0.0, 0.0, 10.0, 10.0, Mode::New).unwrap();
    d.transform_selected_pixels(2, &shift, Interp::Nearest, Some(red), false).unwrap();
    assert_eq!(px(&d, 2, 5, 5), [0.0; 4]);
    let mut e = crate::EngineCore::new(doc(8));
    e.doc.fill(2, Target::Pixels, 0, 0, 255, 255).unwrap();
    e.doc.select_rect(0.0, 0.0, 10.0, 10.0, Mode::New).unwrap();
    e.move_selected_pixels(2, 40, 0, false, Some(red)).unwrap();
    assert_eq!(px(&e.doc, 2, 5, 5), [0.0; 4]);
}

// Tiles' gaps take the document's colors (carried as the filter's own params), not fixed white and black.
#[test]
fn the_tiles_filter_fills_its_gaps_with_the_background_and_foreground_colors() {
    let gaps = |extra: serde_json::Value| {
        let mut d = Document::new(40, 40, 8).unwrap();
        d.fill(1, Target::Pixels, 50, 60, 70, 255).unwrap();
        let mut params = serde_json::json!({ "numberOfTiles": 2, "maxOffset": 50, "seed": 1 });
        params.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let f = serde_json::json!({ "kind": "stylize.tiles", "params": params }).to_string();
        d.apply_filter(1, Target::Pixels, &f, None, 1.0).unwrap();
        (0..40).flat_map(|y| (0..40).map(move |x| (x, y))).map(|(x, y)| px(&d, 1, x, y).map(|v| (v * 255.0).round() as u8)).collect::<Vec<_>>()
    };
    let has = |v: &[[u8; 4]], c: [u8; 3]| v.iter().any(|p| p[..3] == c);
    let bg = gaps(serde_json::json!({ "fillEmptyAreaWith": "background", "background": "#ff0000", "foreground": "#00ff00" }));
    assert!(has(&bg, [255, 0, 0]) && !has(&bg, [255, 255, 255]) && !has(&bg, [0, 255, 0]));
    let fg = gaps(serde_json::json!({ "fillEmptyAreaWith": "foreground", "background": "#ff0000", "foreground": "#00ff00" }));
    assert!(has(&fg, [0, 255, 0]) && !has(&fg, [0, 0, 0]) && !has(&fg, [255, 0, 0]));
    // Without the colors (an older document) the gaps stay white and black.
    assert!(has(&gaps(serde_json::json!({ "fillEmptyAreaWith": "background" })), [255, 255, 255]));
    assert!(has(&gaps(serde_json::json!({ "fillEmptyAreaWith": "foreground" })), [0, 0, 0]));
}
