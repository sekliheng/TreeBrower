// "Check for updates": state, schedule and install. Small and always loaded; the network
// and verification code (runtime.ts, built as dist/main/app-update.js) is loaded on the
// first check.
//
// A check never downloads anything. The installer is downloaded only when the user clicks
// "Download update", verified against GitHub's SHA-256 digest, and opened only when the
// user clicks the install button. Quiet daily checks never show errors.
import { app, session, shell, type Session } from 'electron';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { APP_UPDATE_MODULE, APP_UPDATE_SESSION_PARTITION } from '../env.ts';
import {
  GITHUB_POLICY, LATEST_API_URL, RELEASES_PAGE_URL, UpdateError, mockPolicy,
  type Choice, type SystemInfo, type UpdateErrorKind,
} from '../../shared/update.ts';
import type { UpdateInfo, UpdateInstallResult, UpdateProblem, UpdateStatus } from '../../shared/types.ts';
import type * as Runtime from './runtime.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 4 * 60 * 1000;
const RECHECK_MS = 60 * 60 * 1000;
const NOTIFY_MS = 250;

export interface UpdateHost {
  current: string;
  userData: string;
  autoCheck(): boolean;
  /** Normal downloads still running (they stop when TreeBrower quits). */
  runningDownloads(): number;
  /** Something the menu dot depends on changed. */
  badgeChanged(): void;
  /** The Settings page should show the new state. */
  infoChanged(): void;
  /** Writes the open windows and tabs to the session file. */
  saveSession(): void;
}

/** What install does to the outside world; tests replace these. */
export interface InstallActions {
  open(path: string): Promise<string>;
  quit(): void;
}

/**
 * The kind of an update error. The runtime is a separate bundle with its own copy of
 * UpdateError, so errors are recognised by their kind, not by instanceof.
 */
function kindOf(e: unknown): UpdateErrorKind | null {
  const k = (e as { kind?: unknown } | null)?.kind;
  return typeof k === 'string' && ['offline', 'rate-limit', 'bad-response', 'no-installer', 'download', 'verify', 'install', 'cancelled'].includes(k)
    ? (k as UpdateErrorKind)
    : null;
}

/** Test-only overrides, honoured only in an unpackaged development run. */
function devOverride(name: string): string | undefined {
  return app.isPackaged ? undefined : process.env[name] || undefined;
}

export class UpdateController {
  private status: UpdateStatus = 'idle';
  private lastCheck = 0;
  private choice: Choice | null = null;
  private latest: UpdateInfo['latest'] = null;
  private progress: UpdateInfo['progress'] = null;
  private error: UpdateInfo['error'] = null;
  private dismissed = false;
  private file: string | null = null;
  private abort: AbortController | null = null;
  private running: Promise<void> | null = null;
  private stateLoaded: Promise<void> | null = null;
  private cleaned: Promise<void> | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBadge: string | null = null;
  private ses: Session | null = null;
  private rt: typeof Runtime | null = null;
  private readonly host: UpdateHost;
  private readonly dir: string;
  private readonly statePath: string;
  actions: InstallActions = {
    open: (p) => shell.openPath(p),
    quit: () => app.quit(),
  };

  constructor(host: UpdateHost) {
    this.host = host;
    this.dir = join(host.userData, 'updates');
    this.statePath = join(host.userData, 'update-check.json');
  }

  /** Deletes old update files, and schedules the quiet daily check. Loads no update code. */
  start(): void {
    this.cleanup();
    const first = Number(devOverride('TB_UPDATE_CHECK_DELAY_MS')) || FIRST_CHECK_MS;
    const t1 = setTimeout(() => void this.quietCheck(), first);
    const t2 = setInterval(() => void this.quietCheck(), RECHECK_MS);
    t1.unref?.();
    t2.unref?.();
    this.timers.push(t1, t2);
  }

  stop(): void {
    for (const t of this.timers.splice(0)) clearTimeout(t);
    this.abort?.abort();
  }

  /** Files from an earlier run: installers that were opened or never used, and partial downloads. */
  private cleanup(): Promise<void> {
    this.cleaned ??= rm(this.dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {
      // A file still in use (an installer that is still open) is removed next time.
    });
    return this.cleaned;
  }

  private loadState(): Promise<void> {
    this.stateLoaded ??= readFile(this.statePath, 'utf8')
      .then((t) => {
        const s = JSON.parse(t) as { lastCheck?: unknown };
        if (typeof s.lastCheck === 'number' && s.lastCheck <= Date.now()) this.lastCheck = Math.max(this.lastCheck, s.lastCheck);
      })
      .catch(() => {});
    return this.stateLoaded;
  }

  get info(): UpdateInfo {
    return {
      status: this.status,
      current: this.host.current,
      lastCheck: this.lastCheck,
      latest: this.latest,
      progress: this.progress,
      error: this.error,
      platform: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'other',
      dismissed: this.dismissed,
      releasesUrl: RELEASES_PAGE_URL,
    };
  }

  /** The version for the menu dot, or null. */
  get badge(): string | null {
    const shows = this.status === 'available' || this.status === 'downloading' || this.status === 'ready';
    return shows && !this.dismissed && this.latest ? this.latest.version : null;
  }

  private changed(now = false): void {
    const badge = this.badge;
    if (badge !== this.lastBadge) {
      this.lastBadge = badge;
      this.host.badgeChanged();
    }
    if (now) {
      if (this.notifyTimer) clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
      this.host.infoChanged();
      return;
    }
    // Progress is sent at most 4 times a second.
    this.notifyTimer ??= setTimeout(() => {
      this.notifyTimer = null;
      this.host.infoChanged();
    }, NOTIFY_MS);
  }

  private runtime(): typeof Runtime {
    // A separate bundle, required on first use only (see scripts/build.mjs).
    this.rt ??= require(APP_UPDATE_MODULE) as typeof Runtime;
    return this.rt;
  }

  private session(): Session {
    if (!this.ses) {
      const ses = session.fromPartition(APP_UPDATE_SESSION_PARTITION, { cache: false });
      ses.setUserAgent('TreeBrower');
      ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
      ses.setPermissionCheckHandler(() => false);
      ses.on('will-download', (e) => e.preventDefault());
      this.ses = ses;
    }
    return this.ses;
  }

  private config(): Runtime.RuntimeConfig {
    const mock = devOverride('TB_UPDATE_ASSET_ORIGIN');
    return {
      session: this.session(),
      apiUrl: devOverride('TB_UPDATE_API_URL') ?? LATEST_API_URL,
      policy: mock ? mockPolicy(mock) : GITHUB_POLICY,
      current: this.host.current,
      system: { platform: process.platform, arch: process.arch, translated: app.runningUnderARM64Translation } satisfies SystemInfo,
    };
  }

  private setError(e: unknown, retry: 'check' | 'download' | 'install'): void {
    const kind: UpdateErrorKind = kindOf(e) ?? 'download';
    const message = e instanceof Error ? e.message : String(e);
    this.error = { kind: kind === 'cancelled' ? 'download' : (kind as UpdateProblem), message, retry };
    this.status = 'error';
  }

  /** Once a day, a few minutes after startup, when the setting is on. Shows no errors. */
  async quietCheck(): Promise<void> {
    if (!this.host.autoCheck()) return;
    await this.loadState();
    if (Date.now() - this.lastCheck < DAY_MS) return;
    await this.check(true);
  }

  /** A check started by the user (quiet = false) or by the daily timer. */
  check(quiet: boolean): Promise<void> {
    if (this.running) return this.running;
    // A download in progress or a verified installer is kept; checking again changes nothing.
    if (this.status === 'downloading' || this.status === 'ready') return Promise.resolve();
    this.running = this.runCheck(quiet).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async runCheck(quiet: boolean): Promise<void> {
    const before = this.status;
    if (!quiet) {
      this.status = 'checking';
      this.error = null;
      this.changed(true);
    }
    try {
      await this.loadState();
      const r = await this.runtime().checkLatest(this.config());
      this.lastCheck = Date.now();
      await this.saveState();
      if (r.offer) {
        const isNew = this.latest?.version !== r.release.version;
        this.choice = r.offer;
        this.latest = { version: r.release.version, notes: r.release.notes, published: r.release.published, installer: r.offer.asset.name, size: r.offer.asset.size };
        if (isNew || !quiet) this.dismissed = false;
        this.status = 'available';
      } else {
        this.choice = null;
        this.latest = null;
        this.status = 'up-to-date';
      }
      this.error = null;
    } catch (e) {
      if (quiet) {
        // Quiet checks show nothing when they fail; the next one tries again.
        this.status = before === 'checking' ? 'idle' : before;
        return;
      }
      this.latest = null;
      this.choice = null;
      this.setError(e, 'check');
    } finally {
      this.changed(true);
    }
  }

  private async saveState(): Promise<void> {
    const tmp = `${this.statePath}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify({ lastCheck: this.lastCheck }), { mode: 0o600 });
      await rename(tmp, this.statePath);
    } catch {
      /* the next check runs a day later at most */
    }
  }

  /** Downloads the installer found by the last check. The page never supplies a URL or path. */
  async download(): Promise<void> {
    const choice = this.choice;
    if (!choice || this.running || (this.status !== 'available' && !(this.status === 'error' && this.error?.retry === 'download'))) return;
    const abort = new AbortController();
    this.abort = abort;
    this.status = 'downloading';
    this.error = null;
    this.progress = { received: 0, total: choice.asset.size };
    this.changed(true);
    const run = (async () => {
      try {
        await this.cleanup();
        await mkdir(this.dir, { recursive: true });
        this.file = await this.runtime().downloadInstaller(this.config(), choice, this.dir, (p) => {
          this.progress = p;
          this.changed();
        }, abort.signal);
        this.status = 'ready';
      } catch (e) {
        this.file = null;
        if (kindOf(e) === 'cancelled') this.status = 'available';
        else this.setError(e, 'download');
      } finally {
        this.abort = null;
        this.progress = this.status === 'ready' ? this.progress : null;
        this.changed(true);
      }
    })();
    this.running = run.finally(() => {
      this.running = null;
    });
    await this.running;
  }

  cancel(): void {
    this.abort?.abort();
  }

  /** "Later": hides the menu dot for this version. */
  later(): void {
    if (!this.latest) return;
    this.dismissed = true;
    this.changed(true);
  }

  /** "Try again" after an error: repeats the step that failed. */
  retry(): Promise<void> {
    const step = this.error?.retry;
    if (this.status !== 'error') return Promise.resolve();
    if (step === 'download' && this.choice) return this.download();
    if (step === 'install' && this.file) {
      this.status = 'ready';
      this.error = null;
      this.changed(true);
      return Promise.resolve();
    }
    this.status = 'idle';
    return this.check(false);
  }

  /**
   * Opens the verified installer. Nothing happens while normal downloads are running unless
   * confirmed. Windows: saves the session, starts the installer and quits. macOS: opens the
   * disk image; the user replaces the app in Applications (ad-hoc builds cannot self-update).
   */
  async install(confirmed: boolean): Promise<UpdateInstallResult> {
    const file = this.file;
    const choice = this.choice;
    if (this.status !== 'ready' || !file || !choice) return { info: this.info, runningDownloads: 0 };
    const running = this.host.runningDownloads();
    if (running > 0 && !confirmed) return { info: this.info, runningDownloads: running };
    try {
      await this.runtime().verifyFile(file, choice.asset.size, choice.sha256);
    } catch (e) {
      this.file = null;
      this.setError(e, 'download');
      this.changed(true);
      return { info: this.info, runningDownloads: 0 };
    }
    if (process.platform === 'win32') this.host.saveSession();
    const err = await this.actions.open(file);
    if (err) {
      this.setError(new UpdateError('install', `The installer could not be opened: ${err}`), 'install');
      this.changed(true);
      return { info: this.info, runningDownloads: 0 };
    }
    if (process.platform === 'win32') {
      // The installer closes TreeBrower's files; quitting saves the session again.
      setTimeout(() => this.actions.quit(), 300);
    }
    return { info: this.info, runningDownloads: 0 };
  }

  /** For tests: the verified installer's path. */
  get downloadedFile(): string | null {
    return this.file;
  }
}
