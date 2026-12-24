// Keyboard shortcuts, handled in main for every webContents of a window (UI, tabs,
// overlay), so they work the same everywhere. Cmd on macOS, Ctrl on Windows.
import type { Input } from 'electron';
import { IS_MAC } from './env.ts';
import { runCommand } from './commands.ts';
import { commandFor as commandForKeys } from '../shared/shortcut-keys.ts';
import type { BrowserWindowCtl } from './window.ts';

/** The command for a key press on this platform, or null. */
export function commandFor(input: Input): ReturnType<typeof commandForKeys> {
  return commandForKeys(input, IS_MAC);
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
