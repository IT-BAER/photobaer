import type { ActionStep } from '../actions.ts';
import type { Annotations } from '../app/measure.ts';
import type { ViewState } from '../app/proof.ts';
import type { VideoTimeline } from '../app/videoTimeline.ts';
import type { Blending, LayerStyle } from '../layerStyle.ts';
import type { Live, ShapeStroke } from '../shell/shapetools.ts';
import type { TextJson } from '../psd/text.ts';
import type { ParamValue } from '../filters/lastFilter.ts';

// Edit > Auto-Align Layers and Photomerge layouts.
export type AlignProjection = 'auto' | 'perspective' | 'collage' | 'cylindrical' | 'spherical' | 'reposition';
export type AlignMode = `${'align' | 'distribute'}-${'top' | 'vcenter' | 'bottom' | 'left' | 'hcenter' | 'right'}`;

// A fill layer's content (docs/M3.md section 4); field names match the engine JSON verbatim.
export interface GradientDef {
  method: 'classic' | 'linear' | 'perceptual';
  // `intensity`: the 32-bit Color Picker's Intensity in stops (32-bit documents).
  color_stops: { position: number; color: [number, number, number]; midpoint: number; intensity?: number }[];
  opacity_stops: { position: number; opacity: number; midpoint: number }[];
}
export type FillContent =
  | { type: 'solid'; color: [number, number, number]; intensity?: number }
  | {
      type: 'gradient'; gradient: GradientDef; style: 'linear' | 'radial' | 'angle' | 'reflected' | 'diamond';
      angle: number; scale: number; reverse: boolean; dither: boolean; align_with_layer: boolean; offset: [number, number];
    }
  | { type: 'pattern'; pattern_id: string; scale: number; angle: number; linked: boolean; offset: [number, number] };

// The 16 adjustment layer kinds (docs/M3.md section 3); field names match the engine JSON verbatim.
export interface LevelsRecord { input_black: number; input_white: number; gamma: number; output_black: number; output_white: number }
export interface Hsl { hue: number; saturation: number; lightness: number }
export interface HueRange { bands: [number, number, number, number]; hue: number; saturation: number; lightness: number }
type Quad = [number, number, number, number];
export type Adjustment =
  | { kind: 'brightness_contrast'; params: { brightness: number; contrast: number; legacy: boolean } }
  | { kind: 'levels'; params: { composite: LevelsRecord; red?: LevelsRecord | null; green?: LevelsRecord | null; blue?: LevelsRecord | null } }
  | { kind: 'curves'; params: { mode: 'point' | 'pencil'; composite: [number, number][]; red?: [number, number][] | null; green?: [number, number][] | null; blue?: [number, number][] | null } }
  | { kind: 'exposure'; params: { exposure: number; offset: number; gamma: number } }
  | { kind: 'vibrance'; params: { vibrance: number; saturation: number } }
  | { kind: 'hue_saturation'; params: { master: Hsl; ranges: [HueRange, HueRange, HueRange, HueRange, HueRange, HueRange]; colorize: boolean; colorize_values: Hsl } }
  | { kind: 'color_balance'; params: { shadows: [number, number, number]; midtones: [number, number, number]; highlights: [number, number, number]; preserve_luminosity: boolean } }
  | { kind: 'black_white'; params: { reds: number; yellows: number; greens: number; cyans: number; blues: number; magentas: number; tint: boolean; tint_color: [number, number, number] } }
  | { kind: 'photo_filter'; params: { color: [number, number, number]; density: number; preserve_luminosity: boolean } }
  | { kind: 'channel_mixer'; params: { red: Quad; green: Quad; blue: Quad; gray: Quad; monochrome: boolean } }
  | { kind: 'color_lookup'; params: { name: string; format: 'cube' | '3dl'; table: number | null; interpolation: 'tetrahedral' | 'trilinear'; dither: boolean } }
  | { kind: 'invert'; params: Record<string, never> }
  | { kind: 'posterize'; params: { levels: number } }
  | { kind: 'threshold'; params: { level: number } }
  | { kind: 'gradient_map'; params: { gradient: GradientDef; reverse: boolean; dither: boolean } }
  | { kind: 'selective_color'; params: { mode: 'relative' | 'absolute'; reds: Quad; yellows: Quad; greens: Quad; cyans: Quad; blues: Quad; magentas: Quad; whites: Quad; neutrals: Quad; blacks: Quad } };

// The destructive-only kinds (docs/M3.md section 3, 17-25): Image menu commands, never layers.
type ToneRange = { amount: number; tone: number; radius: number };
export type DestructiveAdjustment =
  | { kind: 'shadows_highlights'; params: { shadows: ToneRange; highlights: ToneRange; color_correction: number; midtone_contrast: number; black_clip: number; white_clip: number } }
  | { kind: 'hdr_toning'; params: { method: 'local_adaptation' | 'exposure_gamma' | 'highlight_compression' | 'equalize_histogram'; radius: number; strength: number; detail: number; shadow: number; highlight: number; exposure: number; gamma: number; vibrance: number; saturation: number; curve?: [number, number][] } }
  | { kind: 'desaturate'; params: Record<string, never> }
  | { kind: 'match_color'; params: { luminance: number; color_intensity: number; fade: number; neutralize: boolean } }
  | { kind: 'replace_color'; params: { target_color: [number, number, number]; fuzziness: number; range: number; localized: boolean; hue: number; saturation: number; lightness: number } }
  | { kind: 'equalize' | 'auto_tone' | 'auto_contrast' | 'auto_color'; params: Record<string, never> };

export type SmartLink = { type: 'embedded'; id: string } | { type: 'linked'; name: string; handle: string };
// Engine warp mesh JSON: document-px control points over the source rect.
export interface SmartWarp { cols: number; rows: number; points: [number, number][]; column_stops: number[]; row_stops: number[] }
// A registry filter (docs/M5.md section 1); the M3 adjustment kinds keep their typed params.
export interface RegistryFilter { kind: string; params: Record<string, ParamValue> }
export type SmartFilterKind = Adjustment | RegistryFilter;
// One Liquify dialog edit (docs/M5.md section 6); points and sizes in document px.
export interface LiquifyBrush { tool: string; size: number; density: number; pressure: number; rate: number; mode: string }
export type LiquifyOp =
  | { op: 'begin'; brush: LiquifyBrush; x: number; y: number } | { op: 'to'; x: number; y: number } | { op: 'hold' } | { op: 'end' }
  | { op: 'mask'; source: 'selection' | 'transparency' | null; mode: string } | { op: 'reconstruct'; amount: number } | { op: 'restore' }
  | { op: 'spacing'; spacing: number } | { op: 'pin'; on: boolean }
  // Face-Aware Liquify: (dx, dy) per mesh node in document px on top of the brush mesh; null clears it.
  // `baked`: the field is already in the loaded smart filter mesh and comes back out of it.
  | { op: 'face'; disp: Float32Array | null; baked?: boolean };
// Vanishing Point (docs/M5.md section 7): plane corners in document px, dabs in plane UV.
export interface VanishingPlane { id: string; corners: [number, number][]; parentId?: string; hingeEdge?: 'top' | 'right' | 'bottom' | 'left'; angleDegrees?: number }
export interface VanishingDab { planeId?: string; from: [number, number]; to: [number, number]; radius: number; opacity: number; hardness: number }
export interface VanishingState { planes: VanishingPlane[]; stamps: VanishingDab[]; gridSize: number; brushHardness: number; brushOpacity: number }
export interface SmartFilterInfo {
  id: number; filter: SmartFilterKind; enabled: boolean; opacity: number; blend: string; mask: { enabled: boolean; default: number } | null;
}
export interface SmartInfo {
  link: SmartLink; source: { blob: number | null }; source_size: [number, number]; transform: number[];
  warp: SmartWarp | null; filters: SmartFilterInfo[]; stack_mask: { enabled: boolean; default: number } | null; stack_mode: string | null;
}
// A shape/vector-mask anchor point `[x, y, inX, inY, outX, outY]` (engine/src/path.rs `Point`;
// docs/M4.md section 12: only the coordinates snapTargets needs, not the full path model).
export type PathAnchor = [number, number, number, number, number, number];
export interface VectorPath { fill_rule: 'nonzero' | 'evenodd'; subpaths: { closed: boolean; op: string; points: PathAnchor[] }[] }

export interface LayerNode {
  id: number; name: string; kind: 'pixel' | 'group' | 'adjustment' | 'fill' | 'smart' | 'shape' | 'text';
  visible: boolean; opacity: number; fill: number; blend: string; clipping: boolean;
  locks: { transparency: boolean; pixels: boolean; position: boolean };
  // `linked` is absent while the mask is linked (engine default, not written).
  mask: { enabled: boolean; default: number; linked?: boolean } | null;
  // Absent: no color, not linked (Layer > Link Layers group id).
  color?: LayerColor; link?: number;
  // The Background layer (only ever the bottom root layer); absent otherwise.
  background?: boolean;
  content?: FillContent;
  adjustment?: Adjustment;
  smart?: SmartInfo;
  shape?: { path: VectorPath; live: Live | null; fill: FillContent | null; stroke: ShapeStroke | null };
  vector_mask?: VectorMaskInfo | null;
  // Type layer model (engine/src/text.rs TextData).
  text?: TextJson;
  // `rect` is `[left, top, right, bottom]` (engine/src/path.rs `Artboard`); present on a `group`
  // layer promoted to an artboard.
  artboard?: { rect: [number, number, number, number]; background: ArtboardBackground; preset_name: string; guide_ids: number[] } | null;
  // A group that is a frame (Layer > Frame from Layers): its vector mask clips the content.
  frame?: 'rect' | 'ellipse';
  style: LayerStyle | null;
  blending: Blending;
  children?: LayerNode[];
}
export interface VectorMaskInfo { path: VectorPath; enabled: boolean; linked: boolean; inverted: boolean; density: number; feather: number }
export type LayerColor = 'none' | 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'violet' | 'gray';
export type BoolOp = 'unite' | 'subtract' | 'intersect' | 'exclude';
// docs/M4.md section 12: a document-space vertical (x) or horizontal (y) guide.
export interface Guide { id: number; axis: 'x' | 'y'; pos: number }
export type ArtboardBackground = { type: 'none' | 'white' | 'black' | 'transparent' } | { type: 'color'; color: [number, number, number] };
export interface SavedPathInfo { id: number; name: string; work: boolean; path: VectorPath }
// A path-edit target: a shape layer's path, a layer's vector mask path, or a saved path.
export type PathRole = 'shape' | 'vectorMask' | 'document';
type Rgb3 = [number, number, number];
// Duotone Curve: output % at input ink 0, 5, 10, 20 ... 90, 95, 100 %; null fields are skipped.
export type InkCurve = (number | null)[];
// Absent curves are linear; absent overprints (1+2, 1+3, 2+3, 1+2+3, ...) multiply the inks.
export interface Duotone { inks: Rgb3[]; curves?: InkCurve[]; overprints?: Rgb3[] }
// Image > Mode beyond RGB and Grayscale (null): Bitmap and Duotone also keep `gray`.
export type ColorMode = { kind: 'bitmap' } | ({ kind: 'duotone' } & Duotone) | { kind: 'indexed'; table: Rgb3[] } | { kind: 'cmyk' } | { kind: 'lab' } | { kind: 'multichannel' };
// Image > Mode > Bitmap screening; Halftone frequency is lines per inch or cm.
export type BitmapMethod =
  | { method: 'threshold' | 'pattern' | 'diffusion' }
  | { method: 'halftone'; frequency: number; unit: 'inch' | 'cm'; angle: number; shape: 'round' | 'ellipse' | 'line' | 'square' | 'cross' | 'diamond' }
  | { method: 'custom'; pattern: string };
export type ModeSpec =
  | { mode: 'rgb' | 'gray' | 'cmyk' | 'lab' | 'multichannel' }
  | ({ mode: 'bitmap'; resolution?: number } & BitmapMethod)
  | ({ mode: 'duotone' } & Duotone)
  | {
    // Custom maps to `table`; Previous to the last Indexed Color table this session. `matte` fills
    // partly transparent edges, or all transparency without `transparency` (white when absent).
    mode: 'indexed'; palette: 'exact' | 'uniform' | 'web' | 'adaptive' | 'custom' | 'previous'; table?: Rgb3[]; colors: number;
    forced: 'none' | 'black_white' | 'primaries' | 'web'; transparency: boolean; dither: 'none' | 'diffusion' | 'pattern' | 'noise'; amount: number;
    matte?: Rgb3 | null;
  };
// A spot channel's ink: display color and on-screen solidity 0..1.
export interface Spot { color: [number, number, number]; solidity: number }

export interface DocInfo {
  docId: number; version: number; name: string;
  width: number; height: number; depth: number; maxLevel: number; gray: boolean; mode: ColorMode | null;
  profile: { name: string; builtin: boolean } | null;
  // View > Proof Setup, Proof Colors, Gamut Warning, 32-bit Preview Options (display only).
  view: ViewState;
  undoLabel: string | null; redoLabel: string | null;
  // Edit > Toggle Last State redoes next; the internal copy buffer holds pixels; the selection is a hard rectangle.
  toggleRedo: boolean; hasClipboard: boolean; selectionRect: boolean;
  layers: LayerNode[];
  history: { labels: string[]; current: number };
  selection: { bounds: [number, number, number, number] | null; default: number } | null;
  hasLastSelection: boolean;
  selGen: number;
  channels: { id: number; name: string; spot: Spot | null }[];
  patterns: { id: string; name: string }[];
  layerComps: { id: number; name: string; layerCount: number }[];
  // Window > Timeline: frame delays in seconds (null: no frame animation), the selected frame, the loop count
  // (0 Forever) and the session's video layers with the time they show.
  timeline: { frames: number[] | null; current: number; loop: number; videos: { id: number; name: string; duration: number; time: number }[]; video: VideoTimeline | null };
  globalLight: GlobalLight;
  // Edit Contents (D6): the names of the documents this one is nested in, outermost first.
  parents: string[];
  // Document tabs: the active document's stable key and every open document in tab order.
  key: string;
  // Unsaved changes since the last project or PSD save (also for undo past it); per tab in `docs`.
  dirty: boolean;
  docs: { key: string; name: string; active: boolean; dirty: boolean; mode: string; depth: number; proof: string | null; width: number; height: number }[];
  // Pixels per inch (docs/M4.md D13, section 12).
  resolution: number;
  guides: Guide[];
  // Saved paths and the work path (docs/M4.md section 4), in document order.
  paths: SavedPathInfo[];
  grid: { spacing_x: number; spacing_y: number };
  guidesLocked: boolean;
  artboardsLocked: boolean;
  // Notes, slices, count marks and color samplers (app/measure.ts).
  annotations: Annotations;
  // View > Pixel Aspect Ratio: pixel width / height (1 = square).
  pixelAspect: number;
}
export interface GlobalLight { angle: number; altitude: number }
export type SelectShape = { kind: 'rect' | 'ellipse' | 'polygon'; x?: number; y?: number; w?: number; h?: number; points?: number[] };
export type OpenResult = DocInfo & { warnings: string[] };
export type AutosaveState = 'off' | 'other-tab' | 'idle' | 'saving' | 'saved' | 'error';
export type WorkerEvent = { event: 'autosave'; state: AutosaveState; detail?: string } | { event: 'transformCancelled'; doc: DocInfo | null }
  | { event: 'typeCommitted'; doc: DocInfo } | { event: 'actionStep'; step: ActionStep } | { event: 'actionUndo' };
export interface StrokeParams {
  rgba: [number, number, number, number]; mode: string; size: number;
  opacity?: number; flow?: number; hardness?: number; spacing?: number; angle?: number; roundness?: number;
  tip?: 'round' | 'square'; aliased?: boolean; wetEdges?: boolean; airbrush?: boolean;
  pressureSize?: boolean; pressureOpacity?: boolean;
  stride?: 3 | 6; seed?: number;
  // 32-bit documents: the paint color times 2^intensity (Color Picker Intensity, stops).
  intensity?: number;
  // UI-level flag; strokeBegin resolves it to an actual snapshot id (or omits it) before it reaches the engine.
  eraseToHistory?: boolean;
  historySource?: boolean;
}

type Rgba = [number, number, number, number];
// Engine fill_ex / stroke_selection / gradient params (opacity 0..1); patternId is a worker asset id.
export interface FillParams {
  source: 'solid' | 'pattern' | 'history'; rgba?: Rgba; patternId?: number;
  mode: string; opacity: number; preserveTransparency: boolean; intensity?: number;
}
export interface ContentAwareOpts { mode: string; opacity: number; preserveTransparency: boolean }
// Select and Mask: Edge Detection and Global Refinements (px, %), and the starting selection.
// `object_aware` is Refine Mode (Object Aware, else Color Aware); `hair` is Refine Hair.
export interface RefineSettings { radius: number; smart_radius: boolean; smooth: number; feather: number; contrast: number; shift_edge: number; object_aware: boolean; hair: boolean }
// `subject` is the workspace's Select Subject mask (w x h over the canvas, 0..255); it replaces the selection.
export interface RefineBase { invert: boolean; clear: boolean; subject?: { data: Uint8Array; w: number; h: number } | null }
export interface StrokeSelectionParams {
  width: number; rgba: Rgba; location: 'inside' | 'center' | 'outside'; mode: string; opacity: number; preserveTransparency: boolean;
}
export interface GradientParams {
  stops: { position: number; rgb: [number, number, number]; midpoint: number; intensity?: number }[];
  opacityStops: { position: number; opacity: number; midpoint: number }[];
  method: 'perceptual' | 'linear' | 'classic'; style: 'linear' | 'radial' | 'angle' | 'reflected' | 'diamond';
  start: { x: number; y: number }; end: { x: number; y: number };
  reverse: boolean; dither: boolean; transparency: boolean; opacity: number;
}
export type TransformKind = 'layer' | 'pixels' | 'selection';
export type TransformOp = number[] | string;
export type Box = [number, number, number, number];
// A registered font face (engine font registry); `source` says where its bytes came from.
export interface FaceInfo { id: number; family: string; style: string; weight: number; italic: boolean; postscript: string; source: 'bundled' | 'local' | 'upload'; color: boolean }

export interface IccProfile { name: string; space: 'rgb' | 'gray' | 'cmyk'; loaded?: boolean }
