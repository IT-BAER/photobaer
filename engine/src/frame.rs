//! Frames (Layer > Frame from Layers): a frame is a group marked with its shape whose rectangle or ellipse
//! vector mask clips the placed content inside it. A child module of `doc`.

use super::*;
use crate::geom;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FrameShape {
    Rect,
    Ellipse,
}

impl Document {
    /// Puts each pixel layer or smart object of `ids` into a new frame of `shape` sized to the layer's
    /// pixel bounds and named after it, in the layer's place. Returns the frame ids in the order of `ids`.
    pub fn frame_from_layers(&mut self, ids: &[u32], shape: FrameShape) -> Result<Vec<u32>, String> {
        self.check_idle()?;
        if ids.is_empty() {
            return Err("Frame from Layers needs at least one layer.".into());
        }
        let mut plans = Vec::with_capacity(ids.len());
        for (i, &id) in ids.iter().enumerate() {
            if ids[..i].contains(&id) {
                return Err(format!("node {id} listed twice"));
            }
            let n = self.node(id)?;
            if !matches!(n.kind, Kind::Pixel(_) | Kind::Smart(_)) || n.background {
                return Err("Only pixel layers and smart objects can become frames.".into());
            }
            let [x, y, w, h] = self.layer_bounds(id)?.ok_or("Empty layers cannot become frames.")?;
            plans.push((id, n.name.clone(), [x as f64, y as f64, (x + w) as f64, (y + h) as f64]));
        }
        let mut out = Vec::with_capacity(plans.len());
        for (id, name, b) in plans {
            let gid = self.group_nodes(&[id])?;
            let g = self.node_mut(gid)?;
            g.name = name;
            g.frame = Some(shape);
            let path = match shape {
                FrameShape::Rect => geom::rect(b, [0.0; 4]),
                FrameShape::Ellipse => geom::ellipse(b),
            };
            g.vector_mask = Some(VectorMask { path, enabled: true, linked: true, inverted: false, density: 1.0, feather: 0.0 });
            out.push(gid);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    // 256x256 with a white Background (1) and an opaque red layer moved to (50, 60).
    fn doc() -> (Document, u32) {
        let mut d = Document::new(256, 256, 8).unwrap();
        d.fill(1, Target::Pixels, 255, 255, 255, 255).unwrap();
        let l = d.add_layer("Photo", 1).unwrap();
        d.fill(l, Target::Pixels, 255, 0, 0, 255).unwrap();
        d.offset_layer(l, 50, 60).unwrap();
        (d, l)
    }

    fn at(d: &Document, x: usize, y: usize) -> [u8; 4] {
        let f = d.flatten_tile_rgba8(0, 0).unwrap();
        let o = (y * TILE + x) * 4;
        [f[o], f[o + 1], f[o + 2], f[o + 3]]
    }

    #[test]
    fn a_layer_becomes_the_content_of_a_frame_at_its_bounds() {
        let (mut d, l) = doc();
        let f = d.frame_from_layers(&[l], FrameShape::Rect).unwrap();
        assert_eq!(f.len(), 1);
        let g = d.node(f[0]).unwrap();
        assert_eq!(g.name, "Photo");
        assert_eq!(g.frame, Some(FrameShape::Rect));
        assert!(matches!(&g.kind, Kind::Group(ch) if ch.len() == 1 && ch[0].id == l));
        let vm = g.vector_mask.as_ref().unwrap();
        assert_eq!(geom::bounds(&vm.path), Some([50.0, 60.0, 306.0, 316.0]));
        // The frame sits where the layer was: directly above the Background.
        assert_eq!(d.nodes.iter().map(|n| n.id).collect::<Vec<_>>(), vec![1, f[0]]);
        let v: Value = serde_json::from_str(&d.layers_json()).unwrap();
        assert_eq!(v[1]["frame"], "rect");
        assert!(v[0].get("frame").is_none());
    }

    #[test]
    fn an_ellipse_frame_clips_its_content() {
        let (mut d, l) = doc();
        d.frame_from_layers(&[l], FrameShape::Ellipse).unwrap();
        // Corner of the layer bounds lies outside the ellipse, its center inside.
        assert_eq!(at(&d, 52, 62), [255, 255, 255, 255]);
        assert_eq!(at(&d, 178, 188), [255, 0, 0, 255]);
    }

    #[test]
    fn frames_refuse_other_kinds_empty_layers_and_change_nothing() {
        let (mut d, l) = doc();
        let empty = d.add_layer("Empty", l).unwrap();
        let g = d.add_group("G", l).unwrap();
        let before = d.layers_json();
        assert!(d.frame_from_layers(&[l, g], FrameShape::Rect).is_err());
        assert!(d.frame_from_layers(&[l, empty], FrameShape::Rect).unwrap_err().contains("Empty"));
        assert!(d.frame_from_layers(&[l, l], FrameShape::Rect).is_err());
        assert_eq!(d.layers_json(), before);
    }

    #[test]
    fn frames_survive_the_manifest() {
        let (mut d, l) = doc();
        let f = d.frame_from_layers(&[l], FrameShape::Ellipse).unwrap()[0];
        let loaded = Document::from_manifest(&d.manifest()).unwrap();
        assert_eq!(loaded.node(f).unwrap().frame, Some(FrameShape::Ellipse));
        let mut m: Value = serde_json::from_str(&d.manifest()).unwrap();
        m["layers"][0]["frame"] = "rect".into();
        assert!(Document::from_manifest(&m.to_string()).err().unwrap().contains("frame"), "a frame must be a group");
    }
}
