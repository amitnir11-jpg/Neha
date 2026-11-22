# Permanent Windows application launch requirements

Daksh Inventory Solution is delivered as a branded Windows EXE installer.

- The company-logo Desktop shortcut opens a regular browser tab in installed Edge or Chrome. This supersedes the earlier own-window requirement. Do not use app mode or a separate browser profile.
- Chrome and Edge can open the same HTTPS application directly. Desktop and browser access use one backend, one server identity, and the same PostgreSQL database and customer-data directory.
- Install persistently per Windows user, with Desktop and Start Menu shortcuts and an Apps & Features uninstall registration.
- Windows startup is optional and starts the server in the background. Closing the desktop window does not stop browser access.
- Preserve customer data, credentials, imported master data, dealer assignments, and audit history across restarts and upgrades. Uninstallation keeps customer data by default.
- Stage automatic updates from an explicitly configured HTTPS feed. Verify the installer hash and version before installation. Apply staged updates on a later launch only when the backend is stopped; never replace a running audit server automatically.
- Missing update hosting must be reported honestly. Do not claim hosted automatic delivery until a real feed is configured and published.
- After completing application changes intended for release, rebuild the versioned EXE, update the existing local Perfect Daksh installation when present, and verify its installed version and startup. The user has requested this as the ongoing release workflow. Preserve data and credentials; do not uninstall first. If the installation is absent or updating it is blocked, report that clearly and provide the installer.
- Each installer contains the full release. A successful upgrade keeps only its active payload under `%LOCALAPPDATA%\Perfect Daksh\releases`; superseded payload folders are removed without touching `%LOCALAPPDATA%\Perfect Daksh Data`. The release build publishes one current `Perfect-Daksh-Setup-<version>.exe` and removes older versioned setup EXEs.
- Deliver the same tested versioned installer for other PCs. Until a shared HTTPS update feed is configured, those PCs must run that installer under their existing Windows account. Editing source files does not change an already installed release. A loopback address such as `127.0.0.1` cannot distribute releases from the developer PC to other PCs.

The install directory is `%LOCALAPPDATA%\Perfect Daksh`; customer data is `%LOCALAPPDATA%\Perfect Daksh Data`. A stable launcher resolves `current-release.txt` into a completed release under `releases`. Browser mode and desktop mode always open `https://127.0.0.1:3444/` by default.

Update feed configuration lives in the customer-data directory as `updates.json`, with `enabled`, `feedUrl`, and `checkIntervalHours`. The HTTPS feed returns `{ "version": "2.0.69", "url": "https://your-update-host/Perfect-Daksh-Setup.exe", "sha256": "64 lowercase hex characters" }`. Use the same trusted HTTPS origin for the feed and installer; redirects are rejected. Updates are downloaded in the background, verified, and staged for the next server-stopped launch. Offline or invalid feeds retain the installed version.
