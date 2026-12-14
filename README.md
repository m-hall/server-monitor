# Server Monitor

A small HTTPS dashboard for a Mac. It shows which of your apps are up, lets you start the ones that aren't, shows
every running process, and lets you quit (or force quit) stalled ones. Services are added and edited in the
browser. No npm dependencies; needs Node 20+ and the `openssl` that ships with macOS. `.tool-versions` pins the
Node version it's developed and tested on (26.8.1); [mise](https://mise.jdx.dev) or asdf will pick it up automatically.

## Setup

```sh
npm run set-password      # create the (single) login; min 12 characters
npm start                 # https://localhost:8443
```

Then sign in and add services in the browser (see below). To run it permanently (starts at login, restarts on crash):

```sh
bin/install-launchd.sh            # install
bin/install-launchd.sh uninstall  # remove
```

It is installed as a *LaunchAgent*, so it runs while you're logged in. Apps launched with `open -a` need that GUI
session. For a headless Mac, enable automatic login.

## Services tab

Each service has a health check, an optional start command and an optional process to watch.

| Check | Healthy when |
| --- | --- |
| **A process is running** | a process matches by exact name, or by text in its command line |
| **A TCP port accepts connections** | connecting to `host:port` succeeds |
| **A URL answers** | the status is below 400 (or equals the status you set) |

Status shows as:

- **online**: the check passes.
- **starting**: you pressed Start, and it's within the grace period (default 30s).
- **unresponsive**: the check fails **but the process is still running**, or the process is *stopped* (SIGSTOP).
  This is the "stalled" case. It shows **Quit** and **Force quit** buttons. For port and URL checks, set "Process to
  watch" so the monitor knows which process to quit.
- **offline**: the check fails and no process is running. It shows **Start** if a start command is set.

**Details** shows each process's pid, state, CPU, memory and uptime. Start output is written to
`data/logs/<id>.log`; if the command exits non-zero, the failure shows on the card.

### Adding a service

Press **Add service**, or find the program on the **Processes** tab and press **Monitor**. That fills in the name,
a port check if the process is listening on one (otherwise a process check), and a suggested start command taken
from its command line (`open -a` for `.app` bundles). Check that command before saving; for programs started with
unusual arguments it's only a guess.

You'll be asked for your password on every save or delete.

## Processes tab

Lists processes (yours by default; untick **Only mine** to see everything, read-only for other users). Shows pid,
state, CPU, memory, uptime and listening ports, with a filter and sort. **Quit** sends SIGTERM (a polite request);
**Force quit** sends SIGKILL (immediate, no chance to save).

These can never be quit from the UI: other users' processes, `launchd`, `loginwindow`, `WindowServer`,
`kernel_task`, `sshd`, and the monitor itself and the processes that started it. The UI sends the process's start
time along with its pid, so a pid that was reused by a different process since you loaded the page is refused.

## Settings (`config.json`)

`config.json` is created on first run and rewritten by the UI. See `config.example.json` for the format. Server
settings, which you edit by hand and which need a restart:

| Setting | Default | |
| --- | --- | --- |
| `server.host` / `server.port` | `0.0.0.0` / `8443` | where to listen |
| `server.killScope` | `"any"` | `"any"`: quit any of your processes. `"apps"`: only processes belonging to configured services. `"off"`: never |
| `server.allowConfigEdit` | `true` | `false` makes the config read-only from the web UI |
| `server.sessionHours` | `12` | idle session lifetime |
| `server.tls.cert` / `key` / `altNames` | | use your own certificate; extra names for the generated one |

## Remote access and HTTPS

- On first run a self-signed certificate is created in `data/tls/` (valid for `localhost`, this Mac's hostname and
  its current IPs). Your browser will warn once. Confirm the fingerprint, then trust it. For no warnings, point
  `server.tls.cert` and `server.tls.key` at a real certificate, for example from Let's Encrypt or `tailscale cert`.
- To reach it from outside your home network, **don't just forward a port to the internet if you can avoid it.**
  A VPN such as [Tailscale](https://tailscale.com) or WireGuard keeps the dashboard off the public internet and is
  the safest option. If you do forward a port, use a real certificate and a long, unique password.
- To listen on one interface only, set `server.host` (e.g. `127.0.0.1`, or your Tailscale IP).

## Security model

**Signing in gives the ability to run commands as you.** You can edit a service's start command and then press
Start, and you can quit your own processes. That's the point of the tool, but it means the password is the whole
defence. Use a long one, prefer a VPN, and consider `killScope: "apps"` and/or `allowConfigEdit: false` once your
services are set up.

- One user. The password is stored as a scrypt hash in `data/users.json` (mode 0600). Run `npm run set-password`
  again to change it. Sessions end when the monitor restarts.
- Every API route except login needs a session cookie (`__Host-`, `Secure`, `HttpOnly`, `SameSite=Strict`).
  State-changing requests also need a per-session CSRF token, a JSON content type and a same-origin `Origin`.
- Saving or deleting a service re-asks for the password, so a stolen session cookie alone can't plant a start
  command. Wrong passwords there count toward the same lockout as login (5 failures lock that IP out for 30s,
  doubling up to 15 min).
- Start commands come only from `config.json`; the start button sends just an id. Quit requests are checked
  server-side against the live process table (ownership, protected list, start time), not trusted from the page.
- Logins, failed logins, starts, quits and config changes are logged to stdout (to `data/logs/monitor.log` under
  launchd) with the client IP. Process command lines can contain secrets; they're only sent to signed-in users.
- Strict CSP, no inline scripts, `no-store` caching. HSTS is sent only when you supply your own certificate.

## Tests

```sh
npm test
```
