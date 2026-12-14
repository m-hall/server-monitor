# Server Monitor

A small HTTPS dashboard for a Mac that shows whether your apps are online and lets you start the ones that
aren't. No npm dependencies; needs Node 20+ and the `openssl` that ships with macOS.

## Setup

```sh
npm run set-password      # create the (single) login; min 12 characters
$EDITOR config.json       # list your apps (see below)
npm start                 # https://localhost:8443
```

To run it permanently (starts at login, restarts on crash):

```sh
bin/install-launchd.sh            # install
bin/install-launchd.sh uninstall  # remove
```

It is installed as a *LaunchAgent*, so it runs while you're logged in. Apps launched with `open -a` need that GUI
session. For a headless Mac, enable automatic login.

## Configuring apps

Each entry in `config.json` has an `id` (lowercase, digits, `-`, `_`), a `name`, a `check` and an optional `start`.

| `check.type` | Fields | Online when |
| --- | --- | --- |
| `port` | `port`, optional `host` (default `127.0.0.1`) | a TCP connection succeeds |
| `http` | `url`, optional `expectStatus`, `insecure` | status is `< 400` (or equals `expectStatus`) |
| `process` | `name` (exact) **or** `pattern` (matches full command line) | `pgrep` finds a match |

`start` is a shell command run with `/bin/sh -c` (optionally in `cwd`), detached so it survives monitor restarts.
Its output goes to `data/logs/<id>.log`. After a start, the app shows **starting** for `startGraceSeconds`
(default 30) while the monitor waits for the check to pass. If the command exits non-zero, the failure is shown
on the card. Omit `start` for apps that should be monitored only.

Gotchas:

- `process.pattern` matches *any* process whose command line contains the text, including shells and editors.
  Prefer `name`, a `port`, or an `http` check where you can.
- Restart the monitor after editing `config.json`.

## Remote access and HTTPS

- On first run a self-signed certificate is created in `data/tls/` (valid for `localhost`, this Mac's hostname and
  its current IPs; add more with `server.tls.altNames`). Your browser will warn once. Confirm the fingerprint, then
  trust it. For no warnings, point `server.tls.cert` and `server.tls.key` at a real certificate, for example
  from Let's Encrypt or `tailscale cert`.
- To reach it from outside your home network, **don't just forward a port to the internet if you can avoid it.**
  A VPN such as [Tailscale](https://tailscale.com) or WireGuard keeps the dashboard off the public internet
  entirely and is the safest option. If you do forward a port, use a real certificate and a long, unique password.
- To listen on one interface only, set `server.host` (e.g. `127.0.0.1`, or your Tailscale IP).

## Security model

- One user. The password is stored as a scrypt hash in `data/users.json` (mode 0600). Run `npm run set-password`
  again to change it. Existing sessions end when the monitor restarts.
- Every API route except login requires a session cookie (`__Host-`, `Secure`, `HttpOnly`, `SameSite=Strict`).
  State-changing requests also need a per-session CSRF token, JSON content type and a same-origin `Origin`.
- Failed logins lock that IP out (30s, doubling up to 15 min, after 5 failures). Everything is logged to stdout.
- The browser only ever sends an app **id**. Start commands come exclusively from `config.json`, so the web UI
  can't run arbitrary commands, but anyone who can edit `config.json` or log in can start your listed apps.
- Strict CSP, no inline scripts, `no-store` caching. HSTS is sent only when you supply your own certificate.

## Tests

```sh
npm test
```
