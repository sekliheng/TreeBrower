// Saves open windows and tabs so they reopen after quit or crash. Writes are debounced
// and atomic (temp file then rename), so a crash never leaves a half-written file.
import { readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseSession, serializeSession, type SavedWindow, type SessionFile } from '../shared/session.ts';

export class SessionStore {
  private readonly file: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private collect: () => SavedWindow[] | null = () => null;
  private lastWritten = '';
  private readonly delayMs: number;

  constructor(dir: string, delayMs = 1000) {
    this.file = join(dir, 'session.json');
    this.delayMs = delayMs;
  }

  /** Function that returns the windows to save, or null to keep the file as it is. */
  setCollector(fn: () => SavedWindow[] | null): void {
    this.collect = fn;
  }

  load(): SessionFile | null {
    try {
      return parseSession(readFileSync(this.file, 'utf8'));
    } catch {
      return null;
    }
  }

  schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.saveNow();
    }, this.delayMs);
    this.timer.unref?.();
  }

  saveNow(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const windows = this.collect();
    if (windows === null) return;
    this.write(windows);
  }

  write(windows: SavedWindow[]): void {
    const text = serializeSession(windows);
    // savedAt changes every time; compare without it to skip identical writes.
    const key = text.replace(/"savedAt":\d+,/, '');
    if (key === this.lastWritten) return;
    const tmp = `${this.file}.tmp`;
    try {
      writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.file);
      this.lastWritten = key;
    } catch (e) {
      console.error('[session] save failed', e);
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* nothing to clean up */
      }
    }
  }

  get path(): string {
    return this.file;
  }
}
