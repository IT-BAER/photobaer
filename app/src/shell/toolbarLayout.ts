// Edit > Toolbar…: the tool groups shown in the toolbar and the Extra Tools kept out of it, saved with the workspace.
import { SLOTS, TOOLS, type Slot } from './tools.ts';

export interface ToolGroup { id: string; tools: string[] }
export interface ToolbarLayout { groups: ToolGroup[]; extra: string[] }
/** Where a tool goes: into a group at `index`, into a new group placed at `at`, or into Extra Tools. */
export type ToolTarget = { group: string; index?: number } | { newGroupAt: number } | { extra: true; index?: number };

export const defaultLayout = (): ToolbarLayout => ({ groups: SLOTS.map(s => ({ id: s.id, tools: [...s.tools] })), extra: [] });

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * A stored layout or preset made safe: unknown and repeated tools drop out, empty groups drop out, and a tool the
 * layout does not list (a newer tool) joins its default group, or a new group when that group is gone. Null when unusable.
 */
export function normalizeLayout(raw: unknown): ToolbarLayout | null {
  if (!isRecord(raw) || !Array.isArray(raw.groups)) return null;
  const seen = new Set<string>(), ids = new Set<string>();
  const take = (list: unknown) => (Array.isArray(list) ? list : []).filter((t): t is string => {
    if (typeof t !== 'string' || !Object.hasOwn(TOOLS, t) || seen.has(t)) return false;
    seen.add(t);
    return true;
  });
  const groups: ToolGroup[] = [];
  for (const g of raw.groups) {
    if (!isRecord(g) || typeof g.id !== 'string' || !g.id || ids.has(g.id)) continue;
    const tools = take(g.tools);
    if (!tools.length) continue;
    ids.add(g.id);
    groups.push({ id: g.id, tools });
  }
  const extra = take(raw.extra);
  for (const s of SLOTS) {
    for (const t of s.tools.filter(t => !seen.has(t))) {
      const home = groups.find(g => g.id === s.id);
      if (home) home.tools.push(t);
      else { groups.push({ id: s.id, tools: [t] }); ids.add(s.id); }
      seen.add(t);
    }
  }
  return { groups, extra };
}

const freeId = (l: ToolbarLayout) => {
  let n = 1;
  while (l.groups.some(g => g.id === `group${n}`)) n++;
  return `group${n}`;
};

/** Moves `tool` to `to`; a group left empty disappears. Unknown tools or groups leave the layout unchanged. */
export function moveTool(l: ToolbarLayout, tool: string, to: ToolTarget): ToolbarLayout {
  if (!l.extra.includes(tool) && !l.groups.some(g => g.tools.includes(tool))) return l;
  if ('group' in to && !l.groups.some(g => g.id === to.group)) return l;
  const id = 'newGroupAt' in to ? freeId(l) : '';
  // A new group's position counts the groups before the move, so it stays where it was dropped.
  let groups = l.groups.map(g => ({ id: g.id, tools: g.tools.filter(t => t !== tool) }));
  if ('newGroupAt' in to) groups.splice(Math.max(0, Math.min(to.newGroupAt, groups.length)), 0, { id, tools: [tool] });
  const extra = l.extra.filter(t => t !== tool);
  const put = (list: string[], index?: number) => list.splice(index === undefined ? list.length : Math.max(0, Math.min(index, list.length)), 0, tool);
  if ('group' in to) put(groups.find(g => g.id === to.group)!.tools, to.index);
  if ('extra' in to) put(extra, to.index);
  groups = groups.filter(g => g.tools.length);
  return { groups, extra };
}

/** Clear Tools: every tool goes to Extra Tools. */
export const clearTools = (l: ToolbarLayout): ToolbarLayout => ({ groups: [], extra: [...l.groups.flatMap(g => g.tools), ...l.extra] });

/** The toolbar slots of a layout; a group's key is that of its first tool. */
export const layoutSlots = (l: ToolbarLayout): Slot[] => l.groups.map(g => ({ id: g.id, key: SLOTS.find(s => s.id === g.id)?.key ?? TOOLS[g.tools[0]].key, tools: g.tools }));

export const sameLayout = (a: ToolbarLayout, b: ToolbarLayout) => JSON.stringify(a) === JSON.stringify(b);

/** Save Preset… writes this; Load Preset… reads it back through normalizeLayout. */
export const layoutPreset = (l: ToolbarLayout) => JSON.stringify({ photobaerToolbar: 1, ...l }, null, 2);

export function readLayoutPreset(text: string): ToolbarLayout | null {
  try {
    const v: unknown = JSON.parse(text);
    return isRecord(v) && v.photobaerToolbar === 1 ? normalizeLayout(v) : null;
  } catch { return null; }
}
