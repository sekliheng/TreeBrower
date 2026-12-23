// Ad blocker preload for web pages. It runs in the sandboxed, context-isolated preload
// world of the top frame and exposes nothing to the page.
//  - Ghostery's cosmetic filtering: asks main for the CSS that hides empty ad spaces and
//    watches the DOM for new ad elements.
//  - User activation: tells main when the person really clicked or pressed a key (also
//    through a screen reader), so popups they open are allowed. Pages cannot fake these
//    events (isTrusted) and cannot reach this script.
// Main answers only a web tab's own main frame and checks every message.
import { ipcRenderer } from 'electron';
import '@ghostery/adblocker-electron-preload';

if (window === window.top) {
  let last = 0;
  const activated = (e: Event) => {
    if (!e.isTrusted) return;
    const now = Date.now();
    if (now - last < 500) return;
    last = now;
    ipcRenderer.send('treebrower/adblock-activation');
  };
  for (const type of ['click', 'keydown', 'pointerup', 'touchend']) {
    window.addEventListener(type, activated, { capture: true, passive: true });
  }
}
