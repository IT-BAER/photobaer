//! Layers from one document into another (Duplicate Layer to another document, dragging layers
//! between tabs): a self-contained package of node subtrees, imported with new ids and converted
//! to the target's color mode, profile and depth. A child module of `doc`.
//!
//! Package: b"PBNT" | u32 version | u8 has bounds | 4 x i32 bounds | u32 length + manifest JSON |
//! u32 count | count x (u64 id, u32 length, bytes): every tile and blob the manifest references.
//! All integers little-endian.

use super::*;
use super::color_mode::ModeSpec;
use super::profile::ConvertOpts;
use crate::icc::Intent;
use crate::path::{Axis, Guide, VectorPath};

const MAGIC: &[u8; 4] = b"PBNT";
const VERSION: u32 = 1;

/// Where and how a package is imported.
#[derive(Deserialize, Default, Clone, Copy)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportOpts {
    /// The group to import into; 0 = the root.
    #[serde(default)]
    pub parent: u32,
    /// The sibling in `parent` to go directly above; 0 = the top of `parent`.
    #[serde(default)]
    pub above: u32,
    /// The position in `parent`, 0 = the bottom; overrides `above`.
    #[serde(default)]
    pub index: Option<u32>,
    #[serde(default)]
    pub dx: i32,
    #[serde(default)]
    pub dy: i32,
    /// Don't Color Manage: the numbers stay; mode and depth still change.
    #[serde(default)]
    pub keep: bool,
    #[serde(default)]
    pub intent: Intent,
    #[serde(default)]
    pub black_point_compensation: bool,
}

/// The union `[x, y, w, h]` of the exported layers' content bounds, None without content.
pub fn package_bounds(pkg: &[u8]) -> Result<Option<[i32; 4]>, String> {
    Ok(read_package(pkg)?.0)
}

type Parsed<'a> = (Option<[i32; 4]>, &'a str, Vec<(u64, &'a [u8])>);

fn read_package(pkg: &[u8]) -> Result<Parsed<'_>, String> {
    let bad = || "not a layer package".to_string();
    let mut at = 0usize;
    let mut take = |n: usize| -> Result<&[u8], String> {
        let s = pkg.get(at..at.checked_add(n).ok_or_else(bad)?).ok_or_else(bad)?;
        at += n;
        Ok(s)
    };
    if take(4)? != MAGIC {
        return Err(bad());
    }
    let u32_at = |b: &[u8]| u32::from_le_bytes(b.try_into().expect("four bytes"));
    let version = u32_at(take(4)?);
    if version != VERSION {
        return Err(format!("unsupported layer package version {version}"));
    }
    let has = take(1)?[0];
    let mut b = [0i32; 4];
    for v in &mut b {
        *v = i32::from_le_bytes(take(4)?.try_into().expect("four bytes"));
    }
    let bounds = match has {
        0 => None,
        1 if b[2] > 0 && b[3] > 0 => Some(b),
        _ => return Err(bad()),
    };
    let len = u32_at(take(4)?) as usize;
    let json = std::str::from_utf8(take(len)?).map_err(|_| bad())?;
    let count = u32_at(take(4)?) as usize;
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    for _ in 0..count {
        let id = u64::from_le_bytes(take(8)?.try_into().expect("eight bytes"));
        let len = u32_at(take(4)?) as usize;
        if !seen.insert(id) {
            return Err(format!("tile {id} is listed twice"));
        }
        entries.push((id, take(len)?));
    }
    if at != pkg.len() {
        return Err(bad());
    }
    Ok((bounds, json, entries))
}

// Every tile plane a node holds itself (not its children's).
fn planes(n: &Node) -> Vec<&Tiles> {
    let mut v: Vec<&Tiles> = n.pixel_tiles().into_iter().chain(n.mask.as_ref().map(|m| &m.tiles)).collect();
    match &n.kind {
        Kind::Text(t) => v.extend(t.cache.as_ref()),
        Kind::Smart(s) => {
            v.push(&s.source_tiles);
            v.extend(s.filters.iter().filter_map(|f| f.mask.as_ref()).chain(s.stack_mask.as_ref()).map(|m| &m.tiles));
        }
        _ => {}
    }
    v
}

fn planes_mut(n: &mut Node) -> Vec<&mut Tiles> {
    let mut v: Vec<&mut Tiles> = n.mask.as_mut().map(|m| &mut m.tiles).into_iter().collect();
    match &mut n.kind {
        Kind::Pixel(t) => v.push(t),
        Kind::Text(t) => v.extend(t.cache.as_mut()),
        Kind::Smart(s) => {
            let s = &mut **s;
            v.push(&mut s.cache);
            v.push(&mut s.source_tiles);
            v.extend(s.filters.iter_mut().filter_map(|f| f.mask.as_mut()).chain(s.stack_mask.as_mut()).map(|m| &mut m.tiles));
        }
        _ => {}
    }
    v
}

fn walk_mut(nodes: &mut [Node], f: &mut impl FnMut(&mut Node)) {
    for n in nodes {
        f(n);
        if let Kind::Group(ch) = &mut n.kind {
            walk_mut(ch, f);
        }
    }
}

fn walk(nodes: &[Node], f: &mut impl FnMut(&Node)) {
    for n in nodes {
        f(n);
        if let Kind::Group(ch) = &n.kind {
            walk(ch, f);
        }
    }
}

// Every `{ "$blob": id }` in a PSD filter record through `map`.
fn remap_psd(v: &mut serde_json::Value, map: &HashMap<u64, u64>) {
    match v {
        serde_json::Value::Array(a) => a.iter_mut().for_each(|x| remap_psd(x, map)),
        serde_json::Value::Object(o) => {
            if o.len() == 1 {
                if let Some(new) = o.get("$blob").and_then(|id| id.as_u64()).and_then(|id| map.get(&id)) {
                    o.insert("$blob".into(), (*new).into());
                    return;
                }
            }
            o.values_mut().for_each(|x| remap_psd(x, map));
        }
        _ => {}
    }
}

fn remap_filter(f: &mut Filter, map: &HashMap<u64, u64>) {
    let Some(&new) = f.blob().and_then(|old| map.get(&old)) else { return };
    let Ok(spec) = f.spec() else { return };
    let key = if spec.adjustment {
        "table"
    } else {
        match spec.params.iter().find(|p| matches!(p.kind, filters::PKind::Blob)) {
            Some(p) => p.key,
            None => return,
        }
    };
    f.params.insert(key.into(), new.into());
}

impl Document {
    /// A package of `ids` and their subtrees (a node inside another listed node travels with it),
    /// in stack order, with the tiles, blobs and patterns they use. A Background becomes a layer.
    pub fn export_nodes(&self, ids: &[u32]) -> Result<Vec<u8>, String> {
        self.check_idle()?;
        if ids.is_empty() {
            return Err("Select a layer to duplicate.".into());
        }
        let mut paths = ids.iter().map(|&id| self.find_path(id)).collect::<Result<Vec<_>, _>>()?;
        paths.sort();
        paths.dedup();
        let inside = |p: &Vec<usize>, q: &Vec<usize>| q.len() < p.len() && p[..q.len()] == q[..];
        let tops: Vec<Vec<usize>> = paths.iter().filter(|p| !paths.iter().any(|q| inside(p, q))).cloned().collect();
        let mut sub = self.clone();
        sub.nodes = tops.iter().map(|p| node_at(&self.nodes, p).clone()).collect();
        for n in &mut sub.nodes {
            if n.background {
                n.background = false;
                (n.locks.transparency, n.locks.position) = (false, false);
            }
        }
        (sub.selection, sub.last_selection) = (None, None);
        sub.channels.clear();
        sub.layer_comps.clear();
        sub.vector.paths.clear();
        (sub.vector.info, sub.vector.variables, sub.vector.annotations) = (None, None, None);
        let used = RefCell::new(HashSet::new());
        let record = |id: &str| {
            used.borrow_mut().insert(id.to_string());
            true
        };
        walk(&sub.nodes, &mut |n| {
            if let Some(st) = &n.style {
                st.pattern_ids().for_each(|id| {
                    record(id);
                });
            }
            match &n.kind {
                Kind::Fill(c) => {
                    c.pattern_id().map(record);
                }
                Kind::Shape(s) => {
                    let _ = s.validate(record);
                }
                _ => {}
            }
        });
        let used = used.into_inner();
        sub.patterns.retain(|p| used.contains(&p.id));
        // Content bounds of the leaves.
        let mut bounds: Option<[i32; 4]> = None;
        walk(&sub.nodes, &mut |n| {
            if n.is_group() {
                return;
            }
            if let Ok(Some(b)) = self.layer_bounds(n.id) {
                bounds = Some(match bounds {
                    None => b,
                    Some(u) => {
                        let (x0, y0) = (u[0].min(b[0]), u[1].min(b[1]));
                        [x0, y0, (u[0] + u[2]).max(b[0] + b[2]) - x0, (u[1] + u[3]).max(b[1] + b[3]) - y0]
                    }
                });
            }
        });
        let json = sub.manifest();
        let probe = Document::from_manifest(&json)?;
        let mut wanted: Vec<u64> = probe.loading.as_ref().expect("a manifest loads").pending_ids.iter().copied().collect();
        wanted.sort_unstable();
        let mut pixels: HashMap<u64, Arc<Pixels>> = HashMap::new();
        walk(&sub.nodes, &mut |n| {
            for t in planes(n) {
                for (_, tile) in t.iter() {
                    pixels.entry(tile.id).or_insert_with(|| tile.px.clone());
                }
            }
        });
        let mut out = Vec::with_capacity(json.len() + 64);
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&VERSION.to_le_bytes());
        out.push(u8::from(bounds.is_some()));
        for v in bounds.unwrap_or_default() {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&(json.len() as u32).to_le_bytes());
        out.extend_from_slice(json.as_bytes());
        out.extend_from_slice(&(wanted.len() as u32).to_le_bytes());
        for id in wanted {
            let bytes = match (sub.blobs.get(&id), pixels.get(&id)) {
                (Some(b), _) => b.to_vec(),
                (None, Some(px)) => px.to_bytes(),
                (None, None) => return Err(format!("unknown tile id {id}")),
            };
            out.extend_from_slice(&id.to_le_bytes());
            out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            out.extend_from_slice(&bytes);
        }
        Ok(out)
    }

    /// Imports a package from `export_nodes` with new ids: converted to this document's mode,
    /// profile (unless `keep`) and depth, moved by (dx, dy). Returns the new top-level ids in
    /// stack order. A refused package leaves the document unchanged.
    pub fn import_nodes(&mut self, pkg: &[u8], opts: &ImportOpts) -> Result<Vec<u32>, String> {
        self.check_idle()?;
        let (_, json, entries) = read_package(pkg)?;
        let mut p = Document::from_manifest(json)?;
        for (id, bytes) in entries {
            p.put_tile(id, bytes)?;
        }
        p.finish_load()?;
        let parent_path = if opts.parent == 0 {
            Vec::new()
        } else {
            let path = self.find_path(opts.parent)?;
            if !node_at(&self.nodes, &path).is_group() {
                return Err(format!("node {} is not a group", opts.parent));
            }
            path
        };
        let len = list_mut(&mut self.nodes, &parent_path).len();
        let index = if let Some(i) = opts.index {
            if i as usize > len {
                return Err(format!("index {i} is out of range 0..={len}"));
            }
            i as usize
        } else if opts.above == 0 {
            len
        } else {
            let path = self.find_path(opts.above)?;
            let (last, prefix) = path.split_last().expect("path");
            if prefix != parent_path.as_slice() {
                return Err(format!("node {} is not in that group", opts.above));
            }
            last + 1
        };
        if !parent_path.is_empty() {
            p.nodes.iter_mut().for_each(|n| n.artboard = None);
        }
        p.conform_to(self, opts)?;
        p.offset_all(opts.dx, opts.dy)?;
        // The canvas grows right and down to hold an artboard imported at the root.
        let (mut w, mut h) = (self.width as i32, self.height as i32);
        for a in p.nodes.iter().filter_map(|n| n.artboard.as_ref()) {
            (w, h) = (w.max(a.rect[2].ceil() as i32), h.max(a.rect[3].ceil() as i32));
        }
        let grow = (w, h) != (self.width as i32, self.height as i32);
        if grow {
            validate_dims(w as u32, h as u32, self.depth)?;
        }
        // From here on nothing fails: ids are taken from this document.
        let mut nodes = std::mem::take(&mut p.nodes);
        let mut tile_ids: HashMap<u64, u64> = HashMap::new();
        walk_mut(&mut nodes, &mut |n| {
            for t in planes_mut(n) {
                for tile in t.0.values_mut() {
                    tile.id = *tile_ids.entry(tile.id).or_insert_with(|| self.alloc_tile_id());
                }
            }
        });
        let mut blob_ids: HashMap<u64, u64> = HashMap::new();
        let mut old_blobs: Vec<u64> = p.blobs.keys().copied().collect();
        old_blobs.sort_unstable();
        for old in old_blobs {
            let new = self.alloc_tile_id();
            self.blobs.insert(new, p.blobs[&old].clone());
            blob_ids.insert(old, new);
        }
        let mut used_links = HashSet::new();
        walk(&self.nodes, &mut |n| {
            used_links.insert(n.link);
        });
        let mut next_link = used_links.iter().copied().max().unwrap_or(0) + 1;
        let mut links: HashMap<u32, u32> = HashMap::new();
        walk_mut(&mut nodes, &mut |n| {
            if n.link != 0 {
                n.link = *links.entry(n.link).or_insert_with(|| {
                    next_link += 1;
                    next_link - 1
                });
            }
            match &mut n.kind {
                Kind::Smart(s) => {
                    s.source_blob = s.source_blob.map(|b| blob_ids.get(&b).copied().unwrap_or(b));
                    for f in &mut s.filters {
                        remap_filter(&mut f.filter, &blob_ids);
                        if let Some(v) = f.psd.as_mut() {
                            remap_psd(v, &blob_ids);
                        }
                    }
                }
                Kind::Adjustment(adjust::Adjustment::ColorLookup(c)) => {
                    c.table = c.table.map(|b| blob_ids.get(&b).copied().unwrap_or(b));
                }
                _ => {}
            }
        });
        for mut pe in std::mem::take(&mut p.patterns) {
            if self.patterns.iter().all(|q| q.id != pe.id) {
                pe.blob = blob_ids.get(&pe.blob).copied().unwrap_or(pe.blob);
                self.patterns.push(pe);
            }
        }
        // An artboard brings its guides along, moved by (dx, dy), under new ids.
        let mut next_guide = self.vector.guides.iter().map(|g| g.id).max().unwrap_or(0) + 1;
        for a in nodes.iter_mut().filter_map(|n| n.artboard.as_mut()) {
            let mut ids = Vec::new();
            for g in a.guide_ids.iter().filter_map(|id| p.vector.guides.iter().find(|g| g.id == *id)) {
                let pos = g.pos + (if g.axis == Axis::X { opts.dx } else { opts.dy }) as f64;
                self.vector.guides.push(Guide { id: next_guide, axis: g.axis, pos });
                ids.push(next_guide);
                next_guide += 1;
            }
            a.guide_ids = ids;
        }
        for n in &mut nodes {
            self.renumber(n);
        }
        let ids: Vec<u32> = nodes.iter().map(|n| n.id).collect();
        let list = list_mut(&mut self.nodes, &parent_path);
        for (k, n) in nodes.into_iter().enumerate() {
            list.insert(index + k, n);
        }
        if grow {
            self.crop_to([0, 0, w, h], false)?;
        }
        Ok(ids)
    }

    // Color mode, profile and depth of `target`; `self` is a loaded package.
    fn conform_to(&mut self, target: &Document, opts: &ImportOpts) -> Result<(), String> {
        if self.vector.mode.is_some() {
            self.set_color_mode(if self.vector.gray { &ModeSpec::Gray } else { &ModeSpec::Rgb })?;
        }
        // A deeper target converts the depth first, so the color conversion keeps the precision.
        if target.depth > self.depth {
            self.convert_depth(target.depth)?;
        }
        if opts.keep {
            if target.vector.gray && !self.vector.gray {
                self.set_color_mode(&ModeSpec::Gray)?;
            }
        } else {
            let (src, dst) = (self.source_profile_ref()?, target.source_profile_ref()?);
            let same = match (src.icc(), dst.icc()) {
                (Some(a), Some(b)) => a == b,
                _ => src.name == dst.name && src.space == dst.space,
            };
            if !same {
                let co = ConvertOpts { intent: opts.intent, black_point_compensation: opts.black_point_compensation, dither: false };
                self.convert_to_profile(&dst, co)?;
            }
        }
        if target.depth != self.depth {
            self.convert_depth(target.depth)?;
        }
        Ok(())
    }

    // Every node of a loaded package by (dx, dy): layers with their masks, unlinked masks,
    // the masks of groups, adjustment and fill layers, vector masks and artboards.
    fn offset_all(&mut self, dx: i32, dy: i32) -> Result<(), String> {
        if dx == 0 && dy == 0 {
            return Ok(());
        }
        let mut locks = HashMap::new();
        walk_mut(&mut self.nodes, &mut |n| {
            locks.insert(n.id, n.locks);
            n.locks = Locks::default();
        });
        let mut ids = Vec::new();
        super::canvas::collect_ids(&self.nodes, &mut ids);
        let shift = |p: &mut VectorPath| p.translate(dx as f64, dy as f64);
        for &id in &ids {
            let n = self.node(id)?;
            let layer = matches!(n.kind, Kind::Pixel(_) | Kind::Smart(_) | Kind::Shape(_) | Kind::Text(_));
            let (mask, mask_linked) = (n.mask.is_some(), n.mask.as_ref().is_some_and(|m| m.linked));
            if layer {
                self.offset_layer(id, dx, dy)?;
            }
            if mask && !(layer && mask_linked) {
                self.offset_mask(id, dx, dy)?;
            }
            let n = self.node_mut(id)?;
            if let Some(vm) = n.vector_mask.as_mut().filter(|vm| !(layer && vm.linked)) {
                shift(&mut vm.path);
            }
            if let Some(a) = n.artboard.as_mut() {
                let (x, y) = (dx as f64, dy as f64);
                a.rect = [a.rect[0] + x, a.rect[1] + y, a.rect[2] + x, a.rect[3] + y];
            }
        }
        walk_mut(&mut self.nodes, &mut |n| n.locks = locks[&n.id]);
        Ok(())
    }
}
