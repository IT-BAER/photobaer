// File > Scripts > Statistics: one value per pixel and channel over the stack of image layers.
export const STACK_STATS = ['mean', 'median', 'minimum', 'maximum', 'range', 'summation', 'standard_deviation', 'variance', 'entropy', 'kurtosis', 'skewness'] as const;
export type StackStat = typeof STACK_STATS[number];
export interface StackLayer { x: number; y: number; w: number; h: number; rgba: Uint8Array }

const clamp = (v: number) => Math.min(255, Math.max(0, Math.round(v)));

// Shape statistics are mapped onto 0..255: skewness and excess kurtosis are centered on 128 (0 = symmetric / normal),
// entropy is the share of the largest possible entropy of the stack, the rest are in value units and clamped.
export function statistic(mode: StackStat, v: number[]): number {
  const n = v.length;
  const mean = v.reduce((a, b) => a + b, 0) / n;
  const moment = (k: number) => v.reduce((a, b) => a + (b - mean) ** k, 0) / n;
  const variance = moment(2), sd = Math.sqrt(variance);
  switch (mode) {
    case 'mean': return clamp(mean);
    case 'median': { const s = [...v].sort((a, b) => a - b); return clamp(n % 2 ? s[n >> 1]! : (s[n / 2 - 1]! + s[n / 2]!) / 2); }
    case 'minimum': return Math.min(...v);
    case 'maximum': return Math.max(...v);
    case 'range': return Math.max(...v) - Math.min(...v);
    case 'summation': return clamp(mean * n);
    case 'variance': return clamp(variance);
    case 'standard_deviation': return clamp(sd);
    case 'entropy': {
      if (n < 2) return 0;
      const counts = new Map<number, number>();
      for (const x of v) counts.set(x, (counts.get(x) ?? 0) + 1);
      let h = 0;
      for (const c of counts.values()) h -= (c / n) * Math.log2(c / n);
      return clamp(255 * h / Math.log2(n));
    }
    case 'skewness': return sd > 0 ? clamp(128 + 64 * moment(3) / sd ** 3) : 128;
    case 'kurtosis': return sd > 0 ? clamp(128 + 32 * (moment(4) / variance ** 2 - 3)) : 128;
  }
}

// RGBA8 of a `w` x `h` canvas: each color channel of a pixel is the statistic of the layers that cover it with alpha above 0;
// a pixel no layer covers stays transparent, any other is opaque.
export function stackStatistics(mode: StackStat, layers: StackLayer[], w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  const v: number[][] = [[], [], []];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    v[0]!.length = v[1]!.length = v[2]!.length = 0;
    for (const l of layers) {
      const lx = x - l.x, ly = y - l.y;
      if (lx < 0 || ly < 0 || lx >= l.w || ly >= l.h) continue;
      const o = (ly * l.w + lx) * 4;
      if (!l.rgba[o + 3]) continue;
      for (let c = 0; c < 3; c++) v[c]!.push(l.rgba[o + c]!);
    }
    if (!v[0]!.length) continue;
    const o = (y * w + x) * 4;
    for (let c = 0; c < 3; c++) out[o + c] = statistic(mode, v[c]!);
    out[o + 3] = 255;
  }
  return out;
}
