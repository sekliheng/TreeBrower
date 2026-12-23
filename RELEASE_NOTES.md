TreeBrower: a small, fast and secure Chromium browser for macOS and Windows.

**New in 1.1.0: built-in ad and tracker blocker**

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
