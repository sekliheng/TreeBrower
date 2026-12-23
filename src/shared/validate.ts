// Tiny input validators for IPC payloads. Every handler in main checks its input with
// these before use; anything unexpected throws and the message is dropped.

export class InvalidInput extends Error {}

export type Validator<T> = (v: unknown, path?: string) => T;

export const v = {
  str(max = 4096, min = 0): Validator<string> {
    return (x, p = 'value') => {
      if (typeof x !== 'string' || x.length > max || x.length < min) throw new InvalidInput(`${p}: bad string`);
      return x;
    };
  },
  int(min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): Validator<number> {
    return (x, p = 'value') => {
      if (typeof x !== 'number' || !Number.isInteger(x) || x < min || x > max) throw new InvalidInput(`${p}: bad int`);
      return x;
    };
  },
  num(min = -Infinity, max = Infinity): Validator<number> {
    return (x, p = 'value') => {
      if (typeof x !== 'number' || !Number.isFinite(x) || x < min || x > max) throw new InvalidInput(`${p}: bad number`);
      return x;
    };
  },
  bool(): Validator<boolean> {
    return (x, p = 'value') => {
      if (typeof x !== 'boolean') throw new InvalidInput(`${p}: bad boolean`);
      return x;
    };
  },
  oneOf<const T extends readonly string[]>(values: T): Validator<T[number]> {
    return (x, p = 'value') => {
      if (typeof x !== 'string' || !values.includes(x)) throw new InvalidInput(`${p}: not allowed`);
      return x as T[number];
    };
  },
  optional<T>(inner: Validator<T>): Validator<T | undefined> {
    return (x, p) => (x === undefined || x === null ? undefined : inner(x, p));
  },
  array<T>(inner: Validator<T>, maxLen = 100): Validator<T[]> {
    return (x, p = 'value') => {
      if (!Array.isArray(x) || x.length > maxLen) throw new InvalidInput(`${p}: bad array`);
      return x.map((item, i) => inner(item, `${p}[${i}]`));
    };
  },
  obj<S extends Record<string, Validator<unknown>>>(shape: S): Validator<{ [K in keyof S]: ReturnType<S[K]> }> {
    return (x, p = 'value') => {
      if (!x || typeof x !== 'object' || Array.isArray(x)) throw new InvalidInput(`${p}: bad object`);
      const src = x as Record<string, unknown>;
      for (const k of Object.keys(src)) if (!(k in shape)) throw new InvalidInput(`${p}.${k}: unexpected`);
      const out: Record<string, unknown> = {};
      for (const [k, check] of Object.entries(shape)) out[k] = check(src[k], `${p}.${k}`);
      return out as { [K in keyof S]: ReturnType<S[K]> };
    };
  },
  none(): Validator<undefined> {
    return (x, p = 'value') => {
      if (x !== undefined && x !== null) throw new InvalidInput(`${p}: expected nothing`);
      return undefined;
    };
  },
};

/** A URL the browser may navigate to from an internal page (bookmarks, history). */
export const webUrl: Validator<string> = (x, p = 'url') => {
  const s = v.str(8192, 1)(x, p);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new InvalidInput(`${p}: not a URL`);
  }
  if (!['http:', 'https:', 'file:', 'treebrower:'].includes(u.protocol)) throw new InvalidInput(`${p}: scheme`);
  return u.href;
};
