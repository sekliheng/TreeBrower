// App settings with defaults and validation. Stored in SQLite.
import { EventEmitter } from 'node:events';
import type { SettingsStore } from './db/stores.ts';
import type { Settings } from '../shared/types.ts';
import { SEARCH_ENGINES, NEW_TAB_URL } from '../shared/url.ts';
import { v, webUrl, type Validator } from '../shared/validate.ts';

/** "HH:MM" on a 24-hour clock. */
const clockTime: Validator<string> = (x, p = 'time') => {
  const t = v.str(5, 5)(x, p);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new Error(`${p}: not a time`);
  return t;
};

export const SLEEP_CHOICES = [0, 5, 10, 15, 30, 60, 120] as const;

const validators: { [K in keyof Settings]: Validator<Settings[K]> } = {
  searchEngine: v.oneOf(SEARCH_ENGINES.map((e) => e.id) as [string, ...string[]]),
  homepage: (x, p) => {
    const s = v.str(8192)(x, p).trim();
    return s === '' ? NEW_TAB_URL : webUrl(s, p);
  },
  theme: v.oneOf(['system', 'light', 'dark'] as const),
  // Only main can set this, from a native folder picker; renderers cannot send a path.
  downloadDir: v.str(4096, 1),
  sleepMinutes: (x, p) => {
    const n = v.int(0, 1440)(x, p);
    if (!(SLEEP_CHOICES as readonly number[]).includes(n)) throw new Error(`${p}: not a choice`);
    return n;
  },
  showBookmarksBar: v.bool(),
  adblockEnabled: v.bool(),
  adblockMode: v.oneOf(['ads', 'ads-trackers'] as const),
  autoCheckUpdates: v.bool(),
  showTabMemory: v.bool(),
  downloadsMaxActive: v.int(1, 10),
  downloadSpeedLimit: v.int(0, 10_000_000),
  downloadScheduleEnabled: v.bool(),
  downloadScheduleStart: clockTime,
  downloadScheduleStop: clockTime,
  lastDownloadsTab: v.oneOf(['manager', 'torrents'] as const),
  showVideoButton: v.bool(),
  torrentMaxActive: v.int(1, 10),
  torrentDownloadLimit: v.int(0, 10_000_000),
  torrentUploadLimit: v.int(0, 10_000_000),
  torrentSeedMode: v.oneOf(['ratio', 'finished', 'forever'] as const),
  torrentSeedRatio: v.int(10, 10_000),
  torrentUpnp: v.bool(),
  torrentNoticeSeen: v.bool(),
};

export class SettingsManager extends EventEmitter<{ change: [key: keyof Settings, settings: Settings] }> {
  private values: Settings;
  private readonly store: SettingsStore;

  constructor(store: SettingsStore, defaults: Settings) {
    super();
    this.store = store;
    this.values = { ...defaults };
    const saved = store.getAll();
    for (const key of Object.keys(validators) as (keyof Settings)[]) {
      if (!(key in saved)) continue;
      try {
        (this.values as unknown as Record<string, unknown>)[key] = validators[key](saved[key], key);
      } catch {
        /* keep the default */
      }
    }
  }

  get all(): Readonly<Settings> {
    return this.values;
  }

  get<K extends keyof Settings>(key: K): Settings[K] {
    return this.values[key];
  }

  /** Validates, saves and announces a change. Throws on invalid input. */
  set<K extends keyof Settings>(key: K, value: unknown): void {
    if (!(key in validators)) throw new Error('Unknown setting');
    const checked = validators[key](value, key) as Settings[K];
    if (this.values[key] === checked) return;
    this.values = { ...this.values, [key]: checked };
    this.store.set(key, checked);
    this.emit('change', key, this.values);
  }
}

export const SETTING_KEYS = Object.keys(validators) as (keyof Settings)[];
