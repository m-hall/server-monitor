# Server Monitor

A small HTTPS dashboard for a Mac. It shows which of your apps are up, lets you start the ones that aren't, shows
every running process, lists the disks that are connected, and lets you quit (or force quit) stalled ones. Services are added and edited in the
browser. It's written in TypeScript, which Node runs directly (no build step), so it needs Node 22.18+ and the `openssl`
that ships with macOS; it has no npm dependencies at run time. The Node version it's developed and tested on (26.8.1)
is pinned twice: `.tool-versions` (which [mise](https://mise.jdx.dev) or asdf pick up, and CI uses) and the `node`
dev dependency in `package.json`, so `npm install` downloads that exact official Node into `node_modules/node/`.
Change both together.

## macOS app (menu bar + login item)

The easiest way to run it. `Server Monitor.app` lives in your menu bar (no Dock icon), runs the server for you,
and includes its own copy of Node, so nothing else needs installing on the Mac that runs it.

```sh
npm run app:install       # builds dist/Server Monitor.app and copies it to /Applications
open -a "Server Monitor"
```

**Creating your login.** On first launch the app opens a page in your default browser where you choose a username and
password. It's an ordinary web form with the standard `username` / `new-password` fields, so your browser and
whatever password manager macOS is set to use (System Settings → General → AutoFill & Passwords) can suggest a strong
password and offer to save it, the same as for any website. You're signed in straight away, and the app then offers
to open at login. **Change Login in Browser…** in the menu opens the same kind of form for changing it later (it also
signs every other device out).

Why a web page and not a native window: macOS only offers "save this password" to a native app that has the
associated-domains entitlement, which needs a paid Apple Developer account and a website that vouches for the app
(Apple's [Password AutoFill docs](https://developer.apple.com/documentation/security/password-autofill)). A browser
does it for any page, with no entitlement.

**Trusting the certificate.** The dashboard uses a certificate it made itself, and browsers generally won't offer to
save a password on a page whose certificate they don't trust. So before opening the form, the app offers to have
macOS trust *that one certificate* (for web connections, for your account only); macOS asks for your password or Touch
ID. You can skip it, and do it later from **Trust Dashboard Certificate…**. To undo it:
`security remove-trusted-cert ~/Library/Application\ Support/Server\ Monitor/data/tls/cert.pem`. Browsers other than
Safari and Chrome (Firefox, for one) keep their own trust store and will still show a warning. If the certificate is
ever regenerated (e.g. you delete `data/tls`), trust it again.

If the browser doesn't offer to save, you can still save it by hand; nothing else depends on it. After that:

- The icon shows a dot: **green** all online, **orange** something offline or starting, **red** something
  unresponsive or the server itself is down, **grey** unknown, none when no services are configured. Drives you've
  marked as tracked count too: a **cloudy** one makes the dot orange and a **stormy** one red (see "Tracking a drive in
  the menu bar" below).
- The menu lists each service with its status, except ones you've set to observe only (see "Which services count
  toward the menu bar" below). Offline ones have **Start**. **Open Dashboard** opens the web UI (services, the process
  list, disks, force quit and editing live there). Tracked drives are listed below the services, each with its zone
  and how full it is.
- **Open at Login** registers the app as a login item. It's the same switch as System Settings → General →
  Login Items, where you can also turn it off. **Restart Server**, **Show Settings Folder** and
  **Show Server Log** are there too.
- **Check for Updates…** asks GitHub for the latest release (drafts and pre-releases, tagged `-pre-release`, are skipped) and
  compares its tag, `v<version>`, with the version you're running. A pre-release build you're running is offered the
  stable release of the same version. If you're up to date (or nothing has been released yet) the message has a **View
  Releases** button that opens the repository's releases page. The app also looks quietly when it starts and then every
  24 hours while it stays open: a newer release only adds an **Update Available** item to the top of the menu (no
  pop-ups, and failures are ignored). **About Server Monitor** shows the version and has a button for the same check.
  The repository comes from `ServerMonitorReleaseRepository` in `macos/Info.plist` (remove the key to turn all of this
  off).
- **Updating.** When there's a newer release you're offered **Install and Restart**, **Download Manually** (the DMG, to
  open and drag onto Applications yourself), **Release Notes** and **Not Now**. Installing is done by a separate script,
  `bin/update-app.ts`, which the app starts with its bundled Node. While the app keeps running, the script downloads the
  release's DMG, checks it against the `.sha256` published beside it, and checks the app inside (same bundle id, the
  version the release says, a valid signature, and the same Developer ID team as the installed app), then copies it
  next to the installed one. Only then does it quit the app (stopping the server), move the old app to
  `~/Library/Application Support/Server Monitor/Previous Version/`, put the new one in its place and start it. If
  anything fails before the app is quit, it carries on running and tells you why; if replacing it fails, the old one
  is put back and started again. Once the new version has started and answered its first status check, it moves the old
  one to the Trash (so it's still recoverable from there). If the new version never gets that far, the old one stays in
  `Previous Version` for you to put back. What the script did is in `~/Library/Logs/Server Monitor/update.log`. The
  option is only offered when the app is somewhere it can replace itself (a normal install in `/Applications`, not
  running from the disk image or from a quarantined download), and the release has both its DMG and checksum.
- **Updating from the dashboard or the iPhone.** The same check and install can be done from the web dashboard (the
  **Updates** button in its header, which says *Update 1.3.0 available* when there is one) and from the iOS app
  (**⋯ → Check for Updates**, and a line under the server in the list). They update the Mac the server runs on, since
  that is the app that is out of date. **Check for updates** asks GitHub right away (the server also looks by itself a
  few seconds after it starts, and daily). **Install and restart** (it asks first) runs the same `bin/update-app.ts`
  as the menu, and the dashboard or app then follows it: while the new version downloads and is checked the server
  keeps answering, then it quits and starts again as the new version. The web page then sends you to sign in (a restart
  ends every session); the iPhone app signs in again by itself and says *Updated to 1.3.0*. If the updater gives up, the
  server is still running as it was, and the screen shows its reason. The server only offers this when it was started by
  the menu bar app (which tells it where it is and where releases are); run any other way (`npm start`, launchd) it has
  no update feature. Two updates can't run at once, whichever way they were started. To keep installing an update
  a decision made at the Mac, set `server.allowUpdate` to `false` (see Settings): the dashboard and the iPhone can then
  still *check* and show the release notes, but not install.
- If the server crashes the app restarts it (backing off to every 30s if it keeps failing). If the port is already
  taken, the icon goes red and it keeps retrying until the port is free. Quitting the app stops the server; programs
  *you started* from the dashboard keep running.

Where things live: settings and data in `~/Library/Application Support/Server Monitor/` (`config.json`, `data/`),
log in `~/Library/Logs/Server Monitor/server.log`. To bring existing services over, copy your project's
`config.json` into that folder before first launch (or add them again in the dashboard).

**Starting over (for testing first launch).** `npm run app:reset` puts the app back to a brand-new state: it quits the
app, turns off Open at Login, removes the certificate trust, and deletes the settings, your login, the certificate,
the logs and the remembered "already asked" choices. It shows what it will do and asks first. Only the app's own data
is touched, never your project's `data/` or `config.json`.

```sh
npm run app:reset                      # ask first
npm run app:reset -- --keep-config     # keep your services (config.json), reset everything else
npm run app:reset -- --dry-run         # just show what would happen
npm run app:reset -- --yes             # don't ask
```

Then `open -a "Server Monitor"` runs the first-launch flow again. (If you've changed the code, `npm run app:install`
first. An app built before this script existed can't turn off Open at Login itself, so the script falls back to the
newest build in `dist/`, or tells you to switch it off in System Settings → General → Login Items.)

Notes:

- Only one copy can listen on a port. If you previously ran it with `npm start` or the launchd agent
  (`bin/install-launchd.sh uninstall`), stop that first.
- A local build is signed ad hoc, which is enough to run and to be a login item on the Mac that built it. For another
  Mac, use a release DMG, which GitHub can sign and notarize (see "Signing and notarization" below), or build it
  there (needs Xcode or the Command Line Tools) rather than copying it, or you'll hit Gatekeeper.
- macOS may ask once to allow incoming network connections (the dashboard listens for your other devices) and
  local network access (for checks against devices on your LAN). Allow both.
- The icons are all one design, a three-unit server rack. `macos/artwork/` holds the SVG sources (`tile.svg` is the
  app icon's tile, `glyph.svg` the glyph alone, `favicon.svg` a version that follows the browser's light/dark
  setting). The browser favicons (`public/favicon.ico`, `favicon-32.png`, `apple-touch-icon.png`) and the menu bar
  image (`macos/Resources/serverTemplate.png` and `@2x`) are committed files made from it. The app icon is drawn
  during the build by `macos/make-icon.swift`, which redraws `tile.svg` with the same numbers, so change both
  together. The menu bar image is a black template image: macOS colours it to suit the menu bar, and the app does the
  same by hand when it draws a status dot next to it.
- `npm run test:macos` runs the Swift unit tests. The build embeds the official Node that `npm install`
  downloaded into `node_modules/node/` (it can't embed Homebrew's). To embed a different one, set `EMBED_NODE=/path/to/node`;
  with no `node_modules/node` it falls back to the `node` on your `PATH`, as the release workflow does.

## iOS app (a client for one or many servers)

`ios/` holds an iPhone and iPad app that watches and controls servers from your pocket. It isn't a server: it runs
nothing itself, and talks to the same HTTPS API the web dashboard uses, so it needs no changes on the Mac and works with
any Server Monitor 1.2 or newer. It does everything the dashboard does, and you can add as many servers as you like.

- **Servers.** The first screen lists your servers, each with a coloured dot and a line such as "3 online · 1 offline",
  worked out the same way as the menu bar icon (services set to observe only are left out, tracked drives count). Add,
  edit, reorder (**Edit**) and remove (swipe) them. Each has its own address, login and refresh rates.
- **Dashboard.** The first tab: how the Mac is doing and what counts toward its status (see "Dashboard tab" below).
  A server older than this tab has no Dashboard tab, and the app opens on Services instead.
- **Services.** Each service is a card whose border is the colour of its status, with its app icon or symbol (see "App
  icons") at the start. **Start**, **Quit** and **Force quit** (the last two ask first) are buttons in its header; tap the card for
  details with every process, and to edit it. Adding, editing and deleting services, and choosing a **Symbol**. **Monitor** on a
  process fills the editor in, as on the web.
- **Processes.** Search by name, pid, port or command; sort; "Only mine"; quit or force quit what the server allows.
- **Disks.** Each drive is a card whose border is the colour of its zone, with its symbol (see "Drive symbols"). Zones, volumes,
  refresh one or all (tap **Refreshed** for how often the list is read again), **Mount** and **Unmount** on each volume,
  **Show system volumes**, and each drive's nickname, symbol, limits and tracking (its **Edit** button).
- **Notifications.** The bell button turns on local notifications, with no push service or account involved. Each can be
  switched off: a service that counts toward the status goes offline or stops responding; a tracked drive reaches a worse
  zone (sunny to cloudy, cloudy to stormy); a server can't be connected to (it stops answering, needs you to sign in
  again, or its certificate needs approval). Only a change for the worse is announced, once, and a first look at a server
  only sets the baseline. The app looks while it is open and when iOS wakes it in the background (Background App Refresh),
  which iOS decides: usually every 15 minutes to a few hours, less often if you rarely open the app or Low Power Mode is
  on, and never after a force-quit. So alerts can be late. Servers on your home network can't be reached from elsewhere,
  so, with a server you only reach at home, the can't-connect alert (off by default) would fire every time you leave. Turn
  it on only for servers you have set up to be reached remotely (see "Remote access and HTTPS").
- **Updates.** **⋯ → Check for Updates** shows the version the server runs and whether a newer one exists, with its
  release notes, and can **Install and Restart** it (see "Updating from the dashboard or the iPhone" above). A server
  with a newer version available says so in the list. A server from before this feature existed doesn't offer updates, and the app leaves the item out for it.
- **Settings and login.** The refresh rates, whether the Dashboard tab opens with the status summary (kept on the device), and **Change Login** (the account page). What can be changed follows what the server allows:
  with `server.allowConfigEdit` off the app is read-only for services and settings, and `server.killScope` decides which
  quit buttons show.

**Signing in.** The app asks for the username and password once per server and keeps the password in the iOS Keychain
(this device only, once it has been unlocked since it started, so background looks work with the phone locked). It signs in again by itself when a session ends. **Sign Out** forgets the
password on the device. Each server's session is separate, so being signed in to several is no problem.

**The certificate.** A server using the certificate it made for itself (the default) is one iOS doesn't know, so, as
with SSH, the app shows the certificate's SHA-256 fingerprint the first time and asks whether it is the one on your Mac:

```sh
openssl x509 -noout -fingerprint -sha256 -in "$HOME/Library/Application Support/Server Monitor/data/tls/cert.pem"
```

If you trust it, the app remembers *that one certificate* for that server (nothing else on the device is affected) and
refuses the connection if it ever changes, telling you so; you can look at the new fingerprint and trust it, which is what
you want after resetting the server. A server with a real certificate (Let's Encrypt, `tailscale cert`) needs none of this.
Servers are HTTPS only, on port 8443 unless the address says otherwise. To reach a Mac away from home, use a VPN such as
Tailscale (see "Remote access and HTTPS"). The first time the app talks to a Mac on your network, iOS asks to allow Local
Network access.

The app turns off iOS's App Transport Security (`NSAllowsArbitraryLoads` in `ios/Info.plist`). ATS refuses a self-signed
certificate on a domain name (an IP address or a `.local` name is exempt) however the app answers, and the app can't
list the names you will type. It still speaks only HTTPS, and the pinning above is what decides whether to trust a server.

**Building it.** Open `ios/ServerMonitor.xcodeproj` in Xcode (16 or later), pick your team under Signing & Capabilities
(the bundle identifier is `local.ServerMonitor.ios`; change it if Xcode says it's taken), and run it on a simulator or
your device. It needs iOS 17. The sources are plain SwiftUI with no packages. `ServerMonitor/Core` is everything that
isn't a screen: the wire types (`API.swift`, the Swift side of `src/api.ts`), the network client, certificate handling,
wording and form validation. It uses only Foundation, so the tests build it on the Mac:

```sh
npm run test:ios      # logic tests, plus the client against a real server it starts for the purpose
```

The app icon is `ios/make-icon.swift`'s drawing of the same rack as the Mac icon, committed as a PNG.

## Releases (DMG)

`npm run app:dmg` builds `dist/Server-Monitor-<version>-<arch>.dmg` (and a `.sha256` next to it) from the app: open it
and drag **Server Monitor** onto **Applications**. It checks the image after building it.

Releases are built by GitHub Actions, only when you ask for one:

1. Check the **Tests** run for the latest commit on `main` is green (Actions → Tests).
2. On GitHub: **Actions → Release → Run workflow**, with **Use workflow from: main**, and pick **major**, **minor** or
   **patch**.

The workflow works out the version itself: it takes the newest stable release tag (`v1.2.3`) or the `version` in
`package.json`, whichever is higher, and raises the part you picked (patch 1.1.0 → 1.1.1, minor → 1.2.0, major →
2.0.0). The number is only applied on the runner, so nothing is committed back to `main` and `package.json` can lag
behind the releases. It builds the app with the Node version from `.tool-versions`, makes the DMG, and publishes a
release tagged `v<version>` with the DMG and its checksum attached plus install notes and auto-generated change notes.
It **doesn't run the tests**: the Tests workflow does, on every push to `main`, so step 1 is how you know the commit is
good. It stops straight away if the run isn't on `main`. The options when you run it:

- **Release type**: which part of the version to raise: patch (the default), minor or major.
- **Publish a GitHub release**: untick it for a dry run. The DMG is built and kept with that run (Actions →
  the run → Artifacts, where the DMG and its checksum download as themselves, not inside a zip) but nothing is
  published.
- **Draft**: create the release unpublished so you can look it over first.
- **Pre-release**: the version gets `-pre-release` on the end (`1.2.0-pre-release`; a second one for the same version
  is `1.2.0-pre-release.2`, and so on) and GitHub marks it as a pre-release. The app's update check ignores these, so
  nobody is offered one as an update. The stable release that follows is still worked out from the last *stable*
  tag, so a pre-release never moves the numbers.
- **require_notarization** (on by default): fail straight away if the signing secrets below are missing, instead of
  quietly building an unsigned DMG that macOS will block. Untick it to build an unsigned one on purpose.

Good to know:

- The DMG is **Apple silicon only** (it embeds the runner's arm64 Node) and needs macOS 13 or later.
- Without the signing secrets the DMG is **not notarized**, so a copy downloaded in a browser is blocked by Gatekeeper
  the first time: use System Settings → Privacy & Security → **Open Anyway**, or
  `xattr -dr com.apple.quarantine "/Applications/Server Monitor.app"`. The release notes say so when that's the case,
  and say it's notarized when it is.
- macOS runners are billed at 10× on private repositories (Actions is free on public ones).

### Signing and notarization

For a DMG that opens on any Mac with no warning you need a paid Apple Developer Program membership and five GitHub
repository secrets. With all five, the Release workflow signs the app and the DMG with your **Developer ID
Application** certificate, has Apple notarize both, and staples the tickets on, so they pass Gatekeeper even offline.

| Secret | What it is |
| --- | --- |
| `MACOS_CERTIFICATE_P12` | your Developer ID Application certificate **and its private key**, exported as a `.p12`, base64-encoded |
| `MACOS_CERTIFICATE_PASSWORD` | the password you chose when exporting the `.p12` |
| `NOTARY_API_KEY` | the contents of the App Store Connect API key file (`AuthKey_XXXXXXXXXX.p8`) |
| `NOTARY_KEY_ID` | that key's Key ID |
| `NOTARY_ISSUER_ID` | the Issuer ID shown on the App Store Connect API page |

1. **Certificate:** in Xcode, Settings → Accounts → your team → Manage Certificates → **+** → **Developer ID
   Application**. (The "Apple Development" certificate Xcode makes by default can't be used for this.)
2. **Export it:** Keychain Access → My Certificates → expand *Developer ID Application: …* so the private key is
   included → right-click → Export → a `.p12` with a password. Then
   `base64 -i DeveloperID.p12 | gh secret set MACOS_CERTIFICATE_P12`, `gh secret set MACOS_CERTIFICATE_PASSWORD`, and
   delete the `.p12`.
3. **API key:** App Store Connect → Users and Access → Integrations → App Store Connect API → **Team Keys** → a key with
   the Developer role. `gh secret set NOTARY_API_KEY < AuthKey_XXXXXXXXXX.p8`, then set `NOTARY_KEY_ID` and
   `NOTARY_ISSUER_ID`.

The secrets only exist in the steps that need them, the certificate goes into a throwaway keychain that's deleted
afterwards, and the workflow only runs when you start it (never for pull requests), so nothing here is exposed to forks.

How it fits together: `macos/build.sh` signs with the hardened runtime when `CODESIGN_IDENTITY` is set (and
`CODESIGN_KEYCHAIN`, if the certificate isn't in your default keychain); `macos/make-dmg.sh` signs the image;
`macos/notarize.sh <.app|.dmg>` submits it to Apple, staples the ticket, checks Gatekeeper accepts it and refreshes the
`.sha256`. You can do the same locally, with `NOTARY_PROFILE` from `xcrun notarytool store-credentials`:

```sh
export CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" NOTARY_PROFILE=server-monitor
macos/build.sh && macos/notarize.sh "dist/Server Monitor.app"
macos/make-dmg.sh && macos/notarize.sh dist/Server-Monitor-*-arm64.dmg
```

`macos/node.entitlements` gives the bundled Node the two exceptions its JavaScript engine needs to run under the
hardened runtime (without them it can't start at all). It deliberately leaves out `get-task-allow`, which the official
Node build carries and which Apple's notary service rejects.

## Running without the app

```sh
npm run set-password      # create the (single) login; min 12 characters
npm start                 # https://localhost:8443
```

Then sign in and add services in the browser (see below). To run it permanently without the app (starts at login, restarts on crash):

```sh
bin/install-launchd.sh            # install
bin/install-launchd.sh uninstall  # remove
```

It is installed as a *LaunchAgent*, so it runs while you're logged in. Apps launched with `open -a` need that GUI
session. For a headless Mac, enable automatic login.

## Dashboard tab

The first tab, and the one the page opens on. It has two halves.

**This Mac** shows how the machine is doing, refreshed at the services in app refresh rate (see "How often things are checked"):

- **CPU**: how much of the whole machine is in use, split into programs and system, with a graph of the last readings.
- **Memory**: what Activity Monitor calls Memory Used (app, wired and compressed memory, shown as three parts of one bar),
  out of the Mac's total. Cached files aren't counted as used, because they are given back when something needs the
  space. Swap in use is shown under it.
- **Network**: download and upload speed over Wi-Fi and Ethernet together, a graph, and the totals since the Mac started.
  Loopback and VPN tunnels aren't added in, because their traffic is already counted on the port it travels over.
- **Load average** over 1, 5 and 15 minutes, against the number of cores, and **Uptime** with the number of processes.

CPU use and network speed are worked out from the change since the previous reading, so the first reading after a
pause (or since the server started) takes about half a second. The graphs hold the last 60 readings this page has seen; they start empty each time
the page is opened. Nothing is measured while no one has the Dashboard tab open, and the readings are taken with
`vm_stat`, `sysctl` and `netstat`, never with anything that needs more access than the server already has.

**Counts toward the status** is what decides the colour of the menu bar icon (and of the dot beside the server in the
iOS app): the services that aren't set to observe only, and the drives tracked in the menu bar. The big line at the top
is the worst of them (the same rule as the icon: unresponsive services and stormy drives are a problem, offline or
starting services and cloudy drives a warning), and each of them is listed below it with its own state, a service under
its name (a drive under its nickname, see "Nicknames"), with the same icon or symbol as on its card (see "App icons" and "Drive symbols"). A name too long for its tile is cut short with "…"; hover for
the whole of it. Services set to observe only are left out.

The same numbers are available to other tools as `GET /api/dashboard` (signed in, like the rest of the API).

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

Services are shown as compact cards, one to three across depending on the width of the window. Each card has its
buttons (Start, Quit, Force quit, Details, Edit) on it, as icons whose names show in a tooltip on hover. **Details** opens a window with each process's pid, state, CPU,
memory and uptime; it updates while it's open, and the Processes tab has the same for every process. Start output is written to
`data/logs/<id>.log`; if the command exits non-zero, the failure shows on the card.

### App icons

A service that is a Mac app shows that app's own icon at the start of its card. Nothing is configured: the app is
worked out from what the monitor already knows, in this order. First, a running process whose program is inside an
app (`/Applications/Plex.app/Contents/MacOS/Plex`). Then the start command, if it opens one (`open -a Plex`, or
`open /Applications/Plex.app`). Last, an installed app named like the process to watch. It looks in `/Applications`,
`/Applications/Utilities`, `/System/Applications` and `~/Applications`. A service that is not an app (a web server, a
database) has no icon. The icons are drawn by macOS itself, so they match Finder's, and are made once per app.

To choose what a card shows instead, open the service's **Edit** window and pick a **Symbol**: one of 32 outline
symbols (server, database, globe, mail and so on). A symbol is shown in place of any app icon, so it helps for a service
that has none, and for services whose icons look alike. **Auto** goes back to the app's own icon, and the button shows the
icon it would get. It is kept in config.json as `"symbol": "database"`; the symbols and their drawings are in
`public/symbols.ts`.

### Adding a service

Press **Add service**, or find the program on the **Processes** tab and press **Monitor**. That fills in the name,
a port check if the process is listening on one (otherwise a process check), and a suggested start command taken
from its command line (`open -a` for `.app` bundles). Check that command before saving; for programs started with
unusual arguments it's only a guess.

### Nicknames

Drives can have a **Nickname**: set one in a drive's **Edit** window on the Disks tab (`diskNicknames` in `config.json`, filed
under the drive's key like its limits). It is shown at the top left of the drive's card and in place of its name in the
Dashboard tab's list of what counts toward the status. Left blank it is worked out from the drive's name: the first letter
of each word, in capitals ("Plex Media Server" is "PMS"), or the first 3 letters of a name that is one word
("PostgreSQL" is "Pos"). It can be up to 20 characters.

Services have no nicknames: they are shown by their names. A `nickname` left in a service's entry by an older version
is ignored, and dropped from the file the next time it is saved.

### Drive symbols

Each drive card starts with a symbol: a hard disk by default. Left on **Automatic** it follows what the Mac says the
drive is: a disc for a CD or DVD drive (one that reports itself as optical, or whose model name says CD, DVD or Blu-ray),
a pair of disks for a RAID set, a portable drive for anything outside the Mac, and the hard disk for the rest. A USB stick
looks like any other external drive to the Mac, so choose the **USB stick** symbol for those (or **SSD**, if you'd like
one). Choose a symbol in a drive's **Edit** window, under **Symbol**, which stays folded away until you open it
(`diskSymbols` in `config.json`, filed under the drive's key like its limits and nickname; the drawings are in
`public/symbols.ts`).

### Which services count toward the menu bar

Every service has a status dropdown at the top right of its editor, **Tracked** or **Observe only** (Tracked by default;
`observeOnly` in `config.json`, which older files spelled `affectsStatus: false`). A drive has the same dropdown in its
Edit window, and starts as Observe only (`trackedDisks`). Services that aren't observe only are checked in the background by the menu
bar app, are listed in its menu, and decide the colour of its icon. Choose Observe only for a service you only want to look at
occasionally: it is then checked only when the dashboard asks, which is while the dashboard is open, and it shows an
**observe only** badge there. It never appears in the menu bar menu or changes the icon, so a service that's often down
on purpose doesn't leave it orange.

### How often things are checked

**Settings** (top right of the dashboard) sets three rates. Each is entered as a number of seconds, minutes or hours (the table gives the range, and they are stored in seconds):

| | Default | Range | |
| --- | --- | --- | --- |
| Services in app refresh rate | `5` | 1 to 3600 | how often services are checked while a dashboard or the iPhone app is open. Services set to observe only are checked at this rate, and only then |
| Services idle refresh rate | `3` | 1 to 3600 | how often the menu bar app checks the services that count toward its status. This runs the whole time the app is running, so a bigger number means less background work |
| Disks refresh rate | `3600` | 1 to 86400 | how long the list of drives is remembered before it is read in full again (see "Disks tab") |

They take effect straight away, with no restart: open dashboards pick up a change on their next refresh, the menu
bar app on its next check and the disk list the next time it is asked for. They're stored as `polling.servicesInAppSeconds`,
`polling.servicesIdleSeconds` and `polling.disksSeconds` in `config.json`. (A `config.json` from before the disk rate
that has `dashboardSeconds` and `menuBarSeconds` keeps working: they're read as the first two, and renamed the next time the settings are saved.)
When both are checking at about the same moment they share one check of each service rather than doing it twice.

## Processes tab

Lists processes (yours by default; untick **Only mine** to see everything, read-only for other users). Shows pid,
state, CPU, memory, uptime and listening ports, with a filter and sort. **Quit** sends SIGTERM (a polite request);
**Force quit** sends SIGKILL (immediate, no chance to save).

These can never be quit from the UI: other users' processes, `launchd`, `loginwindow`, `WindowServer`,
`kernel_task`, `sshd`, and the monitor itself and the processes that started it. The UI sends the process's start
time along with its pid, so a pid that was reused by a different process since you loaded the page is refused.

## Disks tab

Lists the physical drives connected to this Mac, internal and external, with what's on each: every volume's name, whether
it is **Mounted** or **Not mounted**, where it is mounted, and how much space is used, free and in total. A drive that is
plugged in but not mounted (a disk you've ejected the volume of, or one macOS couldn't read) is still listed, with
**Not mounted** in place of a mount point.

The list is remembered for the disk refresh rate, an hour unless you change it in Settings (the time of the last full refresh is beside **Refresh all**, and its tooltip says how often that
happens and counts down to the next; a drive's own Refresh button has when it was last checked in its tooltip), because drives rarely change and
reading them takes a few `diskutil` calls. The **Refresh** button on a drive (the circular arrow) reads just that drive again, for example after
you've mounted one of its volumes. **Refresh all** reads everything, which is also how a drive you've just plugged in
shows up. A drive that has been unplugged disappears when you refresh it.

Each volume has a **Mount** or **Unmount** button, which runs `diskutil mount` or `diskutil unmount` on it and then reads that
drive again. Unmounting is never forced: if a program is using the volume, macOS refuses and the page shows its reason (for
example "dissented by PID 123 (Finder)"). The startup volume and the volumes under `/System` (Data, Preboot ...) have no Unmount
button, and the server refuses to unmount them. Nothing on this tab can erase or format anything. Like starting a service,
mounting and unmounting is available to anyone who is signed in, whatever `server.allowConfigEdit` says. The information comes
from `diskutil`, and the space from the file system itself, so it is the same as Finder and Disk Utility show.

### Sunny, cloudy and stormy

Each drive is in one of three zones, by how much of it is used (the total of what its volumes hold):

- ☀️ **sunny**: from empty up to the first level,
- ☁️ **cloudy**: from the first level up to the second,
- ⛈️ **stormy**: from the second level up to full.

Drives start with the defaults, **80%** and **95%**. A drive's **Edit** button (the pencil) sets its own. Each level is either a **share of
the drive** (`%`) or an **amount of used space** (GB or TB, counted in thousands as Finder does), and the two can be
different kinds, for example cloudy at 70% and stormy at 1.8 TB. The stormy level has to be higher than the cloudy one.
**Use the defaults** puts a drive back. A bar shows the three
zones with a marker for where the drive is now.

macOS gives drives no serial number, so the limits are filed under the drive's model name and size (for example
`APPLE SSD AP2048Z · 2001111162880`). They follow a drive across reboots and ports, but two identical drives share
one setting. They are stored in `config.json` as `diskLimits`:

```json
"diskLimits": {
  "My Passport · 4000000000000": { "cloudy": { "percent": 70 }, "stormy": { "bytes": 3600000000000 } }
}
```

Volumes that aren't mounted can't say how much they hold, so they are left out of a drive's total. The tab says so
when that happens.

### Tracking a drive in the menu bar

The same window also has **Track this drive in the menu bar**, off by default (`trackedDisks` in `config.json`,
a list of the drives' keys). A tracked drive is listed in the menu bar menu with its zone (☀️ green, ☁️ orange, ⛈️ red) and
how much of it is used, and its zone counts toward the colour of the icon along with the services: cloudy is a
warning, stormy is a problem. Tracking is separate from the limits, so a drive can be tracked with the default
80% and 95%.

#### When a tracked drive is unplugged

A tracked drive that is unplugged doesn't just vanish: it stays on the Disks tab, the Dashboard and the menu bar with a
**disconnected** badge and what was last read from it (how much it had used, and when). What was last read is kept in
`disk-memory.json` in the data folder, so it survives a restart, and is forgotten when the drive is no longer tracked.

What that does to the status is up to the drive's **Stormy if disconnected** setting in its Edit window, off by default
(`stormyIfDisconnected` in `config.json`, a list of the drives' keys; it only counts while the drive is tracked). Off, the
drive stays in the zone it was last read in. On, it counts as ⛈️ stormy until it is plugged in again, so the menu bar icon
turns red and the iOS app can tell you.

Like everything about drives, an unplugged drive is noticed when the disk list is next read (every hour unless you changed
the disk refresh rate), or at once when you press **Refresh** on a drive or **Refresh All**. Two drives of the same model
and size share a key, so unplugging one of them isn't noticed while the other is connected.

The menu bar shows what the disk list last read, which is remembered for an hour, so a drive that fills up can take
up to an hour to show as stormy there. The drive's **Refresh** button in the dashboard brings it up to date at once. If
`diskutil` is slow or fails, the menu bar leaves the drives out for that moment and carries on showing the services.

### Other details

- Disk images (installers, the Xcode simulators) are mounted like disks but aren't hardware, so they're left out.
- APFS volumes share one pool of space. For them, *Used* is what that volume holds, and *Free* and *Size* are the whole
  container's, the same as Finder.
- macOS's own housekeeping volumes (Preboot, Recovery, Update, VM, EFI ...) are hidden unless you tick
  **Show system volumes**.
- A volume that can't be read for its free space (for example one that has stopped answering) is shown as mounted with
  dashes for the numbers, rather than holding up the page.

## Settings (`config.json`)

`config.json` is created on first run and rewritten by the UI. See `config.example.json` for the format. Server
settings, which you edit by hand and which need a restart:

| Setting | Default | |
| --- | --- | --- |
| `server.host` / `server.port` | `0.0.0.0` / `8443` | where to listen |
| `server.killScope` | `"any"` | `"any"`: quit any of your processes. `"apps"`: only processes belonging to configured services. `"off"`: never |
| `server.allowConfigEdit` | `true` | `false` makes the config read-only from the web UI |
| `server.allowUpdate` | `true` | `false` stops the dashboard and the iOS app installing updates (they can still check for them); the menu bar app's own **Install and Restart** is unaffected |
| `server.sessionHours` | `12` | idle session lifetime |
| `server.tls.cert` / `key` / `altNames` | | use your own certificate; extra names for the generated one |

## Remote access and HTTPS

- On first run a self-signed certificate is created in `data/tls/` (valid for `localhost`, this Mac's hostname and
  its current IPs). Your browser will warn once. Confirm the fingerprint, then trust it. For no warnings, point
  `server.tls.cert` and `server.tls.key` at a real certificate, for example from Let's Encrypt or `tailscale cert`.
- **Your own domain.** To reach the dashboard by a name that points at this Mac (say `your.domain.com`), choose
  **Certificate for Your Domain…** in the menu bar app and enter it. The app saves it as `server.tls.altNames`,
  restarts the server, and the server makes a new self-signed certificate that includes the name (any name in
  `altNames` that the certificate lacks gets a new one at the next start, so editing `config.json` by hand works too).
  It is still self-signed, so browsers and the iPhone app treat it as a new certificate to trust (new fingerprint),
  but the name now matches. Removing a name later doesn't change the existing certificate.
- To reach it from outside your home network, **don't just forward a port to the internet if you can avoid it.**
  A VPN such as [Tailscale](https://tailscale.com) or WireGuard keeps the dashboard off the public internet and is
  the safest option. If you do forward a port, use a real certificate and a long, unique password.
- To listen on one interface only, set `server.host` (e.g. `127.0.0.1`, or your Tailscale IP).

## Security model

**Signing in gives the ability to run commands as you.** You can edit a service's start command and then press
Start, and you can quit your own processes and unmount volumes. That's the point of the tool, but it means the password is the whole
defence. Use a long one, prefer a VPN, and consider `killScope: "apps"` and/or `allowConfigEdit: false` once your
services are set up.

- One user. The password is stored as a scrypt hash in `data/users.json` (mode 0600). Run `npm run set-password`
  again to change it. Sessions end when the monitor restarts.
- **Installing an update** (dashboard or iOS app) makes the Mac replace its own app with the newest release of the
  repository named in the app's `Info.plist`, which is a stronger thing to hand a session than quitting a process. The
  request only names a version, and only the one the server itself found is accepted. Everything it downloads has to
  come from github.com over https, match the checksum published with the release, and be signed by the same developer
  as the installed app (`bin/update-app.ts`). Set `server.allowUpdate: false` to turn it off.
- Every API route except login needs a session cookie (`__Host-`, `Secure`, `HttpOnly`, `SameSite=Strict`).
  State-changing requests also need a per-session CSRF token, a JSON content type and a same-origin `Origin`.
- Saving or deleting a service, and changing settings, needs only a signed-in session (and the CSRF token above), not
  the password again. That means anyone holding a session can plant a start command, so keep sessions to devices you
  trust, or set `allowConfigEdit: false` to make the config read-only. Wrong passwords at login lock that IP out
  (5 failures lock it out for 30s, doubling up to 15 min).
- Start commands come only from `config.json`; the start button sends just an id. Quit requests are checked
  server-side against the live process table (ownership, protected list, start time), not trusted from the page.
- Logins, failed logins, starts, quits and config changes are logged to stdout (to `data/logs/monitor.log` under
  launchd) with the client IP. Process command lines can contain secrets; they're only sent to signed-in users.
- The first login can only be created in setup mode, which exists only when the app launched the server on a
  brand-new install. It needs a one-time token that the app generates and puts in the page's URL *fragment* (never
  sent to any server or logged), and it only accepts requests coming from this Mac. Once a login exists the form
  disappears and the token is useless. Passwords are never written to logs. A plain `npm start` has no setup mode:
  use `npm run set-password`.
- The menu bar app talks to the server over a unix socket (`control.sock`, mode 0600 in a 0700 folder), not the
  network, so it needs no password; only your own macOS user can reach it. It can read service status and start
  configured services, nothing more.
- Strict CSP, no inline scripts, `no-store` caching. HSTS is sent only when you supply your own certificate.

## Tests

```sh
npm test            # server, API, UI-independent logic, control socket, the updater (it builds real disk images)
npm run typecheck   # TypeScript, for the server and for the dashboard's scripts (needs `npm install` once)
npm run test:macos  # Swift logic (status summary, setup URLs and token, certificate trust checks)
npm run test:ios    # the iOS app's logic, and its network code against a real server
```

GitHub runs all of these on every push to `main` (Actions → **Tests**), and you can run it by hand from the same page. A push
that only changes Markdown files skips it, and a newer push cancels an older run that's still going. They run on a
macOS runner because the process and certificate code is macOS-specific, and macOS minutes are billed at 10× on
private repositories.
