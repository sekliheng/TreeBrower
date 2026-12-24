TreeBrower: a small, fast and secure Chromium browser for macOS and Windows.

**New in 1.2.0: Check for updates**

- **Settings → About TreeBrower** shows your version and a **Check for updates** button. **Check for Updates…** in the menu does the same.
- **Quiet daily check:** once a day, a few minutes after startup. When a new version exists, the menu button shows a small red dot labelled **Update**, and nothing pops up. Turn it off with *Check automatically*.
- **You decide:** the release notes appear as plain text, and nothing is downloaded until you click **Download update**.
- **Verified downloads:** the installer for your computer comes only from this repository's GitHub releases, and must match the size and SHA-256 checksum GitHub publishes. A file that doesn't match is deleted and never opened.
- **Windows:** **Restart and install** saves your tabs, runs the installer, and your tabs come back afterwards.
- **macOS:** **Open installer** opens the disk image. Quit TreeBrower and drag the new version into Applications.
- **Clear errors** for being offline, GitHub's rate limit, a missing installer, and failed downloads or verification, with **Try again** and a link to the releases page.

No user data is sent, and the app contains no GitHub token.

**In 1.1.0: built-in ad and tracker blocker**

- On by default. It blocks ad and tracker scripts, frames, images and requests, hides empty ad spaces, and blocks ad popups. Login and payment popups opened by a click still work.
- **Shield button** in the toolbar: shows how many items were blocked on the page and has a switch to turn blocking off for the site (including its subdomains).
- **Settings → Ad blocker:** turn it on or off, choose "Ads only" or "Ads and trackers", manage allowed sites, and update the filter lists.
- **Works offline from the first launch:** the filter lists are built in. They update in the background at most once a day, over HTTPS, with no user data sent.
- **Private windows** are protected too. Sites you allow in a private window are forgotten when it closes.

The filter lists are EasyList, EasyPrivacy and uBlock Origin's lists, used with Ghostery's adblocker engine. Licenses are listed in the README and in `THIRD-PARTY-NOTICES.txt` inside the app.

**Downloads**

- `TreeBrower-*-mac-arm64.dmg`: macOS on Apple Silicon
- `TreeBrower-*-mac-x64.dmg`: macOS on Intel
- `TreeBrower-*-win-x64.exe`: Windows 10/11 installer

These builds are not signed with an Apple Developer ID or a Windows code-signing certificate.

- **macOS:** after the first launch attempt, open *System Settings → Privacy & Security* and click **Open Anyway**.
- **Windows:** on the SmartScreen prompt, choose **More info → Run anyway**.

`bench-mac.json` and `bench-win.json` hold benchmark results measured on the GitHub Actions runners that built this release. See BENCHMARKS.md in the repository for details.
