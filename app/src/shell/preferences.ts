// Edit > Preferences (docs/M4.md section 12): app-wide, not per document. Only settings the app honours are kept.
import type { RulerUnit } from './units.ts';

export type TypeUnit = 'px' | 'pt' | 'mm';
export type PaintingCursor = 'standard' | 'precise' | 'normal' | 'full';
export type BrushOutline = 'thin' | 'normal' | 'bold' | 'extraBold';
export const INTERPOLATIONS = ['auto', 'bicubicSmoother', 'bicubicSharper', 'bicubic', 'bilinear', 'nearest', 'lanczos3'] as const;
export type Interpolation = typeof INTERPOLATIONS[number];
export const THEMES = ['darkest', 'dark', 'medium', 'light'] as const;
export type ColorTheme = typeof THEMES[number];
export const GRID_SIZES = ['none', 'small', 'medium', 'large'] as const;
export type GridSize = typeof GRID_SIZES[number];
export const MAX_RECENT_FILES = 100;

export interface Preferences {
  rulerUnit: RulerUnit;
  typeUnit: TypeUnit;
  printResolution: number;
  screenResolution: number;
  pointsPerInch: number;
  guideColor: string;
  smartGuideColor: string;
  gridColor: string;
  gridSpacing: number;
  subdivisions: number;
  // Cursors: Painting Cursors, Brush Tip Outline, Show Crosshair in Brush Tip, Show Only Crosshair While Painting,
  // Show Brush Leash While Smoothing and its color, Other Cursors and the Brush Preview color.
  paintingCursor: PaintingCursor;
  brushOutline: BrushOutline;
  brushCrosshair: boolean;
  crosshairWhilePainting: boolean;
  brushLeash: boolean;
  brushLeashColor: string;
  otherCursor: 'standard' | 'precise';
  brushPreviewColor: string;
  // General
  interpolation: Interpolation;
  zoomWithWheel: boolean;
  zoomClickedToCenter: boolean;
  // Interface, Workspace and Tools
  colorTheme: ColorTheme;
  showTooltips: boolean;
  largeTabs: boolean;
  shiftToolSwitch: boolean;
  // File Handling
  recentFiles: number;
  // Transparency & Gamut
  gridSize: GridSize;
  gridColor1: string;
  gridColor2: string;
  // Type
  smartQuotes: boolean;
}

export const DEFAULT_PREFERENCES: Preferences = {
  rulerUnit: 'px',
  typeUnit: 'pt',
  printResolution: 300,
  screenResolution: 72,
  pointsPerInch: 72,
  guideColor: '#00b7ff',
  smartGuideColor: '#ff00ff',
  gridColor: '#808080',
  gridSpacing: 100,
  subdivisions: 4,
  paintingCursor: 'normal',
  brushOutline: 'normal',
  brushCrosshair: false,
  crosshairWhilePainting: false,
  brushLeash: false,
  brushLeashColor: '#ff40ff',
  otherCursor: 'standard',
  brushPreviewColor: '#ff0000',
  interpolation: 'auto',
  zoomWithWheel: true,
  zoomClickedToCenter: false,
  colorTheme: 'darkest',
  showTooltips: true,
  largeTabs: false,
  shiftToolSwitch: true,
  recentFiles: 10,
  gridSize: 'medium',
  gridColor1: '#ffffff',
  gridColor2: '#cccccc',
  smartQuotes: true,
};

const ENUMS: Partial<Record<keyof Preferences, readonly string[]>> = { interpolation: INTERPOLATIONS, colorTheme: THEMES, gridSize: GRID_SIZES };
const COLOR = /^#[0-9a-f]{6}$/i;

/** Stored values over the defaults: a value of the wrong type, an unknown choice or a bad color keeps the default. */
export function normalizePreferences(raw: unknown): Preferences {
  const out: Record<string, unknown> = { ...DEFAULT_PREFERENCES };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out as unknown as Preferences;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const def = (DEFAULT_PREFERENCES as unknown as Record<string, unknown>)[k];
    if (def === undefined || typeof v !== typeof def) continue;
    if (typeof v === 'number' && !Number.isFinite(v)) continue;
    const choices = ENUMS[k as keyof Preferences];
    if (choices && !choices.includes(v as string)) continue;
    if (typeof def === 'string' && COLOR.test(def) && !COLOR.test(v as string)) continue;
    out[k] = v;
  }
  out.recentFiles = Math.round(Math.min(MAX_RECENT_FILES, Math.max(0, out.recentFiles as number)));
  return out as unknown as Preferences;
}

const STORE_KEY = 'photobaer:preferences';

export function loadPreferences(): Preferences {
  try {
    const raw = globalThis.localStorage?.getItem(STORE_KEY);
    if (raw) return normalizePreferences(JSON.parse(raw));
  } catch { /* storage unavailable or corrupt: fall back to defaults */ }
  return { ...DEFAULT_PREFERENCES };
}

export function savePreferences(prefs: Preferences) {
  try {
    globalThis.localStorage?.setItem(STORE_KEY, JSON.stringify(prefs));
  } catch { /* storage unavailable: preferences stay session-only */ }
}

// The live preferences: App owns edits, other modules (viewer, tooltips, type, files) read them here.
let current: Preferences | null = null;
const listeners = new Set<(p: Preferences) => void>();

export function getPreferences(): Preferences {
  return (current ??= loadPreferences());
}

export function setPreferences(prefs: Preferences) {
  current = prefs;
  savePreferences(prefs);
  for (const l of listeners) l(prefs);
}

export function onPreferences(listener: (p: Preferences) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Transparency grid cell in CSS px; 0 draws no grid (transparent areas show the first grid color). */
export const checkerCell = (size: GridSize) => ({ none: 0, small: 4, medium: 8, large: 16 })[size];

/** Whether a wheel turn zooms: always with Zoom with Scroll Wheel, else only with Alt or Ctrl held. */
export const wheelZooms = (zoomWithWheel: boolean, e: { altKey: boolean; ctrlKey: boolean }) => zoomWithWheel || e.altKey || e.ctrlKey;

/** Use Smart Quotes: a straight quote typed after `before` becomes an opening or closing typographer's quote. */
export function smartQuote(before: string, ch: string): string {
  if (ch !== '"' && ch !== "'") return ch;
  const open = !before || /[\s([{—–-]$/u.test(before);
  if (ch === '"') return open ? '“' : '”';
  return open ? '‘' : '’';
}

// Interface > Color Theme: the shell's surface colors per theme; 'darkest' is the stylesheet's own.
const THEME_VARS: Record<Exclude<ColorTheme, 'darkest'>, Record<string, string>> = {
  dark: { '--bg': '#232323', '--panel': '#2e2e2e', '--panel-hi': '#3a3a3a', '--line': '#474747', '--ruler-bg': '#2a2a2a' },
  medium: { '--bg': '#3d3d3d', '--panel': '#505050', '--panel-hi': '#5e5e5e', '--line': '#6a6a6a', '--ruler-bg': '#474747', '--dim': '#d0d0d0' },
  light: {
    '--bg': '#b8b8b8', '--panel': '#d6d6d6', '--panel-hi': '#e6e6e6', '--line': '#a9a9a9', '--text': '#1d1d1d', '--dim': '#3c3c3c',
    '--disabled': '#7a7a7a', '--ruler-bg': '#cdcdcd',
  },
};
const THEMED = [...new Set(Object.values(THEME_VARS).flatMap(Object.keys))];

export const themeVars = (theme: ColorTheme): Record<string, string> => (theme === 'darkest' ? {} : THEME_VARS[theme]);

export function applyTheme(theme: ColorTheme, style: { setProperty(k: string, v: string): void; removeProperty(k: string): void }) {
  const vars = themeVars(theme);
  for (const k of THEMED) if (vars[k]) style.setProperty(k, vars[k]); else style.removeProperty(k);
}

/** A #rrggbb color as 0..1 floats. */
export const rgbFloats = (hex: string): [number, number, number] => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
