// Utility process for file work that would otherwise block the main process: the SHA-256
// of a finished download. It reads the file in a stream and exits when done.
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';

interface Port {
  on(event: 'message', fn: (e: { data: unknown }) => void): void;
  postMessage(m: unknown): void;
}
const port = (process as unknown as { parentPort: Port }).parentPort;

port.on('message', (e) => {
  const m = e.data as { type?: unknown; path?: unknown };
  if (m?.type !== 'sha256' || typeof m.path !== 'string') {
    port.postMessage({ error: 'bad request' });
    return;
  }
  const h = createHash('sha256');
  createReadStream(m.path, { highWaterMark: 1024 * 1024 })
    .on('data', (d) => h.update(d))
    .on('end', () => port.postMessage({ sha256: h.digest('hex') }))
    .on('error', (err) => port.postMessage({ error: String((err as NodeJS.ErrnoException).code || err) }));
});
