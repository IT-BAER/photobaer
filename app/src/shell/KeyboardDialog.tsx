// Edit > Keyboard Shortcuts… and Edit > Menus…: key sets for menu commands and tools, menu visibility and colours.
import { Fragment, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type Ref } from 'react';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { Eye, EyeOff } from 'lucide-react';
import { i18n } from '../i18n/index.ts';
import { keysLabel } from '../i18n/keys.ts';
import type { Item } from '../app/helpers.ts';
import {
  activeSet, assignKey, chordOfEvent, defaultBindings, deleteSet, effective, hideable, keyboardState, keyConflict, keyRefusal, MENU_COLORS,
  menuEntries, newSet, rawMenus, removeKey, renameSet, resetToDefault, selectSet, setKeyboardState, setMenuColor, toggleHidden, updateSet, withKeymap,
  type KeyboardState, type KeySet, type MenuColor, type MenuEntry, type Refusal,
} from '../app/keymap.ts';
import { filterShortcuts, shortcutGroups, shortcutsHtml } from '../app/shortcutList.ts';
import { SLOTS, TOOLS } from './tools.ts';
import { LAYERS_PANEL_MENU, panelMenus } from '../app/contextMenus.ts';

export interface KeyboardDialogHandle { open(tab: 'keys' | 'menus'): void }
type For = 'app' | 'panel' | 'tools';
interface Row { id: string; label: string; depth: number; sub: boolean; top: string }
interface Pending { cmd: string; chord: string; replace?: string; owner: string }

/** Menu item tints (Photoshop's menu colours), translucent so the text stays readable. */
export const MENU_TINT: Record<MenuColor, string> = {
  red: '#e5484d55', orange: '#f76b1555', yellow: '#ffd60a55', green: '#30a46c55', blue: '#3e63dd55', violet: '#8e4ec655', gray: '#8b8d9855',
};
const COLOR_LABEL: Record<MenuColor | 'none', MessageDescriptor> = {
  none: msg({ message: 'None', context: 'menu color' }), red: msg`Red`, orange: msg`Orange`, yellow: msg`Yellow`, green: msg`Green`,
  blue: msg`Blue`, violet: msg`Violet`, gray: msg`Gray`,
};

export function KeyboardDialog({ ref, menus, title, download }: {
  ref: Ref<KeyboardDialogHandle>; menus: Record<string, Item[]>; title: (menu: string) => string; download: (blob: Blob, name: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<'keys' | 'menus'>('keys');
  const [draft, setDraft] = useState<KeyboardState>(keyboardState);
  const [history, setHistory] = useState<KeyboardState[]>([]);
  const [shortcutsFor, setShortcutsFor] = useState<For>('app');
  const [menuFor, setMenuFor] = useState<'app' | 'panel'>('app');
  const [query, setQuery] = useState('');
  const [openMenus, setOpenMenus] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [slot, setSlot] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [naming, setNaming] = useState<{ mode: 'new' | 'rename'; value: string } | null>(null);

  useImperativeHandle(ref, () => ({
    open(which) {
      setTab(which); setDraft(keyboardState()); setHistory([]); setQuery(''); setSelected(null); setSlot(null); setAdding(false);
      setPending(null); setMessage(null); setNaming(null); setOpenMenus(new Set());
      dialog.current?.showModal();
    },
  }));

  const defaults = useMemo(() => defaultBindings(menus), [menus]);
  const entries = useMemo(() => menuEntries(menus), [menus]);
  const panels = useMemo(() => panelMenus(menus), [menus]);
  const panelEntries = useMemo(() => menuEntries(panels), [panels]);
  const menuTitle = (m: string) => (m === LAYERS_PANEL_MENU ? t`Layers` : title(m));
  const byId = useMemo(() => new Map(entries.map(e => [e.id, e])), [entries]);
  const set = activeSet(draft);
  const eff = effective(set, defaults);
  const defaultsName = t`photobaer Defaults`;
  const commandText = (id: string) => {
    if (id.startsWith('tool:')) { const tool = TOOLS[id.slice(5)]; return tool ? i18n._(tool.label) : id; }
    const e = byId.get(id) ?? panelEntries.find(p => p.id === id);
    return e ? [menuTitle(e.path[0]), ...e.labels.slice(1)].join(' > ') : id.replace(/>/g, ' > ');
  };

  const commit = (next: KeyboardState) => { setHistory(h => [...h, draft]); setDraft(next); };
  // Editing the defaults starts a modified copy, as Photoshop does.
  const edit = (change: (s: KeySet) => KeySet) => {
    const base = set ?? { name: freeName(draft, t`photobaer Defaults (modified)`), keys: {} };
    const next = change(base);
    commit(set ? updateSet(draft, next) : { ...draft, active: next.name, sets: [...draft.sets, next] });
  };
  const refusal = (r: Refusal, chord: string) => {
    const keys = keysLabel(chord);
    if (r === 'reserved') return t`${keys} is reserved by the browser or the system and can't be assigned.`;
    if (r === 'fixed') return t`${keys} is used by a fixed photobaer key and can't be assigned.`;
    if (r === 'tool') return t`Tool shortcuts must be a single letter (A–Z).`;
    return t`Shortcuts must include Ctrl or Alt, or be a function key (F1–F12).`;
  };
  const apply = (p: Omit<Pending, 'owner'>) => {
    edit(s => { const r = assignKey(s, defaults, p.cmd, p.chord, p.replace); return 'set' in r ? r.set : s; });
    setPending(null); setAdding(false); setSlot(null); setMessage(null);
  };
  const capture = (cmd: string, replace: string | undefined) => (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    const chord = chordOfEvent(e.nativeEvent);
    if (!chord || chord === replace) return;
    const r = keyRefusal(cmd, chord);
    if (r) { setMessage(refusal(r, chord)); return; }
    const owner = keyConflict(set ?? { name: '', keys: {} }, defaults, cmd, chord);
    if (owner) { setPending({ cmd, chord, replace, owner }); setMessage(null); return; }
    apply({ cmd, chord, replace });
  };
  const undo = () => {
    if (pending) { setPending(null); return; }
    const prev = history.at(-1);
    if (prev) { setDraft(prev); setHistory(h => h.slice(0, -1)); }
    setMessage(null);
  };
  const select = (id: string) => { setSelected(id); setSlot(null); setAdding(false); setPending(null); setMessage(null); };
  const selectedKeys = selected ? eff[selected] ?? [] : [];

  const nameSet = () => {
    if (!naming) return;
    const name = naming.value.trim();
    if (!name) { setMessage(t`Enter a name for the set.`); return; }
    if (name === defaultsName || draft.sets.some(s => s.name === name && s.name !== set?.name)) { setMessage(t`A set named ${name} already exists.`); return; }
    commit(naming.mode === 'new' ? newSet(draft, name, set?.keys ?? {}) : renameSet(draft, set!.name, name));
    setNaming(null); setMessage(null);
  };

  const summarize = () => {
    const shown = withKeymap(rawMenus(menus), draft);
    const heading = t`photobaer Keyboard Shortcuts`;
    download(new Blob([shortcutsHtml(shortcutGroups(shown, title, draft), heading, [t`Command`, t`Shortcut`])], { type: 'text/html' }), 'photobaer-shortcuts.html');
  };

  // Tree rows of the menus: a menu's items show when it is expanded; a search lists matching commands flat.
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const treeRows = (withParents: boolean, panel = false): Row[] => {
    const rows: Row[] = Object.keys(panel ? panels : menus).map(m => ({ id: m, label: menuTitle(m), depth: -1, sub: true, top: m }));
    const items = (panel ? panelEntries : entries).filter(e => withParents || !e.sub);
    const match = (e: MenuEntry) => {
      const s = `${commandText(e.id)} ${e.path.join(' ')} ${(eff[e.id] ?? []).map(keysLabel).join(' ')}`.toLowerCase();
      return words.every(w => s.includes(w));
    };
    if (words.length) return items.filter(match).map(e => ({ id: e.id, label: commandText(e.id), depth: 0, sub: e.sub, top: e.path[0] }));
    return rows.flatMap(r => [r, ...(openMenus.has(r.id) ? items.filter(e => e.path[0] === r.id).map(e => ({ id: e.id, label: e.labels.at(-1)!, depth: e.depth, sub: e.sub, top: r.id })) : [])]);
  };
  const toggleMenu = (m: string) => setOpenMenus(s => { const n = new Set(s); if (n.has(m)) n.delete(m); else n.add(m); return n; });
  const header = (r: Row, cols: number) => (
    <tr key={r.id} className="keyboard-menu-row">
      <td colSpan={cols}>
        <button type="button" className="link-button" aria-expanded={openMenus.has(r.id)} onClick={() => toggleMenu(r.id)}>{openMenus.has(r.id) ? '▾' : '▸'} {r.label}</button>
      </td>
    </tr>
  );

  const keyCell = (cmd: string) => {
    if (selected !== cmd) return <kbd>{(eff[cmd] ?? []).map(keysLabel).join(', ')}</kbd>;
    const slots = adding || !selectedKeys.length ? [...selectedKeys, ''] : selectedKeys;
    const command = commandText(cmd);
    return (
      <span className="keyboard-keys">
        {slots.map((k, i) => (
          <input key={`${i}:${k}`} readOnly autoFocus={(adding && !k) || (i === 0 && !adding)} value={k ? keysLabel(k) : ''} placeholder={t`Press keys`}
            aria-label={t`Shortcut for ${command}`} onFocus={() => setSlot(k ? i : null)} onKeyDown={capture(cmd, k || undefined)} />
        ))}
      </span>
    );
  };

  const keysTab = () => {
    if (shortcutsFor === 'panel') {
      const other = filterShortcuts(shortcutGroups({}, title, draft), query).find(g => g.id === 'Other');
      return <>
        <p className="dim"><Trans>These keys are fixed and listed for reference.</Trans></p>
        <table><tbody>{other?.rows.map((r, i) => <tr key={i}><td>{r.command}</td><td><kbd>{r.keys}</kbd></td></tr>)}</tbody></table>
      </>;
    }
    if (shortcutsFor === 'tools') {
      const tools = SLOTS.flatMap(s => s.tools).filter(id => words.every(w => `${i18n._(TOOLS[id].label)} ${(eff[`tool:${id}`] ?? []).join(' ')}`.toLowerCase().includes(w)));
      return <table><tbody>{tools.map(id => {
        const cmd = `tool:${id}`;
        return <tr key={id} aria-selected={selected === cmd} onClick={() => selected !== cmd && select(cmd)}><td>{i18n._(TOOLS[id].label)}</td><td>{keyCell(cmd)}</td></tr>;
      })}</tbody></table>;
    }
    return <table><tbody>{treeRows(false).map(r => (r.depth < 0 ? header(r, 2) : (
      <tr key={r.id} aria-selected={selected === r.id} onClick={() => selected !== r.id && select(r.id)}>
        <td style={{ paddingLeft: 6 + 14 * r.depth }}>{r.label}</td><td>{keyCell(r.id)}</td>
      </tr>
    )))}</tbody></table>;
  };

  const menusTab = () => {
    return <table>
      <thead><tr><th>{menuFor === 'panel' ? <Trans>Panel Menu Command</Trans> : <Trans>Application Menu Command</Trans>}</th><th><Trans>Visibility</Trans></th><th><Trans>Color</Trans></th></tr></thead>
      <tbody>{treeRows(true, menuFor === 'panel').map(r => {
        if (r.depth < 0) return header(r, 3);
        const hidden = draft.menus.hidden.includes(r.id), can = hideable(r.id), item = r.label;
        return (
          <tr key={r.id}>
            <td style={{ paddingLeft: 6 + 14 * r.depth, background: draft.menus.colors[r.id] ? MENU_TINT[draft.menus.colors[r.id]] : undefined }}>{r.label}</td>
            <td>
              <button type="button" className="icon" disabled={!can} aria-pressed={!hidden} title={can ? t`Visibility` : t`This item can't be hidden.`}
                aria-label={t`Visibility of ${item}`} onClick={() => commit({ ...draft, menus: toggleHidden(draft.menus, r.id) })}>
                {hidden ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </td>
            <td>
              <select aria-label={t`Color of ${item}`} value={draft.menus.colors[r.id] ?? 'none'}
                onChange={e => { const v = e.currentTarget.value; commit({ ...draft, menus: setMenuColor(draft.menus, r.id, v === 'none' ? null : v as MenuColor) }); }}>
                {(['none', ...MENU_COLORS] as const).map(c => <option key={c} value={c}>{i18n._(COLOR_LABEL[c])}</option>)}
              </select>
            </td>
          </tr>
        );
      })}</tbody>
    </table>;
  };

  const ok = () => { setKeyboardState(draft); dialog.current?.close(); };

  return (
    <dialog ref={dialog} className="shortcuts-dialog keyboard-dialog" style={{ width: 'min(820px, calc(100vw - 32px))' }} aria-labelledby="keyboard-title">
      <form method="dialog" onSubmit={e => { e.preventDefault(); ok(); }}>
        <h2 id="keyboard-title"><Trans>Keyboard Shortcuts and Menus</Trans></h2>
        <div className="row" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'keys'} className={tab === 'keys' ? 'primary' : ''} onClick={() => setTab('keys')}><Trans>Keyboard Shortcuts</Trans></button>
          <button type="button" role="tab" aria-selected={tab === 'menus'} className={tab === 'menus' ? 'primary' : ''} onClick={() => setTab('menus')}><Trans>Menus</Trans></button>
        </div>
        {tab === 'keys' ? <>
          <div className="row">
            <label><Trans>Set:</Trans>
              <select value={draft.active} onChange={e => { commit(selectSet(draft, e.currentTarget.value)); setSelected(null); }}>
                <option value="">{defaultsName}</option>
                {draft.sets.map(s => <option key={s.name} value={s.name}>{s.name}</option>)}
              </select>
            </label>
            <button type="button" onClick={() => setNaming({ mode: 'new', value: copyName(set?.name ?? defaultsName) })}><Trans>New Set…</Trans></button>
            <button type="button" disabled={!set} onClick={() => set && setNaming({ mode: 'rename', value: set.name })}><Trans>Rename Set…</Trans></button>
            <button type="button" disabled={!set} onClick={() => set && commit(deleteSet(draft, set.name))}><Trans>Delete Set</Trans></button>
          </div>
          {naming && (
            <div className="row">
              <label>{naming.mode === 'new' ? <Trans>New set name:</Trans> : <Trans>Set name:</Trans>}
                <input autoFocus value={naming.value} maxLength={64} onChange={e => setNaming({ ...naming, value: e.currentTarget.value })}
                  onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); nameSet(); } if (e.key === 'Escape') { e.preventDefault(); setNaming(null); } }} />
              </label>
              <button type="button" className="primary" onClick={nameSet}><Trans>OK</Trans></button>
              <button type="button" onClick={() => setNaming(null)}><Trans>Cancel</Trans></button>
            </div>
          )}
          <div className="row">
            <label><Trans>Shortcuts For:</Trans>
              <select value={shortcutsFor} onChange={e => { setShortcutsFor(e.currentTarget.value as For); setSelected(null); }}>
                <option value="app">{t`Application Menus`}</option>
                <option value="panel">{t`Panel Menus`}</option>
                <option value="tools">{t`Tools`}</option>
              </select>
            </label>
            <input type="search" value={query} onChange={e => setQuery(e.currentTarget.value)} placeholder={t`Search commands or keys`} aria-label={t`Search commands or keys`} onKeyDown={noSubmit} />
          </div>
          <div className="shortcuts-list">{keysTab()}</div>
          {pending && (
            <p role="alert">{conflictText(keysLabel(pending.chord), commandText(pending.owner))}</p>
          )}
          {message && <p role="alert">{message}</p>}
          <div className="row">
            <button type="button" disabled={!pending} onClick={() => pending && apply(pending)}><Trans>Accept</Trans></button>
            <button type="button" disabled={!pending && !history.length} onClick={undo}><Trans>Undo</Trans></button>
            <button type="button" disabled={!selected} onClick={() => selected && edit(s => resetToDefault(s, defaults, selected))}><Trans>Use Default</Trans></button>
            <button type="button" disabled={!selected || selected.startsWith('tool:') || shortcutsFor === 'panel'} onClick={() => { setAdding(true); setSlot(null); }}><Trans>Add Shortcut</Trans></button>
            <button type="button" disabled={!selected || !selectedKeys.length} onClick={() => {
              const k = selectedKeys[slot ?? selectedKeys.length - 1];
              if (selected && k) edit(s => removeKey(s, defaults, selected, k));
              setSlot(null);
            }}><Trans>Delete Shortcut</Trans></button>
            <button type="button" onClick={summarize}><Trans>Summarize…</Trans></button>
          </div>
        </> : <>
          <div className="row">
            <label><Trans>Menu For:</Trans>
              <select value={menuFor} onChange={e => setMenuFor(e.currentTarget.value as 'app' | 'panel')}>
                <option value="app">{t`Application Menus`}</option>
                <option value="panel">{t`Panel Menus`}</option>
              </select>
            </label>
            <input type="search" value={query} onChange={e => setQuery(e.currentTarget.value)} placeholder={t`Search commands`} aria-label={t`Search commands`} onKeyDown={noSubmit} />
          </div>
          <div className="shortcuts-list">{menusTab()}</div>
        </>}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}><Trans>Cancel</Trans></button>
          <button className="primary"><Trans>OK</Trans></button>
        </div>
      </form>
    </dialog>
  );
}

const conflictText = (keys: string, command: string) => t`${keys} is already in use and will be removed from ${command} if accepted.`;
const copyName = (name: string) => t`${name} copy`;

const noSubmit = (e: ReactKeyboardEvent) => { if (e.key === 'Enter') e.preventDefault(); };

function freeName(state: KeyboardState, base: string): string {
  let name = base;
  for (let n = 2; state.sets.some(s => s.name === name); n++) name = `${base} ${n}`;
  return name;
}
