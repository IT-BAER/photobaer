//! Layers exported from one document and imported into another: structure, new ids, blobs,
//! color, mode and depth conversion, offsets and malformed packages.

use super::m4_tests::text;
use super::*;
use crate::icc::{Intent, Profile, Transform, SRGB};
use serde_json::json;

const ADOBE: &str = "Adobe RGB (1998)";

fn px(d: &Document, id: u32, x: i32, y: i32) -> [f32; 4] {
    let t = TILE as i32;
    let tiles = d.node(id).unwrap().pixel_tiles().unwrap();
    tiles.get(x.div_euclid(t), y.div_euclid(t)).map_or([0.0; 4], |tl| tl.px.rgba_f32((y.rem_euclid(t) * t + x.rem_euclid(t)) as usize))
}

fn style() -> String {
    json!({
        "enabled": true, "scale": 1.0, "inner_shadows": [], "color_overlays": [], "gradient_overlays": [],
        "strokes": [], "outer_glow": null, "inner_glow": null, "bevel": null, "contour": null, "texture": null, "satin": null,
        "drop_shadows": [{
            "present": true, "enabled": true, "blend": "multiply", "opacity": 0.75, "color": [0, 0, 0],
            "use_global_light": true, "angle": 120.0, "distance": 4.0, "spread": 0.2, "size": 6.0,
            "contour": { "name": "Linear", "points": [[0.0, 0.0], [255.0, 255.0]], "mode": "point", "anti_alias": false },
            "noise": 0.0, "knocks_out": false
        }],
        "pattern_overlays": [{
            "present": true, "enabled": true, "blend": "normal", "opacity": 0.3,
            "pattern": { "pattern_id": "p", "scale": 1.0, "angle": 0.0, "linked": true, "offset": [0.0, 0.0] }
        }]
    })
    .to_string()
}

const VMASK: &str = r#"{"path":{"fill_rule":"nonzero","subpaths":[{"closed":true,"op":"combine","points":[[4,4,4,4,4,4],[40,4,40,4,40,4],[40,40,40,40,40,40],[4,40,4,40,4,40]]}]},"enabled":true,"linked":true,"inverted":false,"density":1,"feather":0}"#;

struct Src {
    d: Document,
    group: u32,
    paint: u32,
    text: u32,
}

// An 8-bit sRGB document: white Background, and a group of a masked, vector-masked pixel layer
// with a drop shadow and a pattern overlay, a text layer and a smart object with a source blob.
fn source() -> Src {
    let mut d = Document::new(64, 64, 8).unwrap();
    d.assign_profile(Some(&Profile::builtin(SRGB).unwrap())).unwrap();
    d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
    let pat: Vec<u8> = (0..4 * 4).flat_map(|i| [(100 + i * 5) as u8, (100 + i * 5) as u8, (100 + i * 5) as u8, 255]).collect();
    let blob = d.blob_add(&pat).unwrap();
    d.set_document_m3(&json!({ "patterns": [{ "id": "p", "name": "P", "width": 4, "height": 4, "blob": blob }] }).to_string()).unwrap();
    let paint = d.add_layer("Paint", 1).unwrap();
    let rgba: Vec<u8> = (0..30 * 30).flat_map(|i| [200, 100 + (i % 30) as u8, 50, 255]).collect();
    d.put_rgba8(paint, 8, 8, 30, 30, &rgba).unwrap();
    d.add_mask(paint, true).unwrap();
    let mut m = vec![255u8; TILE_PIXELS];
    m[..TILE * 12].fill(0);
    d.set_mask_tile8(paint, 0, 0, &m).unwrap();
    d.set_vector_mask(paint, VMASK).unwrap();
    d.set_style(paint, &style()).unwrap();
    let text = d.add_special(paint, &json!({ "name": "Words", "text": text(json!({ "type": "point" })) }).to_string()).unwrap();
    let mut cache = vec![0u8; TILE_BYTES_U8];
    cache[(20 * TILE + 20) * 4..(20 * TILE + 20) * 4 + 4].copy_from_slice(&[10, 200, 30, 255]);
    d.set_tile_rgba8(text, 0, 0, &cache).unwrap();
    let src_blob = d.blob_add(b"psb source bytes").unwrap();
    let place = json!({ "name": "Placed", "link": { "type": "embedded", "id": "s1" }, "source_blob": src_blob, "source_size": [6, 6], "transform": [1.0, 0.0, 54.0, 0.0, 1.0, 54.0, 0.0, 0.0, 1.0] });
    let smart = d.place_smart(text, &place.to_string(), &[30u8, 60, 220, 255].repeat(36)).unwrap();
    let group = d.group_nodes(&[paint, text, smart]).unwrap();
    Src { d, group, paint, text }
}

fn target(depth: u8, profile: &str) -> Document {
    let mut t = Document::new(64, 64, depth).unwrap();
    t.assign_profile(Some(&Profile::builtin(profile).unwrap())).unwrap();
    t
}

fn opts(keep: bool) -> ImportOpts {
    ImportOpts { keep, ..ImportOpts::default() }
}

fn names(nodes: &[Node]) -> Vec<String> {
    nodes.iter().map(|n| n.name.clone()).collect()
}

fn children(d: &Document, id: u32) -> Vec<Node> {
    match &d.node(id).unwrap().kind {
        Kind::Group(ch) => ch.clone(),
        _ => panic!("not a group"),
    }
}

// Every node id and tile id of a document.
fn all_ids(d: &Document) -> (Vec<u32>, Vec<u64>) {
    let mut ids = Vec::new();
    super::canvas::collect_ids(&d.nodes, &mut ids);
    let v: serde_json::Value = serde_json::from_str(&d.manifest()).unwrap();
    let mut tiles = Vec::new();
    fn walk(v: &serde_json::Value, out: &mut Vec<u64>) {
        match v {
            serde_json::Value::Object(m) => m.iter().for_each(|(k, x)| {
                if k == "tiles" {
                    x.as_array().unwrap().iter().for_each(|c| out.push(c[2].as_u64().unwrap()));
                } else {
                    walk(x, out);
                }
            }),
            serde_json::Value::Array(a) => a.iter().for_each(|x| walk(x, out)),
            _ => {}
        }
    }
    walk(&v["layers"], &mut tiles);
    (ids, tiles)
}

// Saves and loads `d` through its manifest and tile bytes.
fn reload(d: &Document) -> Document {
    let mut l = Document::from_manifest(&d.manifest()).unwrap();
    let pending: Vec<u64> = l.loading.as_ref().unwrap().pending_ids.iter().copied().collect();
    for id in pending {
        l.put_tile(id, &d.tile_bytes(id).unwrap()).unwrap();
    }
    l.finish_load().unwrap();
    l
}

#[test]
fn a_group_moves_into_a_16_bit_adobe_rgb_document_with_everything_converted() {
    let s = source();
    let pkg = s.d.export_nodes(&[s.group]).unwrap();
    let mut t = target(16, ADOBE);
    let before = t.next_node_id;
    let (old_ids, old_tiles) = all_ids(&t);
    let roots = t.import_nodes(&pkg, &opts(false)).unwrap();
    assert_eq!(roots.len(), 1);
    assert_eq!(names(&t.nodes), vec!["Background", "Group"]);
    let g = roots[0];
    assert_eq!(t.nodes[1].id, g);
    let ch = children(&t, g);
    assert_eq!(names(&ch), vec!["Paint", "Words", "Placed"]);
    let (ids, tiles) = all_ids(&t);
    assert!(ids.iter().filter(|i| !old_ids.contains(i)).all(|&i| i >= before), "new node ids");
    assert_eq!(ids.len(), old_ids.len() + 4);
    let tile_set: HashSet<u64> = tiles.iter().copied().collect();
    assert!(old_tiles.iter().all(|i| tile_set.contains(i)));
    let (paint, words, placed) = (ch[0].id, ch[1].id, ch[2].id);
    // Masks, styles, text and the smart object's blob come along.
    let (sp, tp) = (s.d.node(s.paint).unwrap(), t.node(paint).unwrap());
    let (sm, tm) = (sp.mask.as_ref().unwrap(), tp.mask.as_ref().unwrap());
    assert_eq!((tm.default, tm.enabled, tm.linked), (65535, sm.enabled, sm.linked));
    assert_eq!(tm.tiles.get(0, 0).unwrap().px.mask_f32(0), 0.0);
    assert_eq!(tm.tiles.get(0, 0).unwrap().px.mask_f32(TILE * 20), 1.0);
    assert_eq!(tp.vector_mask, sp.vector_mask);
    let (ss, ts) = (sp.style.as_ref().unwrap(), tp.style.as_ref().unwrap());
    assert_eq!(ts.drop_shadows, ss.drop_shadows);
    assert_eq!(ts.pattern_overlays, ss.pattern_overlays);
    let pe = t.patterns.iter().find(|p| p.id == "p").expect("the pattern comes along");
    match (&s.d.node(s.text).unwrap().kind, &t.node(words).unwrap().kind) {
        (Kind::Text(a), Kind::Text(b)) => assert_eq!(a.data.text, b.data.text),
        _ => panic!("text layer expected"),
    }
    let Kind::Smart(sm) = &t.node(placed).unwrap().kind else { panic!("smart object expected") };
    assert_eq!(t.blobs[&sm.source_blob.unwrap()].as_slice(), b"psb source bytes");
    assert_eq!(sm.link, Link::Embedded { id: "s1".into() });
    // One known pixel against the Convert to Profile transform.
    let tf = Transform::new(&Profile::builtin(SRGB).unwrap(), &Profile::builtin(ADOBE).unwrap(), Intent::Relative, false).unwrap();
    let mut want = [0.0; 3];
    tf.apply(&[200.0 / 255.0, 110.0 / 255.0, 50.0 / 255.0], &mut want);
    let got = px(&t, paint, 18, 20);
    for i in 0..3 {
        assert!((got[i] as f64 - want[i]).abs() < 1e-3, "channel {i}: {} vs {}", got[i], want[i]);
    }
    assert_eq!(got[3], 1.0);
    // The smart object's source is converted and its cache rendered from it.
    let mut want = [0.0; 3];
    tf.apply(&[30.0 / 255.0, 60.0 / 255.0, 220.0 / 255.0], &mut want);
    let src = sm.source_tiles.get(0, 0).unwrap().px.rgba_f32(0);
    for i in 0..3 {
        assert!((src[i] as f64 - want[i]).abs() < 1e-3, "source channel {i}: {} vs {}", src[i], want[i]);
    }
    assert_eq!(px(&t, placed, 56, 56), src, "the cache shows the converted source");
    // The copied pattern is converted; the source document's pattern is not.
    assert_ne!(t.blobs[&pe.blob].as_slice(), s.d.blobs[&s.d.patterns[0].blob].as_slice());
    assert_eq!(s.d.blobs[&s.d.patterns[0].blob][..4], [100, 100, 100, 255]);
    // It looks the same, the smart object and the pattern overlay included.
    let (mut a, mut b) = (s.d.clone(), t.clone());
    a.node_mut(1).unwrap().visible = false;
    b.node_mut(1).unwrap().visible = false;
    // A fully opaque overlay shows the pattern itself; partial opacity would mix in each profile's numbers.
    a.node_mut(s.paint).unwrap().style.as_mut().unwrap().pattern_overlays[0].opacity = 1.0;
    b.node_mut(paint).unwrap().style.as_mut().unwrap().pattern_overlays[0].opacity = 1.0;
    let (la, lb) = (a.flatten_tile_linear(0, 0).unwrap(), b.flatten_tile_linear(0, 0).unwrap());
    let mut worst = (0f32, 0, 0);
    for y in 0..64 {
        for x in 0..64 {
            let o = (y * TILE + x) * 4;
            for c in 0..4 {
                let d = (la[o + c] - lb[o + c]).abs();
                if d > worst.0 {
                    worst = (d, x, y);
                }
            }
        }
    }
    assert!(worst.0 < 0.01, "composite differs by {worst:?}");
    // The result saves and loads.
    let back = reload(&t);
    assert_eq!(back.manifest(), t.manifest());
}

#[test]
fn a_pattern_the_target_already_holds_keeps_its_pixels() {
    let s = source();
    let pkg = s.d.export_nodes(&[s.paint]).unwrap();
    let mut t = target(8, ADOBE);
    let mine = [7u8, 8, 9, 255].repeat(16);
    let blob = t.blob_add(&mine).unwrap();
    t.set_document_m3(&json!({ "patterns": [{ "id": "p", "name": "Mine", "width": 4, "height": 4, "blob": blob }] }).to_string()).unwrap();
    t.import_nodes(&pkg, &opts(false)).unwrap();
    assert_eq!(t.patterns.len(), 1);
    assert_eq!(t.patterns[0].blob, blob);
    assert_eq!(t.blobs[&blob].as_slice(), mine.as_slice());
}

#[test]
fn an_8_bit_srgb_target_gets_an_identical_composite() {
    let s = source();
    let pkg = s.d.export_nodes(&[s.group]).unwrap();
    let mut t = target(8, SRGB);
    t.import_nodes(&pkg, &opts(false)).unwrap();
    let (mut a, mut b) = (s.d.clone(), t.clone());
    a.node_mut(1).unwrap().visible = false;
    b.node_mut(1).unwrap().visible = false;
    assert_eq!(a.flatten_tile_rgba8(0, 0).unwrap(), b.flatten_tile_rgba8(0, 0).unwrap());
}

#[test]
fn a_grayscale_target_gets_gray_pixels() {
    let s = source();
    let pkg = s.d.export_nodes(&[s.paint]).unwrap();
    let mut t = Document::new(64, 64, 8).unwrap();
    t.convert_mode(true).unwrap();
    let roots = t.import_nodes(&pkg, &opts(false)).unwrap();
    let p = px(&t, roots[0], 18, 20);
    assert!(p[0] == p[1] && p[1] == p[2] && p[3] == 1.0, "{p:?}");
    let src = px(&s.d, s.paint, 18, 20);
    assert!(p[0] > src[2] && p[0] < src[0], "a luminance between the channels: {p:?}");
}

#[test]
fn keep_numbers_leaves_pixel_values_unchanged() {
    let s = source();
    let pkg = s.d.export_nodes(&[s.paint]).unwrap();
    let mut t = target(8, ADOBE);
    let roots = t.import_nodes(&pkg, &opts(true)).unwrap();
    assert_eq!(px(&t, roots[0], 18, 20), px(&s.d, s.paint, 18, 20));
    let mut c = target(8, ADOBE);
    let conv = c.import_nodes(&pkg, &opts(false)).unwrap();
    assert_ne!(px(&c, conv[0], 18, 20), px(&s.d, s.paint, 18, 20), "converting changes them");
}

#[test]
fn an_offset_moves_pixels_masks_and_text() {
    let s = source();
    let pkg = s.d.export_nodes(&[s.paint, s.text]).unwrap();
    let mut t = target(8, SRGB);
    let roots = t.import_nodes(&pkg, &ImportOpts { dx: 5, dy: -3, ..ImportOpts::default() }).unwrap();
    assert_eq!(names(&t.nodes), vec!["Background", "Paint", "Words"]);
    assert_eq!(t.layer_bounds(roots[0]).unwrap(), Some([13, 5, 30, 30]));
    let m = t.node(roots[0]).unwrap().mask.as_ref().unwrap();
    assert_eq!(m.tiles.get(0, 0).unwrap().px.mask_f32(TILE * 8 + 5), 0.0);
    assert_eq!(m.tiles.get(0, 0).unwrap().px.mask_f32(TILE * 9 + 5), 1.0);
    let Kind::Text(tx) = &t.node(roots[1]).unwrap().kind else { panic!() };
    assert_eq!((tx.data.transform[4], tx.data.transform[5]), (25.0, 37.5));
    let vm = t.node(roots[0]).unwrap().vector_mask.as_ref().unwrap();
    assert_eq!(vm.path.subpaths[0].points[0][..2], [9.0, 1.0]);
}

#[test]
fn import_goes_above_a_layer_or_into_a_group() {
    let s = source();
    let pkg = s.d.export_nodes(&[s.paint]).unwrap();
    let mut t = target(8, SRGB);
    let a = t.add_layer("A", 1).unwrap();
    let g = t.add_group("G", a).unwrap();
    let r = t.import_nodes(&pkg, &ImportOpts { above: 1, ..ImportOpts::default() }).unwrap();
    assert_eq!(t.nodes.iter().map(|n| n.id).collect::<Vec<_>>(), vec![1, r[0], a, g]);
    let r2 = t.import_nodes(&pkg, &ImportOpts { parent: g, ..ImportOpts::default() }).unwrap();
    assert_eq!(children(&t, g).iter().map(|n| n.id).collect::<Vec<_>>(), vec![r2[0]]);
    let r3 = t.import_nodes(&pkg, &ImportOpts { index: Some(1), ..ImportOpts::default() }).unwrap();
    assert_eq!(t.nodes[1].id, r3[0]);
    assert!(t.import_nodes(&pkg, &ImportOpts { index: Some(99), ..ImportOpts::default() }).is_err());
    assert!(t.import_nodes(&pkg, &ImportOpts { parent: a, ..ImportOpts::default() }).is_err(), "not a group");
    assert!(t.import_nodes(&pkg, &ImportOpts { parent: g, above: a, ..ImportOpts::default() }).is_err(), "not in that group");
}

#[test]
fn a_background_arrives_as_a_normal_layer_and_the_source_is_untouched() {
    let s = source();
    let before = s.d.manifest();
    let pkg = s.d.export_nodes(&[1]).unwrap();
    assert_eq!(s.d.manifest(), before);
    let mut t = target(8, SRGB);
    let r = t.import_nodes(&pkg, &opts(false)).unwrap();
    let n = t.node(r[0]).unwrap();
    assert!(!n.background && !n.locks.position && !n.locks.transparency);
    assert_eq!(t.background_id(), None, "the target has no Background flag but its own");
}

#[test]
fn package_bounds_are_the_union_of_the_layer_bounds() {
    let s = source();
    let pkg = s.d.export_nodes(&[s.paint, s.text]).unwrap();
    assert_eq!(package_bounds(&pkg).unwrap(), Some([8, 8, 30, 30]));
}

#[test]
fn malformed_packages_are_refused() {
    let s = source();
    let pkg = s.d.export_nodes(&[s.group]).unwrap();
    let mut t = target(8, SRGB);
    let before = t.manifest();
    let cut = |n: usize| pkg[..pkg.len() - n].to_vec();
    let mut bad_magic = pkg.clone();
    bad_magic[0] = b'X';
    let mut bad_version = pkg.clone();
    bad_version[4] = 9;
    let mut bad_json = pkg.clone();
    let at = 4 + 4 + 1 + 16 + 4;
    bad_json[at] = b'#';
    for (what, p) in [("empty", vec![]), ("magic", bad_magic), ("version", bad_version), ("json", bad_json), ("truncated", cut(3)), ("missing tile", cut(pkg.len() - pkg.len() / 2))] {
        assert!(t.import_nodes(&p, &opts(false)).is_err(), "{what}");
    }
    let mut extra = pkg.clone();
    extra.extend_from_slice(&[0, 0, 0]);
    assert!(t.import_nodes(&extra, &opts(false)).is_err(), "trailing bytes");
    assert_eq!(t.manifest(), before, "a refused package changes nothing");
    assert!(s.d.export_nodes(&[]).is_err());
    assert!(s.d.export_nodes(&[999]).is_err());
}

// A 64 x 64 document with a 100 x 80 artboard holding one painted layer and two artboard guides.
fn artboard_source() -> (Document, u32) {
    let mut d = Document::new(64, 64, 8).unwrap();
    d.assign_profile(Some(&Profile::builtin(SRGB).unwrap())).unwrap();
    let a = d.new_artboard("Board", 100.0, 80.0, r#"{"type":"white"}"#, 0).unwrap();
    let paint = d.add_layer("Paint", a).unwrap();
    d.move_node(paint, a, 0).unwrap();
    d.put_rgba8(paint, 70, 60, 4, 4, &[0u8, 0, 255, 255].repeat(16)).unwrap();
    d.add_guide("x", 50.0, a).unwrap();
    d.add_guide("y", 40.0, a).unwrap();
    (d, a)
}

#[test]
fn an_artboard_imported_at_the_root_keeps_its_rect_and_guides_and_the_canvas_grows() {
    use crate::path::Axis;
    let (s, a) = artboard_source();
    assert_eq!((s.width, s.height), (100, 80));
    let pkg = s.export_nodes(&[a]).unwrap();
    let mut t = target(8, SRGB);
    let r = t.import_nodes(&pkg, &ImportOpts { dx: 10, dy: 5, ..ImportOpts::default() }).unwrap();
    let ab = t.node(r[0]).unwrap().artboard.clone().expect("the artboard stays");
    assert_eq!(ab.rect, [10.0, 5.0, 110.0, 85.0]);
    assert_eq!((t.width, t.height), (110, 85), "the canvas grows to hold the artboard");
    let mut pos: Vec<(Axis, f64)> =
        ab.guide_ids.iter().map(|id| t.vector.guides.iter().find(|g| g.id == *id).map(|g| (g.axis, g.pos)).expect("a guide of the target")).collect();
    pos.sort_by(|x, y| x.1.total_cmp(&y.1));
    assert_eq!(pos, vec![(Axis::Y, 45.0), (Axis::X, 60.0)]);
    let paint = children(&t, r[0])[0].id;
    assert_eq!(t.layer_bounds(paint).unwrap(), Some([80, 65, 4, 4]));
    let again = t.import_nodes(&pkg, &opts(false)).unwrap();
    let ids = &t.node(again[0]).unwrap().artboard.as_ref().unwrap().guide_ids;
    assert_eq!(ids.len(), 2);
    assert!(ids.iter().all(|id| !ab.guide_ids.contains(id)), "every import gets its own guides");
    assert_eq!(reload(&t).manifest(), t.manifest());
}

#[test]
fn an_artboard_imported_into_a_group_becomes_a_group_named_after_it() {
    let (s, a) = artboard_source();
    let pkg = s.export_nodes(&[a]).unwrap();
    let mut t = target(8, SRGB);
    let g = t.add_group("G", 1).unwrap();
    let guides = t.vector.guides.len();
    let r = t.import_nodes(&pkg, &ImportOpts { parent: g, ..ImportOpts::default() }).unwrap();
    let n = t.node(r[0]).unwrap();
    assert!(n.artboard.is_none() && n.is_group());
    assert_eq!(n.name, "Board");
    assert_eq!(names(&children(&t, r[0])), vec!["Paint"]);
    assert_eq!((t.width, t.height), (64, 64), "the canvas stays");
    assert_eq!(t.vector.guides.len(), guides, "artboard guides stay behind");
    assert_eq!(reload(&t).manifest(), t.manifest());
}
