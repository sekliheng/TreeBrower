TreeBrower: a small, fast and secure Chromium browser for macOS and Windows.

**New in 1.3.0**

- **YouTube works with the ad blocker on.** Search, videos, Shorts, live streams, seeking, quality changes and fullscreen all work again. The blocker's page scripts declared the same helper names at the top level and broke each other, which stopped YouTube's own scripts. Each one now runs in its own scope, as uBlock Origin runs them.
- **Inspect and View Page Source.** Right-click a page, or use the menu: **Inspect** opens Chromium DevTools at the element you clicked (F12, Cmd+Option+I on macOS, Ctrl+Shift+I on Windows), and **View Page Source** opens the source in a new tab next to the page (Cmd+Option+U on macOS, Ctrl+U on Windows). Available for websites only, and only when you ask for them: pages can't open them. DevTools use no memory until you open them.
- **Downloads:** speed and time left; **Retry** for failed or cancelled downloads; resume after a lost connection, and after TreeBrower restarts, when the website supports it (otherwise the download starts over and the list says so). Clear messages for a full disk or a missing folder. TreeBrower asks before quitting while a download runs.
- **Google is the default search engine** for new installs, and for everyone who never chose one. If you picked a search engine yourself, it stays. The others are still in Settings.
- **Memory on tabs.** Each tab shows how much memory it uses, and the tooltip always has the number. Sleeping tabs say "Sleeping to save memory". Settings → Memory has a switch, and shows TreeBrower's total.

**In 1.2.0: Check for updates**

- Settings → About TreeBrower and the menu check this repository's GitHub releases. A quiet daily check shows a small red dot on the menu button when a new version exists. Downloads are verified against GitHub's SHA-256 checksum before they open.

**In 1.1.0: built-in ad and tracker blocker**

- On by default, with a shield button for each site and settings for the mode and allowed sites. The filter lists are EasyList, EasyPrivacy and uBlock Origin's lists, used with Ghostery's adblocker engine. Licenses are listed in the README and in `THIRD-PARTY-NOTICES.txt` inside the app.

**Downloads**

- `TreeBrower-*-mac-arm64.dmg`: macOS on Apple Silicon
- `TreeBrower-*-mac-x64.dmg`: macOS on Intel
- `TreeBrower-*-win-x64.exe`: Windows 10/11 installer

**These builds are not code signed** (no Apple Developer ID, no Windows code-signing certificate), so your system warns on first launch:

- **macOS:** after the first launch attempt, open *System Settings → Privacy & Security* and click **Open Anyway**.
- **Windows:** on the SmartScreen prompt, choose **More info → Run anyway**.

`bench-mac.json` and `bench-win.json` hold benchmark results measured on the GitHub Actions runners that built this release. See BENCHMARKS.md in the repository for details.
