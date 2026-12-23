// Checks for the messages the cosmetic-filter preload sends from web pages. The page's
// DOM is untrusted, so every value is type-checked and capped before the engine sees it.

const MAX_FEATURES = 20_000;
const MAX_FEATURE_LENGTH = 2048;

export interface CosmeticMessage {
  classes: string[];
  hrefs: string[];
  ids: string[];
}

/** Strings from the page's DOM, checked and capped before they reach the engine. */
function features(x: unknown): string[] | undefined {
  if (x === undefined) return undefined;
  if (!Array.isArray(x)) throw new Error('bad features');
  const out: string[] = [];
  for (const s of x) {
    if (typeof s !== 'string') throw new Error('bad feature');
    if (s.length <= MAX_FEATURE_LENGTH) out.push(s);
    if (out.length >= MAX_FEATURES) break;
  }
  return out;
}

export function cosmeticMessage(x: unknown): CosmeticMessage | undefined {
  if (x === undefined || x === null) return undefined;
  if (typeof x !== 'object' || Array.isArray(x)) throw new Error('bad message');
  const m = x as Record<string, unknown>;
  for (const k of Object.keys(m)) if (!['type', 'classes', 'hrefs', 'ids'].includes(k)) throw new Error('unexpected key');
  if (m.type !== 'features') throw new Error('bad type');
  return { classes: features(m.classes) ?? [], hrefs: features(m.hrefs) ?? [], ids: features(m.ids) ?? [] };
}
