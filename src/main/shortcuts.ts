// Keyboard shortcuts, handled in main for every webContents of a window (UI, tabs,
// overlay), so they work the same everywhere. Cmd on macOS, Ctrl on Windows.
import type { Input } from 'electron';
import { IS_MAC } from './env.ts';
import { runCommand, type Command } from './commands.ts';
import type { BrowserWindowCtl } from './window.ts';

/** Returns the command for a key press, or null. Exported for tests. */
export function commandFor(input: Pick<Input, 'type' | 'key' | 'code' | 'control' | 'meta' | 'shift' | 'alt'>, mac = IS_MAC): Command | null {
  if (input.type !== 'keyDown') return null;
  const mod = mac ? input.meta : input.control;
  const key = input.key.length === 1 ? input.key.toLowerCase() : input.key;
  const { shift, alt } = input;

  // Developer tools and view-source are not part of TreeBrower: swallow their shortcuts.
  if (key === 'F12') return 'blocked';
  if (mod && alt && (key === 'i' || key === 'j' || key === 'u' || input.code === 'KeyI' || input.code === 'KeyJ')) return 'blocked';
  if (mod && shift && (input.code === 'KeyI' || input.code === 'KeyJ' && !mac || input.code === 'KeyC')) return 'blocked';
  if (mod && !shift && !alt && input.code === 'KeyU') return 'blocked';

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

/** Returns true if the key press was handled and must not reach the page. */
export function handleShortcut(win: BrowserWindowCtl, input: Input): boolean {
  const cmd = commandFor(input);
  if (!cmd) return false;
  if (input.isAutoRepeat && !['zoom-in', 'zoom-out', 'next-tab', 'prev-tab', 'find-next', 'find-prev', 'back', 'forward'].includes(cmd)) {
    return cmd !== 'escape';
  }
  return runCommand(win, cmd);
}
