// Edit > Preferences: General, Interface, Workspace, Tools, File Handling, Performance, Transparency & Gamut and Type.
// Cursors and Export keep their own dialogs; pages Photoshop has but a browser cannot honour are left out.
import { useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { i18n } from '../i18n/index.ts';
import { checkerCell, getPreferences, MAX_RECENT_FILES, THEMES, themeVars, type ColorTheme, type GridSize, type Interpolation, type Preferences } from './preferences.ts';

export const PREF_PAGES = ['general', 'interface', 'workspace', 'tools', 'fileHandling', 'performance', 'transparency', 'type'] as const;
export type PrefPage = typeof PREF_PAGES[number];
export interface PreferencesDialogHandle { open(page: PrefPage): void }

const PAGE_LABEL: Record<PrefPage, MessageDescriptor> = {
  general: msg`General`, interface: msg`Interface`, workspace: msg`Workspace`, tools: msg`Tools`, fileHandling: msg`File Handling`,
  performance: msg`Performance`, transparency: msg`Transparency & Gamut`, type: msg({ message: 'Type', context: 'preferences page' }),
};
const INTERPOLATION_LABEL: Record<Interpolation, MessageDescriptor> = {
  auto: msg`Bicubic Automatic`, bicubicSmoother: msg`Bicubic Smoother`, bicubicSharper: msg`Bicubic Sharper`, bicubic: msg`Bicubic`,
  bilinear: msg`Bilinear`, nearest: msg`Nearest Neighbor`, lanczos3: msg`Lanczos 3`,
};
const THEME_LABEL: Record<ColorTheme, MessageDescriptor> = { darkest: msg`Darkest`, dark: msg`Dark`, medium: msg`Medium Gray`, light: msg`Light Gray` };
const GRID_LABEL: Record<GridSize, MessageDescriptor> = { none: msg`None`, small: msg`Small`, medium: msg`Medium`, large: msg`Large` };

/** What the browser reports about memory: device RAM (rounded by the browser) and the script heap (Chromium only). */
function memoryRows(): [string, string][] {
  const nav = navigator as Navigator & { deviceMemory?: number };
  const heap = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
  const mb = (n: number) => Math.round(n / 1048576);
  const rows: [string, string][] = [];
  if (nav.deviceMemory) { const gb = nav.deviceMemory; rows.push([t`Device memory`, t`at least ${gb} GB`]); }
  if (heap) { const used = mb(heap.usedJSHeapSize), limit = mb(heap.jsHeapSizeLimit); rows.push([t`Used by photobaer`, t`${used} MB of ${limit} MB`]); }
  return rows;
}

export function PreferencesDialog({ ref, save }: { ref: Ref<PreferencesDialogHandle>; save: (p: Preferences) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<PrefPage>('general');
  const [draft, setDraft] = useState<Preferences>(getPreferences);
  useImperativeHandle(ref, () => ({
    open(p) { setPage(p); setDraft(getPreferences()); dialog.current?.showModal(); },
  }));
  const set = <K extends keyof Preferences>(k: K, v: Preferences[K]) => setDraft(d => ({ ...d, [k]: v }));
  const check = (k: { [K in keyof Preferences]: Preferences[K] extends boolean ? K : never }[keyof Preferences], label: ReactNode) => (
    <label><input type="checkbox" checked={draft[k]} onChange={e => set(k, e.currentTarget.checked)} /> {label}</label>
  );
  const i = PREF_PAGES.indexOf(page);

  const body = (): ReactNode => {
    switch (page) {
      case 'general': return <>
        <label><Trans>Image Interpolation:</Trans> <select value={draft.interpolation} onChange={e => set('interpolation', e.currentTarget.value as Interpolation)}>
          {Object.entries(INTERPOLATION_LABEL).map(([v, l]) => <option key={v} value={v}>{i18n._(l)}</option>)}
        </select></label>
        <fieldset>
          <legend><Trans>Options</Trans></legend>
          {check('zoomWithWheel', <Trans>Zoom with Scroll Wheel</Trans>)}
          {check('zoomClickedToCenter', <Trans>Zoom Clicked Point to Center</Trans>)}
        </fieldset>
      </>;
      case 'interface': return <fieldset>
        <legend><Trans>Appearance</Trans></legend>
        <div className="row" role="radiogroup" aria-label={t`Color Theme`}>
          <Trans>Color Theme:</Trans>
          {THEMES.map(th => (
            <button key={th} type="button" role="radio" aria-checked={draft.colorTheme === th} aria-label={i18n._(THEME_LABEL[th])} title={i18n._(THEME_LABEL[th])}
              className={`theme-swatch${draft.colorTheme === th ? ' active' : ''}`} style={{ background: themeVars(th)['--panel'] ?? '#1c1d1f' }}
              onClick={() => set('colorTheme', th)} />
          ))}
        </div>
      </fieldset>;
      case 'workspace': return <fieldset>
        <legend><Trans>Options</Trans></legend>
        {check('largeTabs', <Trans>Large Tabs</Trans>)}
      </fieldset>;
      case 'tools': return <fieldset>
        <legend><Trans>Options</Trans></legend>
        {check('showTooltips', <Trans>Show Tooltips</Trans>)}
        {check('shiftToolSwitch', <Trans>Use Shift Key for Tool Switch</Trans>)}
      </fieldset>;
      case 'fileHandling': return <fieldset>
        <legend><Trans>File List</Trans></legend>
        <label><Trans>Recent File List Contains:</Trans> <input type="number" min={0} max={MAX_RECENT_FILES} step={1} value={draft.recentFiles}
          onChange={e => { const n = Math.round(e.currentTarget.valueAsNumber); if (n >= 0 && n <= MAX_RECENT_FILES) set('recentFiles', n); }} /> <Trans>files</Trans></label>
      </fieldset>;
      case 'performance': {
        const rows = memoryRows();
        return <fieldset>
          <legend><Trans>Memory Usage</Trans></legend>
          {rows.length ? <table><tbody>{rows.map(([k, v]) => <tr key={k}><td>{k}</td><td>{v}</td></tr>)}</tbody></table>
            : <p className="dim"><Trans>This browser does not report its memory.</Trans></p>}
          <p className="hint"><Trans>The browser manages photobaer's memory; there is no limit to set.</Trans></p>
        </fieldset>;
      }
      case 'transparency': {
        const cell = checkerCell(draft.gridSize) || 24;
        return <fieldset>
          <legend><Trans>Transparency Settings</Trans></legend>
          <label><Trans>Grid Size:</Trans> <select value={draft.gridSize} onChange={e => set('gridSize', e.currentTarget.value as GridSize)}>
            {Object.entries(GRID_LABEL).map(([v, l]) => <option key={v} value={v}>{i18n._(l)}</option>)}
          </select></label>
          <div className="row">
            <Trans>Grid Colors:</Trans>
            <input type="color" aria-label={t`First grid color`} value={draft.gridColor1} onChange={e => set('gridColor1', e.currentTarget.value)} />
            <input type="color" aria-label={t`Second grid color`} value={draft.gridColor2} onChange={e => set('gridColor2', e.currentTarget.value)} />
            <span className="grid-preview" aria-hidden="true" style={{
              background: draft.gridSize === 'none' ? draft.gridColor1
                : `repeating-conic-gradient(${draft.gridColor1} 0% 25%, ${draft.gridColor2} 0% 50%) 0 0 / ${2 * cell}px ${2 * cell}px`,
            }} />
          </div>
        </fieldset>;
      }
      case 'type': return <fieldset>
        <legend><Trans>Type Options</Trans></legend>
        {check('smartQuotes', <Trans>Use Smart Quotes</Trans>)}
      </fieldset>;
    }
  };

  return (
    <dialog ref={dialog} className="prefs-dialog" aria-labelledby="prefs-title">
      <form method="dialog" onSubmit={e => { e.preventDefault(); save(draft); dialog.current?.close(); }}>
        <h2 id="prefs-title"><Trans>Preferences</Trans></h2>
        <div className="prefs-body">
          <nav className="prefs-pages" aria-label={t`Preference pages`}>
            {PREF_PAGES.map(p => (
              <button key={p} type="button" aria-current={p === page ? 'page' : undefined} className={p === page ? 'primary' : ''} onClick={() => setPage(p)}>{i18n._(PAGE_LABEL[p])}</button>
            ))}
          </nav>
          <section className="prefs-page" aria-label={i18n._(PAGE_LABEL[page])}>
            <h3>{i18n._(PAGE_LABEL[page])}</h3>
            {body()}
          </section>
        </div>
        <div className="actions">
          <button type="button" disabled={i === 0} onClick={() => setPage(PREF_PAGES[i - 1])}><Trans>Prev</Trans></button>
          <button type="button" disabled={i === PREF_PAGES.length - 1} onClick={() => setPage(PREF_PAGES[i + 1])}><Trans>Next</Trans></button>
          <button type="button" onClick={() => dialog.current?.close()}><Trans>Cancel</Trans></button>
          <button type="submit" className="primary"><Trans>OK</Trans></button>
        </div>
      </form>
    </dialog>
  );
}
