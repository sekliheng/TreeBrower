// The one place that registers webRequest listeners on a website session. Electron keeps
// only one listener per event, so every feature that needs one adds a handler here and
// they run in order; the first handler that cancels or changes the request decides.
import type { Session } from 'electron';

type Maybe<T> = T | Promise<T>;

export interface RequestHandlers {
  beforeRequest?: (d: Electron.OnBeforeRequestListenerDetails) => Maybe<Electron.CallbackResponse>;
  headersReceived?: (d: Electron.OnHeadersReceivedListenerDetails) => Maybe<Electron.HeadersReceivedResponse>;
  /**
   * Sees every response, before the handlers that may change it, and never changes it.
   * Must be quick and synchronous.
   */
  observeHeaders?: (d: Electron.OnHeadersReceivedListenerDetails) => void;
}

const WEB_URLS = ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'];
const pipelines = new WeakMap<Session, RequestHandlers[]>();

function decided(r: Electron.CallbackResponse | Electron.HeadersReceivedResponse): boolean {
  return Object.keys(r).length > 0;
}

async function runChain<D, R extends object>(
  handlers: RequestHandlers[], pick: (h: RequestHandlers) => ((d: D) => Maybe<R>) | undefined, d: D,
): Promise<R> {
  for (const h of handlers) {
    const fn = pick(h);
    if (!fn) continue;
    const r = await fn(d);
    if (decided(r as Electron.CallbackResponse)) return r;
  }
  return {} as R;
}

/** Synchronous fast path: most requests pass every handler without waiting. */
function run<D, R extends object>(
  handlers: RequestHandlers[], pick: (h: RequestHandlers) => ((d: D) => Maybe<R>) | undefined, d: D, cb: (r: R) => void,
): void {
  for (let i = 0; i < handlers.length; i++) {
    const fn = pick(handlers[i]!);
    if (!fn) continue;
    let r: Maybe<R>;
    try {
      r = fn(d);
    } catch (e) {
      console.error('[webRequest] handler failed', e);
      continue;
    }
    if (r instanceof Promise) {
      const rest = handlers.slice(i + 1);
      r.then((res) => (decided(res as Electron.CallbackResponse) ? res : runChain(rest, pick, d)))
        .then(cb, (e) => {
          console.error('[webRequest] handler failed', e);
          cb({} as R);
        });
      return;
    }
    if (decided(r as Electron.CallbackResponse)) return cb(r);
  }
  cb({} as R);
}

/** Adds handlers to a session's request pipeline, registering the listeners once. */
export function addRequestHandlers(ses: Session, handlers: RequestHandlers): void {
  let list = pipelines.get(ses);
  if (!list) {
    list = [];
    pipelines.set(ses, list);
    const l = list;
    ses.webRequest.onBeforeRequest({ urls: WEB_URLS }, (d, cb) => run(l, (h) => h.beforeRequest, d, cb));
    ses.webRequest.onHeadersReceived({ urls: WEB_URLS }, (d, cb) => {
      for (const h of l) {
        if (!h.observeHeaders) continue;
        try {
          h.observeHeaders(d);
        } catch (e) {
          console.error('[webRequest] observer failed', e);
        }
      }
      run(l, (h) => h.headersReceived, d, cb);
    });
  }
  list.push(handlers);
}
