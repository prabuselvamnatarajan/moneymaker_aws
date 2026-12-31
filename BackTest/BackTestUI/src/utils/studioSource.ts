/**
 * The Strategy Studio editor shows one TypeScript file: locked template text
 * (from the server) with the user's editable regions between. These helpers
 * build that file and read the regions back out of it, by character offsets
 * of the locked segments. The server rebuilds the file from the regions
 * alone, so nothing here is trusted; it only keeps the editor honest.
 */

export interface TemplateInfo {
  template_version: number;
  sdk_version: string;
  regions: { id: string; kind: string; label: string }[];
  locked: string[];
  defaults: Record<string, string>;
  sdk_types: string;
}

export interface LockedSpan {
  start: number;
  end: number;
}

export interface ComposedSource {
  text: string;
  locked: LockedSpan[];
}

export function composeSource(template: Pick<TemplateInfo, 'regions' | 'locked'>, regions: Record<string, string>): ComposedSource {
  let text = '';
  const locked: LockedSpan[] = [];
  template.regions.forEach((r, i) => {
    locked.push({ start: text.length, end: text.length + template.locked[i].length });
    text += template.locked[i];
    text += regions[r.id] ?? '';
  });
  const last = template.locked[template.regions.length];
  locked.push({ start: text.length, end: text.length + last.length });
  text += last;
  return { text, locked };
}

/** True when every locked segment still sits, unchanged, at the given spans. */
export function lockedIntact(text: string, template: Pick<TemplateInfo, 'locked'>, spans: LockedSpan[]): boolean {
  if (spans.length !== template.locked.length) return false;
  for (let i = 0; i < spans.length; i += 1) {
    if (spans[i].end - spans[i].start !== template.locked[i].length) return false;
    if (text.slice(spans[i].start, spans[i].end) !== template.locked[i]) return false;
    if (i > 0 && spans[i].start < spans[i - 1].end) return false;
  }
  return spans[0].start === 0 && spans[spans.length - 1].end === text.length;
}

/** Read the regions back: the text between consecutive locked spans. */
export function extractRegions(text: string, template: Pick<TemplateInfo, 'regions' | 'locked'>, spans: LockedSpan[]): Record<string, string> | null {
  if (!lockedIntact(text, template, spans)) return null;
  const out: Record<string, string> = {};
  template.regions.forEach((r, i) => {
    out[r.id] = text.slice(spans[i].end, spans[i + 1].start).replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  });
  return out;
}

/** Region that holds a 0-based character offset, or null when it is locked. */
export function regionAt(offset: number, template: Pick<TemplateInfo, 'regions'>, spans: LockedSpan[]): string | null {
  for (let i = 0; i < template.regions.length; i += 1) {
    if (offset >= spans[i].end && offset <= spans[i + 1].start) return template.regions[i].id;
  }
  return null;
}

export function sameRegions(a: Record<string, string> | null, b: Record<string, string> | null): boolean {
  if (!a || !b) return a === b;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if ((a[k] ?? '') !== (b[k] ?? '')) return false;
  return true;
}
