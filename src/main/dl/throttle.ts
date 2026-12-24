// Speed limits: token buckets. A download's bytes pass its own bucket and the global one;
// a reader waits as long as the slower of the two asks.

export class TokenBucket {
  /** Bytes per second; 0 means no limit. */
  private rate = 0;
  private tokens = 0;
  private last = 0;
  private readonly now: () => number;

  constructor(rate = 0, now: () => number = () => performance.now()) {
    this.now = now;
    this.setRate(rate);
  }

  get limit(): number {
    return this.rate;
  }

  setRate(bytesPerSecond: number): void {
    this.rate = Math.max(0, Math.floor(bytesPerSecond));
    this.last = this.now();
    // At most a quarter second of burst, so a limit takes effect at once.
    this.tokens = Math.min(this.tokens, this.rate / 4);
  }

  private refill(): void {
    const t = this.now();
    this.tokens = Math.min(this.rate / 4 || Infinity, this.tokens + ((t - this.last) / 1000) * this.rate);
    this.last = t;
  }

  /** Takes `n` bytes; returns how many ms the caller should wait before reading more. */
  take(n: number): number {
    if (this.rate === 0) return 0;
    this.refill();
    this.tokens -= n;
    return this.tokens >= 0 ? 0 : Math.ceil((-this.tokens / this.rate) * 1000);
  }

  /** How long until `n` more bytes would be allowed, without taking them. */
  waitFor(n = 1): number {
    if (this.rate === 0) return 0;
    this.refill();
    return this.tokens >= n ? 0 : Math.ceil(((n - this.tokens) / this.rate) * 1000);
  }
}

/** Bytes per second over a sliding window, for speed and time left. */
export class SpeedMeter {
  private readonly samples: { t: number; bytes: number }[] = [];
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(windowMs = 3000, now: () => number = () => performance.now()) {
    this.windowMs = windowMs;
    this.now = now;
  }

  add(bytes: number): void {
    const t = this.now();
    const last = this.samples[this.samples.length - 1];
    if (last && t - last.t < 100) last.bytes += bytes;
    else this.samples.push({ t, bytes });
    this.trim(t);
  }

  private trim(t: number): void {
    while (this.samples.length > 0 && t - this.samples[0]!.t > this.windowMs) this.samples.shift();
  }

  /** Average over the window (or since the first sample, if that is more recent). */
  get bytesPerSecond(): number {
    const t = this.now();
    this.trim(t);
    if (this.samples.length === 0) return 0;
    let sum = 0;
    for (const s of this.samples) sum += s.bytes;
    const span = Math.max(500, t - this.samples[0]!.t);
    return (sum / span) * 1000;
  }

  reset(): void {
    this.samples.length = 0;
  }
}
