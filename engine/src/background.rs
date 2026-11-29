//! The Background layer: at most one, always the bottom top-level pixel layer, opaque on the
//! canvas, transparency and position locked, and it takes no blend mode, opacity, fill, masks or
//! layer style. A child module of `doc`.

use super::*;

const CONVERT: &str = "Convert it with Layer > New > Layer from Background first.";

impl Document {
    /// The Background layer's id, if the document has one.
    pub fn background_id(&self) -> Option<u32> {
        self.nodes.first().filter(|n| n.background).map(|n| n.id)
    }

    /// The colour that fills the hole a lift leaves in layer `id`: the caller's for the Background
    /// (which must get one unless the lift is a copy), none for any other layer.
    pub(super) fn hole_for(&self, id: u32, bg: Option<[u8; 3]>, copy: bool) -> Result<Option<[u8; 3]>, String> {
        if self.background_id() != Some(id) {
            return Ok(None);
        }
        if bg.is_none() && !copy {
            return Err("The Background layer needs a background color for the area a move leaves.".into());
        }
        Ok(bg)
    }

    pub(super) fn refuse_background(&self, id: u32, what: &str) -> Result<(), String> {
        if self.background_id() == Some(id) {
            return Err(format!("The Background layer cannot take {what}. {CONVERT}"));
        }
        Ok(())
    }

    // `move_node(id, parent, index)` may neither lift the Background nor put a node below it.
    pub(super) fn check_background_move(&self, id: u32, parent: u32, index: u32) -> Result<(), String> {
        let Some(bg) = self.background_id() else { return Ok(()) };
        let bottom = parent == 0 && index == 0;
        if id == bg && !bottom {
            return Err(format!("The Background layer stays at the bottom. {CONVERT}"));
        }
        if id != bg && bottom {
            return Err("No layer can go below the Background layer.".into());
        }
        Ok(())
    }

    // Props that would change how the Background looks or unlock it are refused; neutral values pass.
    pub(super) fn check_background_props(&self, id: u32, p: &PropsIn, blend: Option<Blend>) -> Result<(), String> {
        if self.background_id() != Some(id) {
            return Ok(());
        }
        if p.opacity.is_some_and(|v| v < 1.0) || p.fill.is_some_and(|v| v < 1.0) {
            return self.refuse_background(id, "opacity or fill");
        }
        if blend.is_some_and(|b| b != Blend::Normal) {
            return self.refuse_background(id, "a blend mode");
        }
        if p.clipping == Some(true) {
            return self.refuse_background(id, "a clipping mask");
        }
        if p.locks.as_ref().is_some_and(|l| l.transparency == Some(false) || l.position == Some(false)) {
            return Err(format!("The Background layer stays locked. {CONVERT}"));
        }
        Ok(())
    }

    /// Layer > New > Background from Layer: pixel layer `id` as it looks (opacity, fill and an
    /// enabled mask applied) over `color` becomes the opaque Background at the bottom of the
    /// stack; its mask, vector mask, style and blending options go.
    pub fn background_from_layer(&mut self, id: u32, color: [u8; 3]) -> Result<(), String> {
        self.check_idle()?;
        if self.background_id().is_some() {
            return Err("The document already has a Background layer.".into());
        }
        let node = self.node(id)?;
        if !matches!(node.kind, Kind::Pixel(_)) {
            return Err(format!("Background from Layer needs a pixel layer; node {id} is a {} layer.", node.kind_name()));
        }
        let max = max_value(self.depth) as f32;
        let k = node.opacity * node.fill;
        let mask = node.mask.as_ref().filter(|m| m.enabled);
        let c = color.map(|v| v as f32 / 255.0);
        let (w, h, t) = (self.width as i32, self.height as i32, TILE as i32);
        let mut out = Vec::new();
        let mut buf = vec![0f32; TILE_PIXELS * 4];
        for ty in 0..self.tiles_y() as i32 {
            for tx in 0..self.tiles_x() as i32 {
                let src = node.pixel_tiles()?.get(tx, ty);
                let mt = mask.map(|m| (m.tiles.get(tx, ty), m.default as f32 / max));
                for p in 0..TILE_PIXELS {
                    let (x, y) = (tx * t + (p % TILE) as i32, ty * t + (p / TILE) as i32);
                    // Past the canvas stays transparent, so Canvas Size can extend it with its own color.
                    let v = if x < w && y < h {
                        let s = src.map_or([0.0; 4], |t| t.px.rgba_f32(p));
                        let m = mt.map_or(1.0, |(mt, def)| mt.map_or(def, |t| t.px.mask_f32(p)));
                        let a = (s[3] * k * m).clamp(0.0, 1.0);
                        [s[0] * a + c[0] * (1.0 - a), s[1] * a + c[1] * (1.0 - a), s[2] * a + c[2] * (1.0 - a), 1.0]
                    } else {
                        [0.0; 4]
                    };
                    buf[p * 4..p * 4 + 4].copy_from_slice(&v);
                }
                out.push((tx, ty, Pixels::from_straight(self.depth, &buf)));
            }
        }
        let mut tiles = Tiles::default();
        for (tx, ty, px) in out {
            tiles.put(tx, ty, Some(Tile { id: self.alloc_tile_id(), px: Arc::new(px) }));
        }
        let path = self.find_path(id)?;
        let (last, prefix) = path.split_last().expect("path");
        let mut n = list_mut(&mut self.nodes, prefix).remove(*last);
        n.kind = Kind::Pixel(tiles);
        n.name = "Background".into();
        (n.opacity, n.fill, n.blend, n.clipping) = (1.0, 1.0, Blend::Normal, false);
        (n.mask, n.vector_mask, n.style, n.blending) = (None, None, None, Blending::default());
        n.fx_anchor = [0, 0];
        n.locks.transparency = true;
        n.locks.position = true;
        n.background = true;
        self.nodes.insert(0, n);
        Ok(())
    }

    /// Puts opaque `color` under every canvas pixel of the Background that is not opaque, for ops
    /// that add or uncover area (crop, rotate, reveal, filters). False when nothing changed.
    pub fn fill_background(&mut self, color: [u8; 3]) -> Result<bool, String> {
        let Some(id) = self.background_id() else { return Ok(false) };
        let c = color.map(|v| v as f32 / 255.0);
        let (w, h, t) = (self.width as i32, self.height as i32, TILE as i32);
        let mut out = Vec::new();
        let mut buf = vec![0f32; TILE_PIXELS * 4];
        let tiles = self.node(id)?.pixel_tiles()?;
        for ty in 0..self.tiles_y() as i32 {
            for tx in 0..self.tiles_x() as i32 {
                let src = tiles.get(tx, ty);
                let mut hole = false;
                for p in 0..TILE_PIXELS {
                    let (x, y) = (tx * t + (p % TILE) as i32, ty * t + (p / TILE) as i32);
                    let s = src.map_or([0.0; 4], |t| t.px.rgba_f32(p));
                    let v = if x < w && y < h && s[3] < 1.0 {
                        hole = true;
                        let a = s[3].clamp(0.0, 1.0);
                        [s[0] * a + c[0] * (1.0 - a), s[1] * a + c[1] * (1.0 - a), s[2] * a + c[2] * (1.0 - a), 1.0]
                    } else {
                        s
                    };
                    buf[p * 4..p * 4 + 4].copy_from_slice(&v);
                }
                if hole {
                    out.push((tx, ty, Pixels::from_straight(self.depth, &buf)));
                }
            }
        }
        let changed = !out.is_empty();
        for (tx, ty, px) in out {
            let tile = Tile { id: self.alloc_tile_id(), px: Arc::new(px) };
            self.node_mut(id)?.pixel_tiles_mut()?.put(tx, ty, Some(tile));
        }
        Ok(changed)
    }

    /// Layer > New > Layer from Background: the Background becomes a normal, unlocked layer
    /// named `name` (kept when empty).
    pub fn layer_from_background(&mut self, id: u32, name: &str) -> Result<(), String> {
        self.check_idle()?;
        if self.background_id() != Some(id) {
            return Err(format!("node {id} is not the Background layer"));
        }
        let n = self.node_mut(id)?;
        n.background = false;
        n.locks.transparency = false;
        n.locks.position = false;
        if !name.is_empty() {
            n.name = name.to_string();
        }
        Ok(())
    }
}

// A loaded Background must be the bottom top-level pixel layer, plain (no blending options) and locked; otherwise only
// the flag goes, so the document still opens.
pub(super) fn conform_loaded_background(n: &mut Node, top_level: bool, index: usize) {
    let plain = n.opacity == 1.0 && n.fill == 1.0 && n.blend == Blend::Normal && !n.clipping;
    let bare = n.mask.is_none() && n.vector_mask.is_none() && n.style.is_none() && n.blending == Blending::default();
    if !top_level || index != 0 || !matches!(n.kind, Kind::Pixel(_)) || !plain || !bare || !n.locks.transparency || !n.locks.position {
        n.background = false;
    }
}
