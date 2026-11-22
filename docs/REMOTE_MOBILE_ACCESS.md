# Mobile-data access

`daksh.local` and addresses such as `10.x.x.x` or `192.168.x.x` work only while
the phone and Perfect Daksh PC share the same Wi-Fi or hotspot. They are not
internet addresses, so a phone on 4G/5G cannot reach them.

For permanent remote scanner access, place a managed HTTPS reverse proxy or
tunnel in front of the installed PC's existing backend. The connector on the
Daksh PC can forward privately to `http://127.0.0.1:3302`; the gateway must
provide the public HTTPS URL and require the organization's chosen
authentication/network controls. Do not expose PostgreSQL or port 3302
directly to the internet.

After the gateway has a stable public HTTPS URL, add this exact line to:

`%LOCALAPPDATA%\Perfect Daksh Data\settings.env`

```text
DAKSH_REMOTE_ACCESS_URL=https://daksh.example.com
```

Restart Perfect Daksh and refresh the **Mobile App Pairing QR** on the Devices
screen. Install Daksh Scan Lite v1.2.27 or later, then tap **Scan Server QR** on
the login screen and scan that QR once. The APK saves both the PC's local Wi-Fi
address and its secure public HTTPS address. It chooses the public address on
mobile data and the local address on Wi-Fi. The QR shown on the PC identifies
whether mobile-data pairing is ready or is still Wi-Fi only.

The QR configures the app's connection settings. The user still enters their
own user ID, password, and PIN; a pairing QR never contains those credentials.

The remote endpoint is a path to the same installed backend and PostgreSQL
database; it is not a second data store. A public URL, tunnel credential, or
VPN configuration is required before cellular access can work. This release
does not create or host one automatically.
