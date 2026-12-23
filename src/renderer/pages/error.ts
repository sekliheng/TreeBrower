// Error page shown above a tab whose page failed to load, crashed, or has a bad certificate.
import { tb, el, icon, iconButton } from './common.ts';

interface ErrorInfo {
  kind: 'network' | 'cert' | 'crash' | 'blocked';
  code: number;
  description: string;
  url: string;
  canGoBack: boolean;
}

const root = document.getElementById('root')!;
root.className = 'err';

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function render(info: ErrorInfo | null): void {
  if (!info) return;
  const host = hostOf(info.url);
  const big = icon('warning', 'big');
  const h1 = el('h1');
  const parts: HTMLElement[] = [];
  const actions = el('div', 'actions');
  const back = iconButton('back', 'Go back', 'btn primary');
  back.addEventListener('click', () => tb.send('error:back'));
  const retry = iconButton('reload', 'Try again');
  retry.addEventListener('click', () => tb.send('error:retry'));

  switch (info.kind) {
    case 'cert': {
      h1.textContent = 'Your connection is not private';
      const p = el('p');
      p.append(document.createTextNode('TreeBrower did not load '), el('strong', '', host), document.createTextNode(' because its security certificate is not valid. Someone may be trying to read or change what you send to this site, such as passwords or card details.'));
      parts.push(p, el('p', '', 'Check the address, or try again later. If you reached this page from a link, go back.'));
      if (info.canGoBack) actions.append(back);
      actions.append(retry);
      break;
    }
    case 'crash':
      h1.textContent = 'This page crashed';
      parts.push(el('p', '', 'Something went wrong while showing this page. Reloading usually fixes it.'));
      retry.querySelector('span')!.textContent = 'Reload';
      retry.className = 'btn primary';
      actions.append(retry);
      break;
    case 'blocked':
      h1.textContent = 'This page is blocked';
      parts.push(el('p', '', 'TreeBrower does not open this kind of address.'));
      if (info.canGoBack) actions.append(back);
      break;
    default:
      h1.textContent = 'This site can’t be reached';
      parts.push(el('p', '', `TreeBrower could not open ${host}. Check your connection and the address, then try again.`));
      retry.className = 'btn primary';
      actions.append(retry);
      if (info.canGoBack) {
        back.className = 'btn';
        actions.append(back);
      }
  }
  const code = el('code', '', `${info.description || 'ERROR'} (${info.code})`);
  document.title = h1.textContent ?? 'Error';
  root.replaceChildren(big, h1, ...parts, code, actions);
}

async function load(): Promise<void> {
  render(await tb.invoke<ErrorInfo | null>('error:info'));
}
tb.on('error:update', () => void load());
void load();
