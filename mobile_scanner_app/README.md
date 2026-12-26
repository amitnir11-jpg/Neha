# Daksh Mobile Scanner

The Flutter scanner source builds two environment-locked Android apps. They use separate package IDs, Android app storage, sessions, SQLite queues and background work while sharing one codebase.

| Flavor | App name | Package ID | Server |
| --- | --- | --- | --- |
| `production` | Daksh Inventory | `com.daksh.inventory.scanner` | `https://dakshinventory.up.railway.app` |
| `staging` | Daksh Testing | `com.daksh.inventory.scanner.testing` | `https://neha-testing-testing.up.railway.app` |

## Offline Flow

- The app auto-discovers the Daksh PC server when the phone joins the same WiFi/hotspot network. When the phone itself hosts the hotspot, a QR-paired PC address receives one short local connection attempt before the app asks for a secure remote URL.
- The local server is discovered as `daksh.local` using mDNS, with the existing UDP and subnet probes as fallbacks.
- Scan the temporary web portal pairing QR or enter a custom API URL only when automatic discovery cannot find the server.
- Login with a registered portal user password or PIN.
- Select/verify dealer code before scanning.
- Scan QR/barcodes continuously with camera debounce.
- Enter a bin and press Done to save it for that dealer and start continuous scanning; the saved bin is restored and revalidated on the next launch.
- Play a clear two-tone confirmation beep after each scan is safely written to the phone, then sync online scans immediately.
- Store scans locally in SQLite when offline.
- Sync immediately when online, retry pending records in the foreground, and retry with WorkManager.

The Android app can use the phone camera with the local HTTP server. Browser-based mobile web scanning still needs HTTPS for camera access on Android Chrome.

## Build and publish both environment APKs

```powershell
powershell.exe -ExecutionPolicy Bypass -File .\build-flavored-apks.ps1
```

The script verifies both package IDs, version metadata and the signing certificate against the currently served Production APK before publishing:

- `../public/downloads/apk/production/Daksh_Inventory_Production.apk`
- `../public/downloads/apk/testing/Daksh_Inventory_Testing.apk`

Both are ARM64 release APKs. Railway serves only the artifact matching its `APP_ENV`; guessed static APK paths are blocked. The production flavor retains the existing production package ID and signing certificate so it can upgrade the currently distributed APK.
