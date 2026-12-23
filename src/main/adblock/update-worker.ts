// Runs in an Electron utility process during a filter update, so compiling the lists
// (a few hundred milliseconds of CPU and a burst of memory) never blocks or bloats the
// main process. It gets the downloaded list texts, builds and checks the engine, sends the
// serialized bytes back and exits.
import { buildEngine, loadAndCheck } from './lists.ts';

interface Job {
  lists: string[];
  resources: string | null;
  minNetworkFilters: number;
}

const port = (process as unknown as { parentPort: Electron.ParentPort }).parentPort;

port.once('message', (e: Electron.MessageEvent) => {
  try {
    const job = e.data as Job;
    if (!Array.isArray(job?.lists) || job.lists.some((l) => typeof l !== 'string')) throw new Error('bad job');
    const bytes = buildEngine(job.lists, typeof job.resources === 'string' ? job.resources : null);
    const { check } = loadAndCheck(bytes, Math.max(1, Number(job.minNetworkFilters) || 1));
    port.postMessage({ ok: true, bytes, check });
  } catch (err) {
    port.postMessage({ ok: false, error: String(err instanceof Error ? err.message : err) });
  }
});
