// Shared helpers for Electron integration tests.
exports.loaded = async (tb, tab, urlPart) => {
  await tb.waitFor(() => tab.wc && !tab.loading && (!urlPart || tab.url.includes(urlPart)), 20000);
};
exports.openLoaded = async (tb, w, url, activate = true) => {
  const t = w.openInNewTab(url, activate);
  await exports.loaded(tb, t, url.split('/').pop());
  return t;
};
exports.closeAllBut = (w, keep) => {
  for (const t of [...w.tabs]) if (t !== keep) w.closeTab(t);
};
