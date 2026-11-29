import { t } from '@lingui/core/macro';

// The engine stores "Background" for the layer it creates; PSD files keep whatever name they carry.
export function layerLabel(n: { name: string; background?: boolean }): string {
  return n.background && n.name === 'Background' ? t`Background` : n.name;
}
