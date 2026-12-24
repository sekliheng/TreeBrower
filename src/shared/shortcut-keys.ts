// Keyboard shortcuts as data: which browser command a key press means. Pure, so it can be
// unit tested; src/main/shortcuts.ts runs the command. Cmd on macOS, Ctrl on Windows.

export type Command =
  | 'new-tab' | 'new-window' | 'new-private-window' | 'close-tab' | 'close-window' | 'reopen-tab'
  | 'focus-omnibox' | 'reload' | 'hard-reload' | 'stop' | 'back' | 'forward' | 'home'
  | 'find' | 'find-next' | 'find-prev' | 'bookmark' | 'toggle-bookmarks-bar' | 'print'
  | 'history' | 'downloads' | 'bookmarks' | 'settings' | 'about' | 'clear-data' | 'check-updates'
  | 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'next-tab' | 'prev-tab'
  | 'tab-1' | 'tab-2' | 'tab-3' | 'tab-4' | 'tab-5' | 'tab-6' | 'tab-7' | 'tab-8' | 'tab-9'
  | 'toggle-fullscreen' | 'escape' | 'devtools' | 'view-source' | 'blocked' | 'quit';

/** The parts of Electron's `Input` that decide a shortcut. */
export interface KeyInput {
  type: string;
  key: string;
  code: string;
  control: boolean;
  meta: boolean;
  shift: boolean;
  alt: boolean;
}

/** Returns the command for a key press, or null. Exported for tests. */
export function commandFor(input: KeyInput, mac: boolean): Command | null {
  if (input.type !== 'keyDown') return null;
  const mod = mac ? input.meta : input.control;
  const key = input.key.length === 1 ? input.key.toLowerCase() : input.key;
  const { shift, alt } = input;

  // Developer tools: F12 everywhere, Ctrl+Shift+I on Windows, Cmd+Option+I on macOS. View Page
  // Source: Ctrl+U on Windows, Cmd+Option+U on macOS. Chromium's other developer shortcuts
  // (console, element picker) stay swallowed: the menus open the tools instead.
  if (key === 'F12') return !mod && !alt && !shift ? 'devtools' : 'blocked';
  if (mac && mod && alt && !shift && input.code === 'KeyI') return 'devtools';
  if (mac && mod && alt && !shift && input.code === 'KeyU') return 'view-source';
  if (!mac && mod && shift && !alt && input.code === 'KeyI') return 'devtools';
  if (!mac && mod && !shift && !alt && input.code === 'KeyU') return 'view-source';
  if (mod && alt && (input.code === 'KeyI' || input.code === 'KeyJ' || input.code === 'KeyU' || input.code === 'KeyC')) return 'blocked';
  if (mod && shift && (input.code === 'KeyI' || input.code === 'KeyJ' && !mac || input.code === 'KeyC')) return 'blocked';

  if (input.control && key === 'Tab') return shift ? 'prev-tab' : 'next-tab';
  if (!mac && input.control && (key === 'PageDown' || key === 'PageUp') && !shift) return key === 'PageDown' ? 'next-tab' : 'prev-tab';

  if (mod && !alt) {
    const digit = /^Digit([1-9])$/.exec(input.code);
    if (digit && !shift) return `tab-${digit[1]}` as Command;
    switch (input.code) {
      case 'KeyT': return shift ? 'reopen-tab' : 'new-tab';
      case 'KeyN': return shift ? 'new-private-window' : 'new-window';
      case 'KeyW': return shift ? 'close-window' : 'close-tab';
      case 'KeyL': return shift ? null : 'focus-omnibox';
      case 'KeyR': return shift ? 'hard-reload' : 'reload';
      case 'KeyF': return shift ? null : 'find';
      case 'KeyG': return mac ? (shift ? 'find-prev' : 'find-next') : null;
      case 'KeyD': return shift ? null : 'bookmark';
      case 'KeyB': return shift ? 'toggle-bookmarks-bar' : null;
      case 'KeyP': return shift ? null : 'print';
      case 'KeyY': return mac && !shift ? 'history' : null;
      case 'KeyH': return !mac && !shift ? 'history' : null;
      case 'KeyJ': return mac ? (shift ? 'downloads' : null) : shift ? null : 'downloads';
      case 'KeyO': return shift ? 'bookmarks' : null;
      case 'Comma': return mac && !shift ? 'settings' : null;
      case 'Equal': case 'NumpadAdd': return 'zoom-in';
      case 'Minus': case 'NumpadSubtract': return 'zoom-out';
      case 'Digit0': case 'Numpad0': return shift ? null : 'zoom-reset';
      case 'BracketLeft': return mac && !shift ? 'back' : null;
      case 'BracketRight': return mac && !shift ? 'forward' : null;
      case 'Delete': case 'Backspace': return shift ? 'clear-data' : null;
    }
    if (key === '+') return 'zoom-in';
    if (key === '-') return 'zoom-out';
  }

  if (mac && input.meta && alt && !shift) {
    if (key === 'ArrowRight') return 'next-tab';
    if (key === 'ArrowLeft') return 'prev-tab';
  }

  if (!mac && alt && !mod && !shift) {
    if (key === 'ArrowLeft') return 'back';
    if (key === 'ArrowRight') return 'forward';
    if (key === 'Home') return 'home';
    if (input.code === 'KeyD') return 'focus-omnibox';
  }

  if (!mod && !alt) {
    if (key === 'F5') return shift ? 'hard-reload' : 'reload';
    if (key === 'F6') return 'focus-omnibox';
    if (key === 'F3') return shift ? 'find-prev' : 'find-next';
    if (key === 'F11' && !mac) return 'toggle-fullscreen';
    if (key === 'Escape' && !shift) return 'escape';
  }
  if (mac && input.meta && input.control && input.code === 'KeyF') return 'toggle-fullscreen';
  return null;
}
