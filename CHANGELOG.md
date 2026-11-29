# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.7.0] - 2026-11-29

### Added

- Window > Timeline: frame animations (frames with thumbnails, per-frame visibility, position and opacity, frame delays, looping, playback, undoable), saved as animated GIFs by Save for Web; Layer > Video Layers > New Video Layer from File… shows a time ruler with a playhead that updates the layer from the video. PSD keeps the current frame only, with a warning.
- Color Settings: Blend RGB Colors Using Gamma (1.00 to 2.20) for layer blending in RGB documents; Profile Mismatches: Ask When Pasting with the Paste Profile Mismatch dialog; copies to the system clipboard carry the document profile and pasted images convert from their embedded profile.
- 32 Bits/Channel: shapes and type keep the Color Picker Intensity; converting to 32-bit sets blend modes 32-bit images do not offer to Normal and says so; Apple RGB and ColorMatch RGB built-in profiles.
- File > Open of camera raws (DNG with uncompressed or lossless JPEG Bayer or linear data; CR2 and uncompressed NEF, ARW, PEF and ORF with estimated levels and auto white balance): a Camera Raw develop dialog with preview and the Camera Raw Filter controls over the as-shot white balance; OK opens a 16-bit document.
- Actions: Load Actions reads Photoshop .atn files (known commands become steps, others stay as disabled steps with their name); recording keeps Set Foreground/Background Color and tool option steps; Undo while recording takes back the last step; path, channel, guide and smart filter references play by name or place; strokes with a sampled tip carry the tip.
- Batch: Save and Close destination, File Naming with up to six parts and a starting serial number, Override Action "Open" and "Save As" Commands; same-named outputs get a number instead of overwriting; Batch refuses to start while recording.
- Auto-Align Layers and Photomerge: Collage, Cylindrical and Spherical projections (focal length estimated from the matches), Vignette Removal and Geometric Distortion Correction; Merge to HDR Pro: Browse… for image files, 16/8 Bit mode with the HDR Toning methods and a Local Adaptation toning curve.
- Edit > Toolbar…: Customize Toolbar moves tools between toolbar groups and Extra Tools (drag or Move to), Restore Defaults, Clear Tools, Save/Load Preset; the layout is saved with the workspace and Extra Tools open from the toolbar's … button.
- Edit > Menus… > Panel Menus: hide and colour the items of the Layers panel menu.
- Edit > Preferences: General (Image Interpolation, Zoom with Scroll Wheel, Zoom Clicked Point to Center), Interface (Color Theme), Workspace (Large Tabs), Tools (Show Tooltips, Use Shift Key for Tool Switch), File Handling (Recent File List Contains), Export, Performance (memory the browser reports), Transparency & Gamut (grid size and colors) and Type (Use Smart Quotes).
- File > File Info keeps every XMP property it has no field for: they survive open and save and show in Raw Data; compressed PNG iTXt XMP is read.
- File > Generate > Image Assets: sizes ("48x48 icon@2x.png", "?x100", in/cm/mm), subfolders ("folder/name.jpg80%"), a "default" layer that adds scaled variants with folders and suffixes, and one output folder for the whole session.
- File > Package writes a folder with the PSD and a Links folder holding a copy of each linked file (downloads each file without folder access).
- File > Print: Color Handling (Printer or photobaer Manages Colors) with Printer Profile, Rendering Intent and Black Point Compensation, and one page per artboard.
- File > Import > Variable Data Sets reads UTF-8, UTF-16 LE/BE and Windows Western (1252); Data Sets as Files has File Naming parts (document and data set name, number, serial letter, date).
- Apply Data Set keeps each text run's and paragraph's style over its character range and renames a type layer still named after its text.
- File > Scripts > Statistics…: stacks files and reduces them to one pixel layer by a stack mode (Mean, Median, Minimum, Maximum, Range, Summation, Standard Deviation, Variance, Entropy, Kurtosis, Skewness); Load Files into Stack gains Add Open Files and centers each file.
- Image Processor: Save in Same Location (choose a source folder, the type folders are written inside it). Scripts can open, save and close documents (`app.open`, `app.save`, `app.close`).
- File > Scripts: Flatten All Layer Effects keeps the layer mask, a disabled vector mask, the color label and the link group; Delete All Empty Layers skips locked layers, clipping bases and the last layer; the Image Processor leaves no redo entries on open documents.
- Filter > Lens Correction…: Auto Correction tab with lens profiles imported from lensfun XML files (kept in the browser), matched on the camera data and interpolated at the focal length, with Geometric Distortion, Chromatic Aberration and Vignette; Show Grid with size and colour, and the Straighten tool (drag a line to level it). Filter > Adaptive Wide Angle…: constraint lines that follow the projection, Shift for horizontal or vertical, the focal length fitted to the arcs, kept in the smart filter.
- Edit > Keyboard Shortcuts… and Edit > Menus…: named shortcut sets for menu commands and tools (assign, conflict warning with Accept/Undo, reserved keys refused, Use Default, Summarize), menu item visibility and colours with Show All Menu Items; saved across reloads.
- Edit > Presets > Preset Manager… (rename, delete, reorder, load and save sets for brushes, swatches, gradients, styles, patterns, custom shapes and tool presets) and Export/Import Presets… (one versioned preset file, imports append and rename clashes).
- View > Pixel Aspect Ratio (video presets, Custom, Delete and Reset Pixel Aspect Ratios, stored in the document and
  in PSD), View > Pixel Aspect Ratio Correction and View > Pattern Preview (the document tiled around itself).
- Move tool: a press whose layer lookup fails shows the error and no longer blocks every later drag.
- A real Background layer: opaque new documents and Flatten Image create it, it stays locked at the bottom, Layer > Layer from Background… and Background from Layer convert both ways, and PSD files keep it.
- OpenEXR: every image part of a multi-part file opens as its own layer (the first part on top), deep scanline and deep tiled files open flattened front to back, and B44/B44A channels with pLinear set decode.
- Channels panel: Shift+click targets color and saved channels together, a brush stroke paints every targeted saved channel live, and spot and alpha channel colors from color books open as their alternate color.
- Opaque JPEG, PNG and other raster files open as the Background layer; crop past the canvas, Rotate Canvas, Reveal All, filters that leave empty areas and Cut fill it with the background color.
- Save for Web: Perceptual, Selective, Adaptive and Restrictive (Web) color reduction, Noise dither, Web Snap, Lossy GIF, GIF Transparency Dither, PNG-8 with partial transparency, interlaced GIF and PNG and progressive JPEG.
- Export: WebP files carry the File Info; Layers to Files has a File Name Prefix, can export the layers of each layer comp and no longer overwrites earlier exports in the same folder (_1, _2); Artboards to PDF embeds the document color profile and can apply a layer comp; Paths to SVG asks which paths to write; Layer Comps to Files is one dialog with every file type.
- Select and Mask: Refine Mode (Color Aware, Object Aware), Refine Hair and Select Subject inside the workspace; On Layers shows the layer over transparency.
- Face-Aware Liquify: draggable on-canvas handles for eyes, nose, mouth and face shape, outlines that follow the warp, and face settings that reopen when a Liquify smart filter is edited again.
- Edit > Check Spelling… for type layers (Ignore, Ignore All, Change, Change All, Add, Check All Layers) with Hunspell dictionaries you load in Edit > Preferences > Dictionaries… and a user dictionary.
- Layer > Frame from Layers: puts each selected pixel layer or smart object into a frame (a group whose rectangle vector mask clips it); PSD saves frames as groups with a vector mask.
- Layer effects of groups and of masked fill layers stay cached when the group or the fill layer's mask moves by whole pixels, so the moved layer draws without rendering its effects again.
- Camera raws: compressed NEF/NRW, PEF, ORF (including 12-in-16), ARW1, ARW2 and packed ARW, Panasonic RW2 (formats 5 to 8, 14-bit), Fujifilm RAF (X-Trans, compressed, lossy, 16-bit, SuperCCD, GFX) and Canon CR3 (CRX, multi-tile C-RAW); as-shot white balance for CR2 and CR3 and per-camera colour matrices for non-DNG raws. Decoders refuse a file that is too small for the sensor size it claims.
- Window > Timeline: video timeline with tracks, keyframes and transitions; File > Export > Render Video… writes WebM or MP4 (WebCodecs) with an audio track. Frame animations, the video timeline and its audio are saved in PSD and in autosave.
- File > Scripts > Browse… runs Photoshop scripts: .jsx as ExtendScript (ScriptUI dialogs, BridgeTalk, `app.doAction`, file writing, `Folder.selectDialog`, channels, paths, history states) and .psjs as UXP (`batchPlay` with error descriptors). See docs/scripting.md.
- Layers between documents: Duplicate Layer to another or a new document, and drags between document tabs (the Background layer too).
- Color Settings: U.S. SWOP Coated Grade 3 and Grade 5 profiles derived from CGATS TR 003 and TR 005, and the older Color Settings presets.
- Spelling dictionaries and the lensfun lens database load on demand.

### Changed

- Fujifilm RAF files decode in parallel helper workers (compressed blocks and X-Trans demosaic bands; the same pixels as one worker): an X-T1 file in about half the time. Bayer raws demosaic faster with the same pixels.
- Moving a layer with a drop shadow drops faster; vector masks with a feather over 32 px or near the canvas edge keep their cached effects when the layer moves by whole pixels. A feathered vector mask now fades at the canvas edge like the path it follows, instead of repeating the edge value.
- Cross-origin isolation comes from a service worker (COOP/COEP/CORP headers), with one guarded reload.

### Fixed

- PSD: a crafted animation timeline block no longer hangs the open; audio is kept on save when no top-level track maps to it.
- Timeline: transitions are shortened when a trim or split makes a clip shorter than its transition; Cancel during the audio mix of Render Video stops at once.
- Scripts: a modal ScriptUI dialog has a Stop Script button, so a dialog that refuses to close no longer locks the page; a dialog the browser closes (Escape) stays open while the script lists it; `activeLayer` right after switching documents is the new document's layer; reading another document (`doc.name`, `doc.activeLayer`) no longer makes it the active document; UXP append of binary files keeps the bytes; `saveAs` into a picked folder or file keeps the JPEG/PNG/WebP quality, and a picked file of another format is no longer filled with the saved format's bytes.
- Raw: a tiny or invalid as-shot white balance no longer turns the image black (NaN); X-Trans images smaller than 6 px use the plain demosaic.
- Move tool: a click without a drag no longer snaps and records a step; a press no longer waits for the float to be prepared.

## [0.6.0] - 2026-11-16

### Added

- Actions: per-step dialog toggles (edit the values for one run, Cancel stops), Action Options with F2 to F12 shortcut
  keys (with Shift or Ctrl), Insert Menu Item, Insert Conditional (Then/Else action by document condition) and
  File > Automate > Create Droplet; opening or dropping a .pbdroplet file opens Run Droplet.
- Select > Subject uses a segmentation model (IS-Net, 88.2 MB, downloaded once after you confirm and kept for offline
  use; images are not uploaded). Use Without Model keeps the earlier command.
- Object Selection tool (W) with Rectangle and Lasso mode, selection modes and Sample All Layers.
- Select > Focus Area with its views, Add/Remove brush, In-Focus Range and Image Noise Level (with Auto), Soften Edge and
  all Output To options.
- Properties > Quick Actions for pixel layers: Remove Background (the subject becomes the layer mask in one step),
  Select Subject and Select Background.
- Select > Select and Mask (Alt+Ctrl+R) workspace: six views, Show Edge and Show Original, Brush Tool (add or subtract),
  Refine Edge Brush Tool, Radius with Smart Radius, Smooth, Feather, Contrast, Shift Edge, Clear Selection, Invert,
  Decontaminate Colors, Output To and Remember Settings. Also from the options bar of the selection tools and from
  Focus Area.
- Filter > Liquify: Face-Aware Liquify and the Face Tool (A). Eyes (size, height, width, tilt per eye with a link,
  distance), Nose, Mouth and Face Shape sliders for every face found, Select Face, Reset and All. The face model (3.8 MB)
  is downloaded once after you confirm.
- Alt+] and Alt+[ select the layer above and below (Alt+. and Alt+, the top and bottom layer, with Shift the layer
  joins the selection); they follow the Layers panel's rows, so a collapsed group is one row.
- Help > Keyboard Shortcuts… lists every shortcut by menu, the tool keys and the keys without a menu item, with a
  search field and Summarize… to save the list as an HTML page.
- Help > System Info… shows the browser, processor threads, memory, screen, renderer, GPU adapter, isolation and
  storage facts as text to copy.
- Image > Duplicate… opens a copy of the document in a new tab; Duplicate Merged Layers Only merges the shown layers
  into one Background layer.
- Image > Trap… for CMYK documents: at color edges lighter inks spread under darker ones by 1 to 10 pixels (width in
  pixels, points or millimeters), black does not spread, paper stays paper.
- The status bar shows the zoom, then one document fact chosen in its Show menu (Document Sizes as flattened / with
  layers, Document Profile, Document Dimensions, Measurement Scale, Current Tool, Layer Count), and a units selector
  that sets the ruler units.
- View > Screen Mode: Standard, Full Screen Mode With Menu Bar (no document tabs) and Full Screen Mode (only the
  canvas); F cycles them, Shift+F backward.
- View > Show > Target Path, Notes, Brush Preview and Mesh show or hide the target path outline, note icons, the
  brush resize preview and the Puppet Warp mesh; the choice is kept.
- File > New opens a New Document dialog: presets by category (Photo, Print, Art & Illustration, Web, Mobile, Film &
  Video, Social), preset search, recent sizes and a Clipboard preset, name, units, resolution, orientation, color
  mode, bit depth, background contents and the image size estimate.
- The start screen lists the recent files as cards with a thumbnail of each file as last opened or saved, its name
  and how long ago it was used; a click opens it (Chrome and Edge).
- Edit > Find and Replace Text… searches the type layers (all of them or the selected one, forward or backward, case
  sensitive, whole words, ignoring accents) with Find Next, Change, Change All and Change/Find; text keeps its
  character styles, and a layer named after its text takes the new name.
- Layer > Link Layers and Select Linked Layers, also in the layer context menu and as the Layers panel's first footer
  button: linked layers move together with the Move tool and show a link icon. PSD files keep the links.
- Layer > Layer Mask > Link Layer Mask, and a click on the chain between thumbnail and mask: an unlinked mask stays in
  place when the layer moves, and moves alone while the mask is targeted. PSD files keep the setting.
- Layer colors (No Color, Red, Orange, Yellow, Green, Blue, Violet, Gray) from the layer context menu color the
  row's visibility cell; a group passes its color to its layers. PSD files keep them.

## [0.5.1] - 2026-11-14

### Added

- OpenEXR files with PIZ, DWAA and DWAB compression open (half and float channels, scanline and tiled). The PIZ and
  DWA decoders are ported from OpenEXR; its BSD-3-Clause notice is in the third-party notices.
- Import PDF crops to the Bounding Box, Media Box, Crop Box, Bleed Box, Trim Box or Art Box.
- In 32-bit documents a Gradient Editor color stop takes the Color Picker's Intensity and keeps it in presets; gradient
  fill layers, Gradient Overlay and gradient glows use it. PSD files do not store it, and Save As PSD says so.
- File > Save As writes TIFF (LZW; 8, 16 or 32 bits; the ICC profile below 32 bits; File Info), BMP and Targa (RLE)
  as a flattened copy and keeps the document as it is. File > Export > Export As writes 8-bit TIFF (LZW), BMP and
  Targa (RLE). BMP and Targa keep transparency as 32-bit BGRA, also in Grayscale documents. Save As TIFF at 16 and
  32 bits takes images up to 4 GiB of samples and says so for larger ones.
- PNG and JPEG exports with File Info carry EXIF (description, author, copyright, resolution).
- File > Export > Export As: Image Size (width, height, scale) with Resample, Canvas Size, and a preview of the selected
  row. Save for Web: Original, Optimized, 2-Up and 4-Up views (picking a pane takes its settings) and Matte (the
  matte's gray value in Grayscale documents).
- File > Scripts > Image Processor: Save as TIFF (8 bits, LZW or no compression), Copyright Info and Include ICC
  Profile.
- File > File Info: Basic, Camera Data (read from the EXIF of opened JPEG, PNG, WebP and PSD files), Origin, IPTC and
  an editable Raw Data tab; metadata templates can be saved, applied (replace all, replace matching, append), imported
  and exported as .xmp. Raw Data and templates shorten values over the limits with a warning.
- Image > Variables: Pixel Replacement variables (Fit, Fill, As Is, Conform, alignment, Clip to Bounding Box). Images
  are chosen with Select File or Load Images and stay loaded until the page is reloaded (at most 1 GB in total). Every
  data set is placed in the layer's bounds as they were when the first data set was applied; Image Size, Canvas Size,
  Crop and canvas rotation move those bounds with the canvas.
- Variables and data sets are saved in PSD files and come back when photobaer opens them; Photoshop does not read them.

### Changed

- A press with the Move tool on a layer with effects shows the moving layer sooner: display tiles composited
  on the CPU take less time to composite and to round to 8 bits. The pixels are the same.
- The moving layer of a Move tool press is converted for display in the engine instead of in JavaScript, so it
  shows sooner. A layer with an inner shadow or knockout keeps its rendered effects when it moves inside the
  canvas. After a change, the view asks for its next tiles as soon as one arrives instead of a frame later.
- Import PDF opens each page directly in the chosen mode and bit depth, without undo steps.
- Enter in a size field of Import PDF and Rasterize SVG Format presses OK.
- Convert to Profile, profile conversion at open and mode conversions of 8-bit and 16-bit documents also convert the
  colors of text, shape and fill layers and of layer styles, so they keep their look; adjustment layers keep their
  settings. Mode conversions of 32-bit documents do not convert colors through the profiles.
- Image Processor JPEG, PNG and TIFF files carry the document's File Info (XMP, and EXIF or TIFF tags).
- Export As resamples every scaled row with the chosen Resample method (Automatic by default) in the engine instead
  of the browser's smoothing.
- 16-bit and 32-bit PSD files store their layer channels compressed (ZIP with prediction, as Photoshop does) and
  keep smart filter masks at their full precision.
- JPEG export of a Grayscale document writes a one-channel JPEG with the document's Gray profile.
- When a file opens, File Info values over the limits (64 KiB per field, 1000 keywords of 1 KiB) are cut at a
  character boundary with a warning; before, the file opened without any of its File Info.
- While one color channel or saved channels are targeted, the foreground and background swatches show the gray
  that painting uses.

### Fixed

- A click with the Type tool removed the new type layer at once, because the Layers panel thumbnail refresh closed
  the empty type session. Panel refreshes now leave the session open.
- An edit made while the Timeline plays stops playback first, so it lands in the selected frame and stays. Before,
  the next played frame dropped the edit while its history step remained.
- Undo while recording an action after a Redo no longer deletes an earlier recorded step.
- Camera raws with oversized tile tags, a one-slice CR2 layout wider than the frame, or a lossless JPEG point
  transform at or above its precision show an error instead of stopping the worker.
- Save As PSD and PSB keep layer pixels and layer masks outside the canvas at 8, 16 and 32 bits, and opening puts
  them back at the same position. Before, those pixels were lost without a warning.
- Errors of Export As size estimates, of opening EXR and HDR files and of Save As ICO, and the warnings of Save As
  PSD and of opening PSD files, show in the UI language.
- Layer Content Options on a gradient fill layer keep its gradient. Before, OK replaced it with the default black to
  white gradient.
- An invalid character reference in a file's XMP (for example `&#x110000;`) reads as U+FFFD; before, the file opened
  without any of its File Info.
- File > Revert of an SVG renders it again at the size and resolution chosen when it was opened.
- A drag whose mouse release the canvas never saw (released outside the window, after a focus change) ends where it
  was last shown when the mouse moves without a button or the next press starts, so the next press starts a new drag
  instead of continuing the old one. A lost pointer capture cancels the drag.

## [0.5.0] - 2026-10-09

### Added

- View > 200%, Print Size, Fit Layer(s) on Screen, Flip Horizontal (mirrors the view only, tools, rulers and
  overlays follow it) and Show > Layer Edges (outlines the selected layers).
- Layer > Layer Mask with Reveal All, Hide All, Reveal Selection, Hide Selection, From Transparency and Apply;
  Layer > Hide Layers (Ctrl+,), Lock Layers… (Ctrl+/) and Arrange > Reverse; Select > All Layers (Alt+Ctrl+A),
  Find Layers (Alt+Shift+Ctrl+F) and Isolate Layers. The Layers panel filter can also filter by name.
- Layer > Matting with Color Decontaminate…, Defringe…, Remove Black Matte and Remove White Matte for pixel
  layers, limited to the selection like other pixel edits. Layers with more than 50 megapixels on the canvas
  are refused with a message, because the browser cannot hold the working copy.
- Edit > Toggle Last State (Alt+Ctrl+Z), Paste Special > Paste Outside, Define Brush Preset…, Define Pattern…,
  Define Custom Shape… and Purge (Clipboard, Histories, All).
- Select > Subject selects the most prominent subject of the active layer in one step, without a model:
  saliency on superpixels refined by a graph cut. It works for a distinct subject on a calmer background;
  it is not a semantic segmenter, so cluttered scenes, several subjects and hair detail fall short of Photoshop.
- Select > Deselect Layers, or a click below the last row of the Layers panel, leaves no layer selected. Tools
  that change a layer then say "No layer is selected"; selections, new layers, Paste and Place still work.
- Window lists every panel by name with a check mark while it is shown, sorted by name in the interface
  language as in Photoshop: Brush Settings (F5), Brushes, Color (F6), Swatches, Layers (F7), History, Info (F8),
  the type panels, Options (the options bar) and Tools (the toolbar) can now be hidden and shown there too.

### Changed

- Select > Border, Smooth, Expand, Contract and Feather moved into Select > Modify, and Edit in Quick Mask Mode
  is a checked item, as in Photoshop. Type > Panels names the panels "Character Panel" and so on.
- The Move tool starts dragging a layer with effects sooner: the drag begins with a sharp image of the view
  and the whole layer follows (on a 3273 x 2992 px layer with three effects at 100 %, about 0.1 s instead of
  0.35 s until the layer moves with the pointer).
- Layer effects stay cached when a layer moves: shadows, glows, strokes, bevels, satin and overlays render on a
  grid that moves with the layer, so after a drop only the newly uncovered parts render again (on a 4000 x
  4000 px document at 100 %, 0.2 to 0.6 s instead of 1.3 to 1.8 s until the view is sharp again). This works
  for pixel, type, Smart Object and shape layers. Fill layers, groups and effects that depend on where the layer
  sits (noise, inner shadows, knockout, vector masks, gradients aligned to the document, unlinked patterns)
  still render per tile.
- A moved shape layer with effects is not rasterized again: the engine reuses its shape and effect pixels
  wherever the grid that moves with the layer stays clear of the canvas edges (20 view tiles of a 4000 x 4000 px
  document: about 16 ms of engine time per move instead of 85 to 95 ms; near the canvas edge about 35 ms).
- While the Move tool drags a layer with effects, the engine renders the effects the view will show at the
  current position in the background, one piece at a time, so the drop draws without rendering them.

### Fixed

- The Color Replacement tool's modes are Photoshop's Hue, Saturation, Color and Luminosity blend modes, so
  Color keeps each pixel's luminosity and leaves white and black unchanged instead of painting them.
- The Patch and Content-Aware Move tools draw their own lasso selection when a drag starts outside the
  selection (Shift adds, Alt subtracts); a drag from inside it patches or moves as before.
- The Move tool commits a dropped layer at once instead of after the whole view has rendered, so the next
  click no longer waits for the tiles; the moved image stays on screen until the view shows the result.
- A click with the Move tool on a zoomed-in layer with effects no longer waits for a whole-layer image it
  does not need, and the Layers panel thumbnails update only after a dropped layer is drawn, so they never
  delay the drop.
- After a Move tool drop, the moved image stays on screen until the whole view shows the result, however long
  that takes, instead of giving up after one second and showing the tiles render one by one. Releasing the
  mouse no longer asks for a sharper image of the drag ahead of the drop, and a press sends its requests to
  the engine together, so the layer starts to follow the pointer sooner.
- A Move tool drag that starts right after the previous one, while that one is still landing, is no longer
  ignored: it starts as soon as the previous move is committed. Escape before it starts drops it.
- Clicking or starting to drag a layer with effects with the Move tool no longer flashes a doubled, darker
  shadow: the floating layer shows only once the view has lifted the layer out.
- Dragging a layer with effects with the Move tool no longer darkens its shadow and soft edges while the
  layer floats: the coarse whole-layer image is no longer drawn under the sharp image of the view.
- Spot Healing Brush, Healing Brush, Patch and Content-Aware Move no longer paint dark or blue colors next to
  transparent pixels: the color hidden under fully transparent pixels no longer takes part in the healing.
- Content-Aware Move on a layer with transparency carries the content's transparency, so the moved object
  shows at its new place, and the vacated area takes transparent surroundings instead of opaque color; the
  selection follows the content, and partly selected edge pixels leave with it.
- The Polygonal Lasso shows the segment from the last point to the pointer, and the Magnetic Lasso border
  follows the pointer between clicks with the mouse button up, as in Photoshop.
- The Magnetic Lasso snaps to the visible edge of a shape on a transparent layer; Magic Wand, Paint Bucket,
  Grow, Similar and Quick Selection treat all fully transparent pixels as one color. Before, the color hidden
  under transparent pixels drew invisible edges and regions.
- The Gradient tool fills the whole layer when nothing is selected, as in Photoshop, instead of only the box
  around the layer's existing pixels.
- The Eyedropper sets the color again when it is selected after another tool (a selection tool reset its
  click handler). A click on a fully transparent pixel leaves the color unchanged, and a larger sample size
  averages only the visible pixels, as in Photoshop.

## [0.4.2] - 2026-10-07

### Changed

- The German, French, Spanish, Russian and Turkish interfaces address you informally (du, tu, tú, ты, sen) in
  hints, dialogs and messages, like the Polish one already did. Menu commands and buttons keep Photoshop's wording.

### Fixed

- Russian and Italian showed the messages "Select the area to fill." and "Select the images to process" swapped.

## [0.4.1] - 2026-10-07

### Fixed

- photobaer no longer hangs at "Starting…" with "Autosave unavailable in this browser": the image engine failed to
  load in 0.4.0 because its translated messages were not compiled into the engine worker.

## [0.4.0] - 2026-10-07

### Added

- The interface is available in 12 languages: English, German, French, Spanish, Brazilian Portuguese, Japanese,
  Korean, Simplified Chinese, Russian, Turkish, Polish and Italian. photobaer starts in the browser's language;
  the flag button in the menu bar switches it (applies after a reload). Menus, tools, panels, dialogs, filters
  and messages use Photoshop's names in each language. The translations are drafts that native speakers have
  not reviewed yet; corrections are welcome.
- Numbers follow the interface language (decimal comma in German, French and others); number fields accept
  both a comma and a point.
- Keyboard shortcuts in menus, command search and the Channels panel show the language's modifier names
  (German Strg+Umschalt, French Maj, Spanish Mayús). The keys themselves do not change.
- 32-bit: the Gradient tool paints the Color Picker Intensity of the Foreground and Background colors, above 1
  in every interpolation method.

### Changed

- English footer and About links say "Legal Notice" instead of "Impressum"; German text keeps "Impressum".

### Fixed

- A drag that starts on the status bar or another empty part of the window no longer selects the panel text.
- 16 and 32-bit documents: Eyedropper with Sample "Current Layer", Move tool Auto-Select and the magnetic Freeform
  Pen read the layer's real colors (they read the stored bytes as 8-bit).

## [0.3.8] - 2026-10-06

### Fixed

- Move tool: dragging a layer with effects that is much larger than a small canvas no longer freezes the tab;
  the live preview shows the layer up to one canvas width and height around the canvas, or only the canvas
  when that would take too long; the rest appears on drop.

## [0.3.7] - 2026-10-06

### Added

- File > New: 32-bit documents.

### Fixed

- Number fields accept a minus sign and decimals as you type; "-" or "1." no longer jumps to 0 or loses the sign.
- Highlight Compression (View > 32-bit Preview Options and Image > Adjustments > HDR Toning) works in linear light.
- Move tool: the live preview of a layer with effects, or under visible layers, shows its pixels and effects
  that come in from outside the canvas.
- Navigator and Histogram keep showing the dragged layers, at their start position, during a Move drag instead of only the layers below.
- An error message from a failed open no longer stays after the next file opens.
- View > 32-bit Preview Options: Exposure works in linear light like Image > Adjustments > Exposure, so
  -2 stops on a color painted with Intensity +2 shows the picked color.
- The brush outline stays solid while a selection is shown; it took the dashes of the marching ants.

## [0.3.6] - 2026-10-06

### Added

- Canvas cursors in the Photoshop style for every tool: tool icons with their own hotspot (lasso, wand, eyedropper, bucket, crop, ruler, pen, type, hand, zoom and more); selection tools show the add, subtract and intersect sign from Shift, Alt or the Mode option; the pen shows start, close, add and delete states and the white arrow with Ctrl; Alt shows Zoom Out, the Move copy cursor and the Clone Stamp/Healing Brush source target; held Space and Ctrl+Space show the hand and zoom; Caps Lock switches to the crosshair; Quick Selection shows its brush circle with a plus or minus sign.
- Edit > Preferences > Cursors: Painting Cursors (Standard, Precise, Normal Brush Tip, Full Size Brush Tip), Show Crosshair in Brush Tip and Other Cursors (Standard, Precise).
- Toolbar and options bar show Photoshop-style tool icons for every tool.
- Canvas cursors redrawn from Photoshop references: Move arrow with move badge, Slice, Slice Select, Patch (Source and Destination), Content-Aware Move, Artboard, Freeform Pen (with Magnetic), Curvature Pen (start and close), Rotate View, a larger closed hand, an asterisk for intersect, the black arrow while Direct Selection drags; Painting Cursors = Standard shows the tool icon; Background Eraser shows its sampling cross.
- Edit > Preferences > Cursors: Brush Tip Outline (Thin, Normal, Bold, Extra Bold), Show Only Crosshair While Painting, Show Brush Leash While Smoothing with its color, and the Brush Preview color for the Ctrl+Alt right-drag size preview.
- 32-bit documents: the Foreground and Background Color Picker has an Intensity slider (stops, -20 to +20);
  Brush, Pencil and Edit > Fill paint the color times 2^Intensity in linear light (like exposure stops),
  so values above 1 can be painted and an Exposure of -Intensity shows the picked color again.
- 32-bit documents: Brush, Fill and Fade keep values above 1 in the 32-bit blend modes (Multiply, Lighten,
  Color and the others); paint Mode lists show only those modes; Blur Gallery is available.
- 32 -> 16/8 Bits/Channel with Don't Merge tones every pixel layer with the default Local Adaptation, as
  Photoshop does, instead of clipping; HDR Toning on conversion ignores the selection and the pixel lock.
- Tool drags scroll the view while the pointer is outside it (faster farther out), up to the document edge,
  so a marquee or lasso can reach past the visible part of a zoomed-in document.
- Dock panels and toolbar tools can be reordered: drag a panel header or a tool button to a new place, or
  press Alt+Up/Down on it. The order is kept in the browser; a locked workspace keeps the panel order.
- photobaer-mcp: --help (-h) prints the options and exits.
- Duotone PSD files: Duotone documents save in Photoshop's Duotone mode (one gray channel with the inks,
  curves and overprint colors) and Duotone PSD files open as Duotone. Color book inks such as PANTONE show
  through the Lab colors Photoshop stores with them.

### Changed

- The Duotone curve buttons draw the ink curve as the image shows it, not straight lines between the points.
- In a Grayscale document, Assign or Convert to Profile reconverts the foreground and background colors so
  they keep their look under the new Gray profile.
- Layer styles render several times faster: large drop shadows and glows blur in constant time per pixel,
  and strokes, overlays and other interior effects work only on the area they reach, not on the shadow's.
- The Move tool drags layers with effects, or with visible layers above them, live at full screen quality:
  the layer with its effects moves over the layers below and under the layers above, and a drag past the
  first sharp area loads sharp pixels for what comes into view. Shadows and glows in blend modes that mix
  with the layers below (other than black Multiply or white Screen) still move step by step.
- A dragged layer lands on whole screen pixels and keeps its exact scale, so it no longer looks soft
  while moving.

### Fixed

- Layers panel: effect rows show the eye and the effect name on one line again.
- PSD export: 8-bit Grayscale, Duotone and RGB documents with alpha or spot channels no longer fail to save,
  or save a file that does not reopen, when an image row compresses to more bytes than its width.

## [0.3.5] - 2026-10-05

### Changed

- Image > Mode > CMYK Color separates through the working CMYK profile from Color Settings (one undo step),
  and RGB Color from CMYK converts to the working RGB profile.
- The Cyan, Magenta, Yellow and Black channel views and thumbnails show the ink amounts of the document's
  CMYK profile.
- 32-bit documents: Exposure (adjustment layer and Image > Adjustments) reads and writes values above 1,
  and Normal-mode adjustment layers keep them for the next layer and for EXR/HDR export.
- HDR Toning on 32-bit data reads values above 1: Highlight Compression maps the brightest value to white,
  Equalize Histogram and Local Adaptation no longer flatten everything above 1.
- Image > Mode > 16 or 8 Bits/Channel on a 32-bit document opens HDR Toning (live preview, one undo step).
  With several layers it asks first: Merge flattens and tones, Don't Merge converts and clips at 1.
- 32-bit documents: layers and adjustment layers in Darken, Multiply, Lighten, Linear Dodge, Difference, Hue,
  Saturation, Color and Luminosity keep values above 1. The Layers panel lists only the blend modes Photoshop
  offers for 32-bit images.
- 32-bit documents: the filters Photoshop offers for 32-bit images keep values above 1, as filters and as smart
  filters; the other filters are disabled. Destructive adjustments store full float values (no 16-bit steps).
- 32-bit documents: layer effects keep values above 1, and the Layer Style blend lists show only the 32-bit modes.
- Image > Mode > Grayscale converts through the working Gray profile and RGB Color from Grayscale to the working
  RGB profile. Grayscale PSD, PNG and JPEG files open as Grayscale documents, and their embedded Gray profiles
  follow the Gray policy in Color Settings (keep, convert, discard or ask).
- Image > Mode > Bitmap: Output resolution (resamples first), Halftone Screen (frequency, angle, six dot shapes)
  and Custom Pattern.
- Image > Mode > Duotone: ink curves (Duotone Curve, 13 points) and Overprint Colors.
- Image > Mode > Indexed Color: Custom and Previous palettes, and Matte for transparent and edge pixels.
- Lab documents: the Lightness, a and b channel views and thumbnails show ICC Lab (D50) values. With color
  management on, Image > Mode > Lab Color converts from the document's profile, and RGB Color from Lab converts
  to the working RGB profile.
- Bitmap, Duotone and Multichannel documents carry no color profile, as in Photoshop; Grayscale from them
  takes the working Gray profile.
- Image > Mode > Grayscale from Lab converts through the working Gray profile; Lab documents carry no RGB tag.
- Without color settings, Image > Mode > CMYK Color still separates through the default CMYK profile and the
  document stays untagged; untagged CMYK documents show ink channels through that profile.
- A proofed document's tab names the proof, e.g. (RGB/8/CMYK).
- Duotone ink curves are smooth (monotone cubic) between the set points.
- Indexed Color > Custom opens the Color Table with the table the selected palette makes now.
- The Color Table can load .act and .aco files and save .act files.
- Save As ICO writes the standard icon sizes up to the image size (at most 256 px) instead of one image.
- Channels panel: Shift+click targets several color channels or several saved channels; edits and strokes
  change every targeted saved channel.
- Painting, Edit > Fill and the quick fills use the paint color's gray while one color channel is targeted.
- Spot channels preview as printed ink: multiplied over the image, covering it by the ink's solidity.
- Saved channel thumbnails, the channel overlay and the quick mask follow a stroke while it paints.
- Painting or filling a saved channel stays inside the active selection.
- WebP exports embed the document's color profile.
- Paste converts pixels copied from a document with another profile (with color management on).
- Loaded ICC profiles are kept per browser and can be RGB, CMYK or Gray working spaces.
- Edit > Assign Profile previews the chosen profile live (Preview, on by default).
- Color Settings > Advanced Controls: Desaturate Monitor Colors By (display only).
- Gamut Warning uses the proof profile's own gamut tag when it has one.
- EXR and HDR export linearize through the document's profile (curve and primaries) into linear Rec. 709.
- OpenEXR files with PXR24, B44 and B44A compression, tiled files (the full-resolution level of one-level and
  mipmap files) and multi-part files (the first part) open.
- Opening an SVG asks for its width, height and resolution (Rasterize SVG Format) and renders the drawing at that size.
- Import PDF: Crop To (Crop Box or Media Box), linked width, height and resolution fields, Mode and Bit Depth for
  the opened documents, and Images to open the images in the file at their own pixel size.
- PSD and PSB files save and open 16 and 32 bits per channel with their layers; 32-bit data is stored linear
  under the linear version of the document's profile.
- Grayscale documents save as Grayscale PSD, and Grayscale PNG exports embed the Gray profile.
- Alpha and spot channels are saved to and read from PSD files. PSD export keeps at most Photoshop's 56
  channels: alpha and spot channels beyond that are left out with a warning.
- PSD files with more than 16 channels open.
- The Color Picker has CMYK fields, the Color panel has Gray, RGB, CMYK and Lab sliders, and Grayscale
  documents use gray paint colors.
- The canvas cursor shows the selected tool's icon (lasso, wand, eyedropper, bucket, crop, slice, pen and path
  selection): a black symbol with a white outline under a small arrow whose tip is the hot spot, sharp on
  scaled displays.

### Fixed

- Turning Proof Colors or 32-bit preview off brings back GPU display tiles without reopening the document.
- Highlight Compression preview measures the brightest value again after each edit.
- With Quick Mask on, painting goes into the quick mask even when a saved channel is selected.
- Move tool: a drag on the top layer is no longer lost when layer thumbnails, the Navigator or the Histogram
  refresh during the move.
- 16 and 32-bit PSD files keep their transparency when it rounds to opaque at 8 bits.
- A PSD file with a cut-off composite image opens its layers with a warning, or fails with a clear message when
  it has no layers. A header bit depth that does not match the composite data is rejected.
- Flat PSD files open the channels after the color channels as alpha channels, not as transparency.
- PSD files with an empty layer section open as documents without layers.
- Saved document data that does not fit the bit depth (Bitmap or Indexed at 16 bits, a color mode change on
  a 32-bit document) is refused instead of loaded.
- The plain text feature page no longer flashes on a white page while the app loads.
- PSD layer styles are no longer dropped when an unused effect names a pattern the file does not embed; an
  enabled pattern effect without its pattern is dropped alone.

## [0.3.4] - 2026-10-04

### Added

- Side dock panels can be collapsed (click the header) and resized (drag the splitter, arrow keys on a
  focused splitter, double-click to reset). Layers fills the remaining height. Sizes and collapsed state
  are saved per workspace; a locked workspace keeps them fixed.

### Fixed

- A Properties slider drag that paused for a moment before release lost its edit: the Layers thumbnail
  refresh cancelled the live preview. Panel reads (thumbnails, Navigator, histograms, samples, channel
  masks) no longer end a preview session.
- Properties no longer shrinks to a few pixels when other dock panels are open, and the panels below
  it no longer move when the selected layer changes.
- Measurement Log CSV export: text cells starting with =, +, -, @, tab or CR are prefixed with ' so
  spreadsheets do not run them as formulas.

## [0.3.3] - 2026-10-04

### Added

- Layer > Quick Export (Shift+Ctrl+') and Export As (Alt+Shift+Ctrl+') for the active or selected layers.
- Window > Workspace: preset workspaces, New Workspace, Delete Workspace, Reset and Lock Workspace.
- Window > Arrange: Consolidate All to Tabs, Tile All Vertically or Horizontally, 2-up to 6-up, Float All in
  Windows, Match Zoom, Match Location and Match All.
- Histogram, Info and Tool Presets panels.
- Ruler (with Straighten Layer), Count, Color Sampler, Note, Slice and Slice Select, Artboard and Frame tools.
- Notes and Measurement Log panels; the log exports CSV.
- Image > Analysis: Set Measurement Scale, Select Data Points, Record Measurements (Shift+Ctrl+M), Ruler Tool,
  Count Tool and Place Scale Marker.

### Changed

- Documents with notes, slices, count marks, color samplers or a measurement scale cannot be opened by 0.3.2
  or older.

### Fixed

- A stale error toast no longer appears after closing or switching documents.

## [0.3.2] - 2026-10-03

### Added

- Auto-Align, Auto-Blend, Photomerge and Merge to HDR Pro.
- File > Automate > Batch: opened or picked files, saved to a folder or downloads as PSD, PNG or JPEG.
- Actions panel (Alt+F9): record, play, sets, save and load as .json, and button mode.
- File > Scripts: Image Processor, Delete All Empty Layers, Flatten All Layer Effects, Flatten All Masks,
  Load Files into Stack, and Browse to run your own script (see docs/scripting.md).
- File > Export: Quick Export, Export As (Alt+Shift+Ctrl+W), Export Preferences, Save for Web
  (Alt+Shift+Ctrl+S), Layers to Files, Artboards to Files, Artboards to PDF and Paths to SVG.
- File > Generate > Image Assets, File > Package, File Info (Alt+Shift+Ctrl+I) with XMP in PSD, PNG and JPEG,
  Print (Ctrl+P) and Print One Copy (Alt+Shift+Ctrl+P).
- Image > Variables and Data Sets: text and visibility variables, CSV/TSV import, Apply Data Set, and
  Export > Data Sets as Files.
- Import PDF with page thumbnails, resolution and password unlock.
- Open PSB, OpenEXR, Radiance HDR, SVG and ICO; Save As PSB and flattened EXR, HDR and ICO copies.
- Channels panel: target color channels and alpha channels, layer mask row, and spot channels.
- Apply Image and Calculations: masks, Add/Subtract scale and offset, other documents as source, and
  Calculations to a new document.

### Changed

- Documents saved by this version (spot channels, File Info, variables) cannot be opened by 0.3.1 or older.

## [0.3.1] - 2026-10-02

### Added

- Document tabs: open several images at once, drag tabs to reorder, unsaved marks per tab, Close All and
  Close Others, Next/Previous Document (Ctrl+Tab), and autosave that restores every open tab.
- File workflow in Chromium browsers: Ctrl+S writes back to an opened PSD, Save As, Save a Copy, Revert (F12)
  and Open Recent.
- Image Size, Canvas Size, Cut/Copy/Paste through the system clipboard, Paste in Place and Paste Into.
- Layer menu: Arrange, Merge Down/Layers/Visible, Stamp Visible, Flatten, Align and Distribute, Layer via Copy
  (Ctrl+J) and Layer via Cut, and right-click menus on layers and on the canvas.
- Edit > Search (Ctrl+F) over every menu command, and Window > Navigator.
- Filters: Pixelate, Stylize and Render groups, Blur Gallery (Field, Iris, Tilt-Shift, Path, Spin),
  Filter Gallery with 47 effects, Liquify, Vanishing Point, Camera Raw Filter (Shift+Ctrl+A),
  Lens Correction (Shift+Ctrl+R) and Adaptive Wide Angle (Alt+Shift+Ctrl+A).
- Puppet Warp, Perspective Warp and Content-Aware Scale, also as smart filters.
- PSD smart filters keep their settings both ways; filters photobaer cannot run stay in the file unchanged.
- Tools: Mixer Brush, Color Replacement, Background Eraser and Magic Eraser.
- Image > Mode: Bitmap, Grayscale, Duotone, Indexed Color with Color Table, RGB, CMYK, Lab, Multichannel,
  and 8, 16 and 32 bits per channel.
- Color management: Color Settings (Shift+Ctrl+K), Assign Profile, Convert to Profile, embedded ICC profiles
  in PNG, JPEG and PSD, and a question when an opened file has a different or no profile.
- Proof Setup, Proof Colors (Ctrl+Y), Gamut Warning (Shift+Ctrl+Y) and 32-bit Preview Options.
- Image > Apply Image and Calculations, and the Channels panel.

### Changed

- Tabs show the color mode and bit depth. Adjustment, Fill, Stroke and Layer Style dialogs no longer dim the
  canvas.

### Removed

- The .pbaer project file. Open and save handle PSD and image files; autosave still keeps your work.

### Fixed

- Inner shadow at the canvas edge, Patch with Transparent, Healing Brush Diffusion, error messages that stayed
  after a tab switch, and the Filter Gallery list in the Properties panel.

## [0.3.0] - 2026-10-01

### Added

- photobaer-mcp, an MCP server on npm: Claude Code, Codex and other agents open images from disk,
  run filters and menu commands, look at a preview and save the result in a photobaer tab.
  Setup in Help > Use with AI Agents. The editing stays in the browser tab.
- WebMCP tools for in-browser agents: document info, menu commands, filters with parameters, preview.
- App-styled tooltips replace the browser's title tooltips.

### Fixed

- The tool flyout highlights the hovered tool and closes when a menu bar menu opens.

## [0.2.2] - 2026-10-01

### Added

- Donate dialog with PayPal and Buy Me a Coffee.
- security.txt with a security contact.

### Changed

- AI training crawlers (GPTBot, ClaudeBot, Google-Extended) are no longer allowed in robots.txt.
  Search and answer crawlers stay allowed. robots.txt also states this as a Content-Signal.

## [0.2.1] - 2026-10-01

### Added

- Impressum, privacy policy and terms of use (German and English), and a license page with the
  source code link and the notices of all bundled third-party libraries and fonts.
- Links to these pages on the start screen, in Help > About and on every website page.

## [0.2.0] - 2026-10-01

### Added

- Retouching tools: Spot Healing Brush, Healing Brush, Patch, Content-Aware Move, Red Eye, Clone
  Stamp and Pattern Stamp, with a Clone Source panel (five sources, offset, scale, rotation, overlay).
- Dodge, Burn, Sponge, Blur, Sharpen, Smudge, History Brush and Art History Brush.
- Website pages for search engines and AI assistants: /photoshop-alternative/, /psd-editor-online/
  and /features/, with a page description, preview image and structured data on every page.
- robots.txt, sitemap.xml and llms.txt.

### Changed

- The options bar fits in one row: brush size and hardness in a popover, compact number fields
  that change by dragging their label, icon toggles for airbrush, pressure and similar options.
- Paint tools show the brush outline or crosshair instead of the system pointer over the canvas.
- Small windows: the tool list, menus, panels and status bar stay inside the window; under 640 px
  the panels move below the canvas.

### Fixed

- The browser tab shows the full page title while no image is open.
- Opening a website page no longer replaces the app that the browser keeps for offline use.
- Layer Style dialog: no horizontal scrollbar (the contour presets fit), effect names with action
  buttons stay on one line, and the list and settings keep a right margin.
- Scrollbars are thin and without arrow buttons.
- A submenu that would run past the bottom of the window opens higher, so all its items are visible.

## [0.1.3] - 2026-10-01

### Fixed

- Escape cancels a Move drag and puts the layer or selected pixels back.
- A Move drag shows the parts of a layer that lie outside the canvas while they are dragged back in.
- Releasing a Move on a very large layer no longer takes seconds and no longer gets slower with
  each move: the engine reserves memory in large steps instead of growing it per image tile.
- Right-clicking a tool slot while another tool flyout is open opens that slot's flyout instead of
  the browser menu.

## [0.1.2] - 2026-10-01

### Fixed

- Installed apps now pick up new releases completely: each build installs a fresh service worker
  and cache, so the manifest, icons and fonts no longer stay at the version first installed.
- Installed apps on desktop Chrome get the new app icon (icon files have new names).

## [0.1.1] - 2026-10-01

### Added

- Start screen footer with a What's new link, the app version and a GitHub link.

### Changed

- Move tool follows the pointer live and starts without a delay on large layers.
- Whole-pixel moves and layer bounds are much faster in the engine.
- Marching ants move 1 px every 80 ms for a smoother animation.
- The viewer shows a new image only when every visible tile has it, so no partial frames.
- App icons: light logo on a transparent background; the maskable icon uses the dark app background.

## [0.1.0] - 2026-10-01

First public release.

### Added

- Tiled Rust/WebAssembly engine in a web worker, WebGPU viewer with WebGL2 fallback, PWA that
  works offline with autosave.
- Layers: groups, masks, clipping, all blend modes, layer comps, Layers and History panels.
- PSD open and save with groups, adjustment and fill layers, layer styles, blending options,
  smart objects, shapes, vector masks, text layers, guides and artboards.
- Selection: marquees, lasso, polygonal and magnetic lasso, magic wand, quick selection, color
  range, modify, quick mask, save and load selection.
- Painting: brush, pencil and eraser with dynamics, texture, dual brush, ABR import, Brush
  Settings and Brushes panels; fill, stroke, gradient and paint bucket.
- Transform: move tool, Free Transform with numeric input, warp, crop and perspective crop,
  canvas and image rotation commands.
- Non-destructive editing: 16 adjustment layer kinds, fill layers, layer styles (shadows, glows,
  satin, overlays, stroke, bevel), smart objects and smart filters.
- Vector and type: shape tools, pen tools, Paths panel, boolean shape operations, point,
  paragraph and on-path text with OpenType features, character and paragraph styles, Glyphs
  panel, font upload and local fonts on Chromium.
- Layout: rulers, guides, grid, snapping and smart guides.
- Filters: filter registry with live preview, Last Filter and Fade; blur, sharpen and distort
  groups.
- Retouching: healing core and Content-Aware Fill.
- Welcome screen and Help > About dialog.

[unreleased]: https://github.com/IT-BAER/photobaer/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/IT-BAER/photobaer/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/IT-BAER/photobaer/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/IT-BAER/photobaer/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/IT-BAER/photobaer/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/IT-BAER/photobaer/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/IT-BAER/photobaer/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/IT-BAER/photobaer/compare/v0.3.8...v0.4.0
[0.3.6]: https://github.com/IT-BAER/photobaer/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/IT-BAER/photobaer/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/IT-BAER/photobaer/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/IT-BAER/photobaer/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/IT-BAER/photobaer/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/IT-BAER/photobaer/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/IT-BAER/photobaer/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/IT-BAER/photobaer/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/IT-BAER/photobaer/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/IT-BAER/photobaer/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/IT-BAER/photobaer/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/IT-BAER/photobaer/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/IT-BAER/photobaer/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/IT-BAER/photobaer/releases/tag/v0.1.0
