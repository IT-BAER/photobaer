# photobaer plan: image editor with Photoshop-level features (web PWA + desktop)

## 0. Ground rules

- **Own implementation.** Features and file formats are built here; code, CSS and icons are
  always written here, never copied. Icons come from lucide (ISC). Sources: the public Adobe
  Photoshop user guide and the public PSD file format specification. Photoshop is an Adobe
  trademark.
- Own license chosen before the first public commit (decision D6).

## 1. Scope

Feature areas, following the public Photoshop menu structure. Each item is confirmed before it
enters a milestone.

| Area | Main content |
|---|---|
| layer | layers, groups, masks, vector masks, clipping, layer styles (10 effects), adjustment and fill layers, smart objects and smart filters, artboards, frames, align/distribute, shape boolean ops, video layers, copy CSS/SVG |
| tool | marquee, lasso (poly, magnetic), magic wand, quick/object selection, crop, perspective crop, slice, eyedropper, color sampler, ruler, count, note, healing (spot, brush, patch, content-aware move, red eye), brush, pencil, color replacement, mixer brush, clone and pattern stamp, history and art history brush, eraser (background, magic), gradient, paint bucket, blur/sharpen/smudge, dodge/burn/sponge, pen (freeform, curvature, anchor edit), type (horizontal, vertical, masks), path and direct selection, shapes, hand, rotate view, zoom |
| filter | blur (incl. lens, surface, blur gallery), distort, noise, pixelate, render (clouds, flame, tree, lighting, lens flare), sharpen (smart, unsharp), stylize (oil paint, wind, extrude), other (high pass, offset, custom), liquify, vanishing point, adaptive wide angle, lens correction, camera raw, filter gallery |
| view | zoom modes, rulers, guides, grid, pixel grid, smart guides, snapping, slices, screen modes, proof setup (CMYK plates, color blindness), gamut warning, pixel aspect ratio |
| edit | undo/redo/history, clipboard incl. paste in place/into/outside, fill, stroke, content-aware fill and scale, free transform, warp (split), puppet warp, perspective warp, auto-align/auto-blend, define brush/pattern/shape, color settings, assign/convert profile, preferences (19 pages), preset manager, spell check, find and replace text |
| file | new/open/save/save as/copy, place embedded/linked, export as, quick export PNG, layers to files, artboards to files/PDF, generate image assets, save for web, automate (batch, droplet, photomerge, merge to HDR, contact sheet, crop and straighten, image processor, load files into stack), scripts, file info, print, package |
| image | 22 adjustments, auto tone/contrast/color, image and canvas size, rotation, crop, trim, reveal all, apply image, calculations, modes (bitmap, grayscale, duotone, indexed, RGB, CMYK, Lab, multichannel; 8/16/32 bit), variables/data sets, analysis/measurement |
| window | 30 panels, document arrangement (tile, n-up, float), workspaces (essentials, photography, painting, motion, graphic and web) |
| select | all/deselect/inverse, color range, focus area, subject, select and mask, modify (border, smooth, expand, contract, feather), grow/similar, save/load selection, quick mask, layer selection |
| type | point/paragraph text, character and paragraph panels and styles, OpenType features, anti-alias modes, vertical text, warp text, convert to shape/work path, missing fonts, East Asian and Middle Eastern composers |
| help | about, shortcuts reference, legal notices |

Planned extras: AI background removal and select subject (withoutBG ONNX model, 140 MB,
Apache-2.0 but it contains DINOv3 material under the Meta DINOv3 License), RAW via LibRaw
(LGPL-2.1 or CDDL) plus lensfun data, PDF import (pdf.js), JS scripting via QuickJS, a CLI and a
local agent/MCP API, autosave recovery, i18n.

## 2. Architecture

Web-first. One code base; the PWA is the product, a desktop shell wraps the same build.

```
UI (TypeScript, React)  ── commands ──►  Engine worker: undo history (TS, engine snapshots)
        │                                              │
        ▼                                              ▼
Canvas view (WebGPU, WebGL2 fallback)  ◄── tiles ──  Engine (Rust → WASM, SIMD + threads)
                                                       │  document model (layer tree), tile store,
                                                       │  compositor CPU path,
                                                       │  filters CPU path, codecs
Workers: engine threads, AI (onnxruntime-web, WebGPU EP), RAW (LibRaw WASM, separate module)
Storage: OPFS (tiles, autosave, scratch disk), IndexedDB (presets, settings, recent files)
Shell: PWA (service worker, File Handling API, File System Access API) | Tauri 2 (desktop, later)
```

Key points:
- **Tiled document.** 256x256 tiles, copy-on-write, mip pyramid for zoomed-out views, paging to
  OPFS for documents larger than RAM.
- **GPU compositor.** All blend modes, masks, layer styles and adjustment layers as WGSL shaders;
  a bit-exact CPU path in Rust for export and tests. Photopea stores layer pixels in GPU memory
  and blends there (Photopea docs: 850 ms CPU vs 55 ms WebGL for a 10-layer 2048x1152 redraw).
- **Precision.** Internal 16-bit or float per channel from day 1, so 16/32-bit modes are not a rewrite.
- **History.** Command pattern plus tile snapshots; history panel and history brush read the same store.
- **Cross-origin isolation** (COOP/COEP headers) is required for SharedArrayBuffer and WASM threads.
  All hosting and CDN choices must support these headers.
- **Desktop.** Tauri 2 (WebView2 on Windows, WKWebView on macOS). It adds local font enumeration,
  native file associations and larger memory; no separate code path.

## 3. Libraries (license checked or to check before use)

| Need | Library | License | Note |
|---|---|---|---|
| PSD/PSB read/write | ag-psd (v31.x) | MIT | Does not re-render text or effects; own renderer needed. Own Rust codec later for PSB and speed |
| ICC, CMYK, soft proof | Little CMS 2 → WASM | MIT | |
| SWOP CMYK profiles | characterization data of CGATS/SWOP TR 003-2007 (Grade 3 coated) and TR 005-2007 (Grade 5 coated) | derived profiles may be distributed; the Technical Report must be named as the source | `scripts/swop-profiles.mjs` builds `engine/src/icc/swop-grade3.icc` and `swop-grade5.icc` from the TR CSV files (not in the repo); the profile description and copyright tags name the TR |
| PDF import | pdfjs-dist (v6.x) | Apache-2.0 | lazy-loaded when a PDF is opened |
| Deflate (synchronous) | pako (v2.1) | MIT AND Zlib | already shipped inside ag-psd; PSD ZIP channels, EXR DWA |
| EXR PIZ and DWA decoding | ported from OpenEXR | BSD-3-Clause | app/src/exr/piz.ts, dwa.ts; notice in app/src/exr/LICENSE |
| Text shaping | HarfBuzz (harfbuzzjs) | MIT | plus own line breaking and paragraph composer |
| Spell check | nspell / Hunspell WASM | MIT / MPL-LGPL | dictionary licenses vary per language |
| RAW | LibRaw → WASM | LGPL-2.1 or CDDL | ship as separate module, publish its source |
| Lens profiles | lensfun database | CC-BY-SA 3.0 (data) | attribution file |
| AI runtime | onnxruntime-web (1.31.1) | MIT | WebGPU execution provider, WASM CPU fallback; its 28.7 MB wasm loads on first AI use and is not precached |
| Subject and background model | IS-Net general-use (DIS), fp16 ONNX export by IMG.LY (huggingface.co/imgly/isnet-general-onnx, revision 440dea96) | Apache-2.0 (weights), MIT (export) | 88.2 MB, downloaded on first use after the user confirms, sha256-checked, cached; used by Select Subject, Remove Background, Select Background and Object Selection |
| Face runtime | @mediapipe/tasks-vision (1.1.1) | Apache-2.0 | Face Landmarker on the CPU in the model worker; its 13.5 MB wasm loads on first Face-Aware Liquify use and is not precached |
| Face model | MediaPipe Face Landmarker, float16 v1 (storage.googleapis.com/mediapipe-models, face_landmarker.task) | Apache-2.0 (Google model card "MediaPipe Face Mesh V2") | 3.8 MB, 478 landmarks, downloaded on first use after the user confirms, sha256-checked, cached; used by Face-Aware Liquify |
| Other AI models | SAM-family, LaMa inpainting, withoutBG | to check per model | BiRefNet_lite (MIT) does not run in ORT 1.31.1 in the browser (WebGPU storage-buffer limit, wasm32 memory); RMBG is non-commercial; withoutBG carries DINOv3 terms |
| PDF import | pdf.js | Apache-2.0 | |
| Scripting | QuickJS (quickjs-emscripten) | MIT | sandboxed, own DOM-like API |
| Image codecs | own Rust (png, jpeg-decoder, image-webp, ...) + browser codecs | MIT/Apache | AVIF/HEIC/JXL per license |

## 4. Milestones

Each milestone ends with a public build and passes the gates in section 5.

**M0 Foundation**
Repo, CI, PWA shell with offline service worker, COOP/COEP hosting, document model, tile store,
WebGPU view with pan/zoom/rotate, CPU reference compositor, undo/redo, open/save PNG, JPEG, WebP,
native project format, OPFS autosave and crash recovery.
Done when: a 8000x8000 document pans at display refresh rate, and reload after a killed tab restores it.

**M1 Layers and PSD**
Layers, groups, opacity/fill, all Photoshop blend modes, layer masks, clipping masks, locks,
PSD/PSB open and save (pixel layers, groups, masks), layers panel, history panel.
Done when: PSD corpus composites match the embedded PSD composite within the threshold (section 5).

**M2 Selection, transform, paint**
Marquee/lasso/magic wand/quick selection, select menu (modify, color range, save/load), quick mask,
free transform and warp, crop and perspective crop, brush engine (dynamics, pressure via Pointer
Events, ABR import), eraser, pencil, fill, stroke, gradient tool and editor, paint bucket,
eyedropper, swatches, color panel.

**M3 Non-destructive**
Adjustment layers (all 16 layer types, 22 image adjustments), fill layers, layer styles (all 10 effects
plus blending options, global light, copy/paste style), smart objects (embedded, linked, edit contents),
smart filters with masks, layer comps.

**M4 Type and vector**
Point and paragraph text, character/paragraph panels and styles, OpenType features, vertical text,
warp text, missing-font handling, pen tools and paths panel, shape tools, boolean shape ops, vector
masks, SVG/CSS copy, artboards, guides/grid/smart guides/snapping, rulers and units.

**M5 Filters and retouch**
All 86 filter commands in priority order (blur, sharpen, noise, distort first), filter gallery,
healing tools (PatchMatch-based), clone/pattern stamp with clone source panel, content-aware
fill/move/scale, liquify, puppet warp, perspective warp, vanishing point, dodge/burn/sponge/smudge,
history and art history brush.
Status: done 2 October 2026, see docs/M5.md section 16 (PSD puppet warp import from a Photoshop file still unverified).

**M6 Color and photo**
Color settings, assign/convert profile, modes (CMYK, Lab, grayscale, duotone, indexed, bitmap,
multichannel), 16/32-bit, proof colors and gamut warning, RAW develop workspace (LibRaw, lensfun),
merge to HDR, photomerge, auto-align/auto-blend, lens correction, adaptive wide angle.

**M7 AI**
Select subject, remove/separate background, object selection, focus area, select and mask refine,
all local in the browser (no server). Model download on first use with size shown to the user.

**M8 Automation and export**
Actions panel (record/play), batch, droplet equivalent, image processor, JS scripting with a
documented API, export as, quick export, layers/artboards to files, generate image assets, save
for web, print, file info, variables/data sets.

**M9 Remaining**
Workspaces and panel docking parity, preferences pages, preset manager, analysis/measurement,
notes, count tool, slices, i18n. Video layers and timeline last; exclude if nobody needs them.

**Optional later:** desktop build (Tauri 2), CLI, local agent/MCP API.

## 5. Quality gates

- **PSD oracle.** Every saved PSD contains a merged composite image. The test suite renders the
  layers and compares with that composite. Threshold: mean ΔE2000 < 1 and max < 5 per file
  (targets, to be tuned on the first corpus). Corpus: own PSD files plus public sample files with
  clear licenses; never check in files you have no rights to.
- **Round-trip.** open → save → open keeps layer tree, names, masks, styles and text as editable data.
- **Golden images** for every filter and adjustment (CPU path bit-exact, GPU path within tolerance).
- **Performance budgets** (targets): brush latency under 16 ms at 4K, filter preview under 200 ms
  on the viewport, open of a 500 MB PSD without tab crash on a 16 GB machine.
- **Offline.** Airplane-mode test on every release: install PWA, go offline, open, edit, save.
- **Browsers.** Chrome/Edge (full), Firefox and Safari (WebGPU since 2025, WebGL2 fallback path
  tested), Android/Linux WebGPU gaps covered by the fallback.

## 6. Risks

- **Scope.** Photopea has been built by one developer since 2012. Full parity is
  a multi-year effort; M0 to M3 is the realistic first product. (Estimate, inferred, not measured.)
- **Legal.** Own implementation as in section 0.
  Photoshop is an Adobe trademark: do not use it in the product name.
- **Model licenses.** DINOv3 terms (inside withoutBG) and each other model need review before shipping.
- **LGPL in WASM.** LibRaw as separate replaceable module with source offer, or use the CDDL option.
- **Browser limits.** WASM 32-bit memory (4 GB) per module: large docs rely on tiling and OPFS
  paging. Memory64 support differs per browser; check before relying on it.
- **Fonts.** Local Font Access API is Chromium-only; Firefox/Safari need uploaded or bundled fonts.
- **PSD text fidelity.** Photoshop text engine data is complex; exact line breaks will differ at first.

## 7. First concrete steps (M0)

1. Choose name, license and hosting with COOP/COEP (D1, D6).
2. Create repo: `app/` (TS UI), `engine/` (Rust crate, wasm-pack), `shaders/` (WGSL), `tests/`
   (corpus runner, golden images).
3. Tile store + CPU compositor in Rust with tests, then the WebGPU viewer.
4. PWA manifest, service worker, File Handling registration, OPFS autosave.
5. First PSD corpus of 20 own files and the composite-oracle test runner.
