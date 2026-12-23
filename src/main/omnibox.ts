// Address-bar suggestions from bookmarks and history.
import { ctx } from './context.ts';
import { getSearchEngine, parseInput, searchUrl } from '../shared/url.ts';
import type { Suggestion } from '../shared/types.ts';

const MAX = 7;

export function buildSuggestions(text: string, _isPrivate: boolean): Suggestion[] {
  const input = text.trim();
  if (!input || input.length > 2048) return [];
  const engineId = ctx.settings.get('searchEngine');
  const parsed = parseInput(input, engineId);
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  const push = (s: Suggestion) => {
    if (seen.has(s.url) || out.length >= MAX) return;
    seen.add(s.url);
    out.push(s);
  };

  if (parsed && (parsed.kind === 'web' || parsed.kind === 'internal')) {
    push({ kind: 'url', title: parsed.url, url: parsed.url, fill: input });
  }
  if (parsed && parsed.kind !== 'blocked') {
    push({
      kind: 'search',
      title: `Search ${getSearchEngine(engineId).name} for “${input}”`,
      url: parsed.kind === 'search' ? parsed.url : searchUrl(input, engineId),
      fill: input,
    });
  }

  for (const b of ctx.stores.bookmarks.suggest(input, 3)) {
    push({ kind: 'bookmark', title: b.title || b.url, url: b.url, fill: b.url });
  }
  for (const h of ctx.stores.history.suggest(input, MAX)) {
    push({ kind: 'history', title: h.title || h.url, url: h.url, fill: h.url });
  }
  return out;
}
