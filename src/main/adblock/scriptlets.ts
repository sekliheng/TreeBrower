// How uBlock Origin scriptlets from the filter engine are run in a page. Pure, so it can be
// unit tested without Electron.

/**
 * Wraps one scriptlet in its own function scope. Scriptlets declare their helpers at their
 * top level (`function safeSelf`, `class JSONPath`, `var scriptletGlobals`). Run as separate
 * top-level scripts in one page, a repeated `class` declaration is a SyntaxError that stops
 * the whole scriptlet, and the function declarations replace each other and can replace the
 * page's own globals. That broke YouTube. uBlock Origin runs each scriptlet in a private
 * function scope; this does the same. A failing scriptlet cannot stop the others.
 */
export function scopedScriptlet(code: string): string {
  return `(function () {\ntry {\n${code}\n} catch (e) {}\n})();`;
}
