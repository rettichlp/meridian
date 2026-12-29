# Meridian

A browser learning game for countries, capitals and flags. A small Node server (no npm dependencies) provides
code-based progress storage (no login screen) and SQLite storage for your learning progress.

> **Note:** the game UI is in German (country and capital names are German). Code, comments and documentation are in English.

> **Disclaimer:** the application code is entirely vibe-coded with AI and has hardly been reviewed, only tested.
> The infrastructure and server setup (deployment, Docker, reverse proxy/hosting) was done by hand with many years of professional
> experience.
> All decisions were made deliberately to suit a vibe-coded app: for this reason there are no e-mail addresses and no accounts, only
> codes that are used to save game progress.
> This code-based identity is therefore deliberately simple (see [Security notes](#security-notes)) – do not use it to protect anything
> sensitive.

## Features

- **Game modes** (*Länder*, *Städte*, *Flaggen*) – three toggleable cards that can be combined freely (select one, two or all three):
    - *Länder* – "Click on Germany": find the country on the map
    - *Städte* – type the capital of a country (with suggestion list and skip)
    - *Flaggen* – see a flag, click the matching country on the map
- **Regions** – toggle regions directly on a world map (freely combinable).
- **Endless rounds** – after the start, questions keep coming for the chosen regions and filters until you press *Stop* or no question
  qualifies any more; the statistics are shown at the end.
- **Spaced-repetition style learning** – answers are weighted by learning state; wrongly answered countries are asked more often.
  Filters: learned, not yet learned, wrong, never answered.
  On the map questions (name, flag), a wrongly clicked country that was already answered correctly is reset as well, in the same
  learning area as the question.
- **Practice mode ("Üben")** – starts with the entries whose last answer was wrong (independent of the selected regions, game modes and
  filters) and keeps asking them until every one is learned.
- **Repeat mode ("Wiederholen")** – asks every entry you have already learned exactly once (snapshot at the start; independent of
  regions, game modes and filters), then shows the normal result screen. A wrong answer resets the entry as usual, so it shows up under
  *Üben* afterwards. Filters are fixed during the round.
- **Score and progress** – streak-based points and a progress overview per category.
- **Interactive map** – zoom (wheel / pinch / buttons) and pan; tiny states are shown as clickable dots.
- **Privacy-friendly, no login** – just start playing. The browser silently creates a 12-digit code (shown as `1234 5678 9012`) and
  remembers it; there is no name, e-mail or password.
  The account is created **lazily on the first write** (first saved answers or settings): a visitor who only looks around creates
  nothing on the server.
  The *account menu* (top right) has a single code field: your own code is masked, the eye icon shows it and a *Kopieren* button
  appears while it is visible.
  To continue on another device, type or paste that device's code into the same field; the app checks it as soon as the 12th digit is
  entered and asks before loading that progress.

## Quick start

### Docker (recommended)

```bash
docker compose up -d --build
```

`compose.yaml` sets `PROD` to `true` and publishes no port, because the deployment runs behind a reverse proxy
(see [Deployment](#deployment)). On your own computer, `docker compose up` also loads `compose.override.yaml`: it publishes the port on
`127.0.0.1` and sets `PROD` to `false`, because with `PROD=true` some browsers (Safari) drop the `Secure`
cookie over `http://localhost`, so progress cannot be saved there.

Open <http://localhost:8080>. No sign-in is needed: a code is created automatically the first time something is saved. To continue on
another device, reveal and copy the code in the account menu, then enter it in the same field on the other device.

### Without Docker

Requires Node.js **22.13 or newer** (uses the built-in `node:sqlite` module).

```bash
npm start
```

Data is stored in `<repo>/data` by default (override with `DATA_DIR`). The server default for `PROD` is `false`, so plain `npm start`
works over http for local testing.

## Configuration

All settings are environment variables.

| Variable   | Default                            | Description                                                                                                 |
|------------|------------------------------------|-------------------------------------------------------------------------------------------------------------|
| `PORT`     | `8080`                             | HTTP port the server listens on.                                                                            |
| `DATA_DIR` | `<repo>/data` (`/data` in Docker)  | Directory for the SQLite database. The only place the server writes to.                                     |
| `SITE_DIR` | `../site`                          | Directory with the static front-end, relative to `server/`.                                                 |
| `PROD`     | `false` (`true` in `compose.yaml`) | Set to `true` when running behind exactly one TLS-terminating reverse proxy, see [Deployment](#deployment). |

## Project structure

```
meridian/
├── server/
│   └── server.js          # HTTP server: static files + JSON API + SQLite
├── site/
│   ├── index.html         # Single-page app shell
│   ├── app.js             # Game logic, map, session/code handling
│   ├── style.css          # Styling
│   ├── resources/
│   │   ├── countries.json # Country list (German names, capitals, regions)
│   │   ├── meridian.svg   # Logo / favicon
│   │   ├── map.json       # Map geometry (TopoJSON)
│   │   └── flags/         # Flag SVGs (<iso2>.svg)
│   └── vendor/            # Browser libraries d3-geo, d3-array, topojson-client
├── data/                  # SQLite database (created at runtime, not committed)
├── Dockerfile
├── compose.yaml           # Read by Coolify
├── compose.override.yaml  # Port and settings for the own computer
├── package.json
├── LICENSE
├── README.md
└── .github/workflows/, .dockerignore, .editorconfig, .gitattributes, .gitignore
```

## API overview

All endpoints return JSON. Every non-`GET` request must send `Content-Type: application/json` (optionally with parameters such as
`; charset=utf-8`), otherwise the answer is **415**; only plain JSON objects are accepted (malformed bodies give 400, bodies over 100
kB give 413). Every `/api/` response carries `Cache-Control: no-store`.
Authenticated write requests (POST/PUT/DELETE) are limited to 120 per minute per account and 600 per minute per IP (429 beyond that,
see [Data and privacy](#data-and-privacy)).
The API, its JSON fields (`pin`) and the database use the term "pin" for what the UI calls the code.
Session state is kept in the `HttpOnly` cookie `session`, which is technically necessary for the app to work (no tracking, no consent
needed).

| Method & path         | Auth | Purpose                                                                                                                                                                                                                                                                                                |
|-----------------------|------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `POST /api/pin/new`   | –    | Create a new 12-digit code and start a session (called by the browser lazily on the first write).                                                                                                                                                                                                      |
| `POST /api/login`     | –    | Start a session with an existing code (12 digits, plain or in blocks of 4 as a string; used to renew an expired session or to switch codes).                                                                                                                                                           |
| `POST /api/pin/check` | –    | Ask whether a code exists (`{ pin }` → `{ exists: true/false }`). Creates no session, sets no cookie, does not touch `last_seen`; used to confirm before switching codes. It is the same oracle as login: same validation (400), same limits (a miss counts as a failed login, 429 beyond the limits). |
| `POST /api/logout`    | –    | End the session (not used by the UI).                                                                                                                                                                                                                                                                  |
| `GET /api/me`         | ✔   | Load progress and settings.                                                                                                                                                                                                                                                                            |
| `POST /api/answers`   | ✔   | Record answers (`[{ id, kind, ok }]`, at most 500 per request). Invalid entries (`id` not a two-letter string, unknown `kind`, `ok` not a boolean) are skipped instead of failing the batch.                                                                                                           |
| `PUT /api/settings`   | ✔   | Save game settings (regions, filter, `modes` = list of active game modes `map-name`, `mc-capital`, `map-flag`. Missing or invalid `modes` mean all three).                                                                                                                                             |
| `DELETE /api/stats`   | ✔   | Reset progress.                                                                                                                                                                                                                                                                                        |
| `DELETE /api/account` | ✔   | Delete the code and all associated data.                                                                                                                                                                                                                                                               |

## Static files

The server serves `site/` with `Cache-Control: no-cache` (revalidate on every load), except `/resources/flags/` and `/vendor/`, which
are cached for 7 days (`max-age=604800`, deliberately not `immutable`, as their URLs carry no version). All responses carry the
security headers listed under [Deployment](#deployment). Paths are confined to the site directory: `..` cannot leave it (404),
malformed %-escapes and null bytes give 400. (A 403 check remains in the code only as defence in depth.)

## Data and privacy

- Stored per account: a SHA-256 hash of the code, `created_at` and `last_seen` timestamps, the progress per country/category (correct,
  wrong, streak) and the game settings.
  Session tokens are stored as hashes only (cookie `session`, 30 days, at most **10 sessions per account** – the oldest ones are
  dropped when a new one starts).
  The code hash is an **unsalted SHA-256** of a purely numeric code (10^12 combinations), so it can be brute-forced offline if the
  database file leaks.
  Treat the database file, the Docker volume and all backups as secret: anyone who obtains them can recover codes and thereby read,
  change or delete the matching progress.
- **Cleanup**: at startup and hourly the server deletes accounts without any progress that were inactive for **30 days** (an account
  that only has saved settings but no stats counts as empty), and all other accounts inactive for **12 months**
  (`last_seen` is refreshed on login and at most once a day on authenticated requests). Deleting an account removes its stats, settings
  and sessions.
- **Rate limits** are kept in memory only; IP addresses are never stored. Per IP: 30 failed logins per 10 min, 120 successful logins
  per 10 min (code checks via `POST /api/pin/check` count like logins) and 30 new codes per hour (the last one is deliberately generous
  for shared networks such as schools or offices). IPv6 clients are counted per /64 prefix, IPv4-mapped addresses as their IPv4.
  Authenticated writes (POST/PUT/DELETE) are limited to 120 per minute per account and 600 per minute per IP.
  The counters live in memory (at most 100 000 buckets, least recently used dropped first) and reset on a server restart.
- *"Code & Spielstand löschen"* irrevocably removes everything belonging to a code; the browser then starts empty and creates a new
  code on the next write. Without a code it just resets the local state.
- The code is kept in the browser's `localStorage` (`meridian-code`) so the session can be renewed silently. Clearing site data or
  using another browser means a new, empty account unless you enter your code there.
  The code is stored there in plaintext: do not use the app on shared or public devices. To move to another device, copy the code from
  the account menu and enter it there.
- Switching codes (entering another code in the account menu and confirming *"Spielstand laden"*) only changes which code this browser
  uses; the progress of the previous code stays on the server until the cleanup removes it (see above).
- Updating the image with `--build` keeps the data volume; `docker compose down -v` deletes it.
- **Backup**:

  The database runs in WAL mode, so copy it only while the container is stopped (a lone `database.db` can miss recent writes):

  ```bash
  docker compose stop
  docker run --rm -v meridian-data:/data -v "$PWD":/b alpine sh -c 'cp /data/database.db* /b/'
  docker compose start
  ```

## Deployment

- Put the container behind a reverse proxy with HTTPS (Caddy, Traefik, nginx, …). `compose.yaml` publishes no port: the proxy (e.g.
  Traefik in Coolify) reaches port 8080 over the Docker network. If the proxy runs on the host instead, publish the port on
  `127.0.0.1`.
- `PROD=true` (set in `compose.yaml`; the server default is `false`, so outside Docker set it yourself) means exactly one
  TLS-terminating proxy in front: the session cookie gets the `Secure` flag and the rate limits use the **last** `X-Forwarded-For`
  entry, which must be a valid IP address (otherwise the socket address is used). The proxy must **append** the client address to
  `X-Forwarded-For`, not merely set it.
  Without `PROD` behind a proxy, all visitors share the proxy's IP and thus the same rate limits.
- The server sends these headers on every response: `Content-Security-Policy`, `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy` (camera, microphone, geolocation, … denied),
  `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: same-origin`. **`Strict-Transport-Security` (HSTS) is
  not sent by the app: the TLS-terminating proxy must add it.**
- The container is hardened in `compose.yaml`: read-only root filesystem (the server only writes to the `/data` volume; `/tmp` is a
  tmpfs), all capabilities dropped, `no-new-privileges`, `init: true`, memory limit 512 MB and at most 200 processes. The image also
  carries `LICENSE` in `/app`. The image has a `HEALTHCHECK` (HTTP request to `/`) and the server shuts down cleanly on `SIGTERM`/
  `SIGINT`.
- Explicit HTTP timeouts: 15 s for request headers, 30 s per request, 65 s keep-alive (above the 60 s upstream keep-alive of common
  proxies such as nginx).
- **CI:** `.github/workflows/ci.yml` runs the syntax check and a smoke test (start the server, load `/`, create a code) on Node 22 and
  24, and builds the Docker image, on every push and pull request.
- **Release:** start `.github/workflows/release.yml` by hand on GitHub and enter the version. It updates the version on `develop`, merges
  `develop` into `main` and creates the GitHub release.

## Security notes

Codes are **not passwords**; protection relies on rate limiting only.
The code is both identity and key: anyone who knows or guesses a code can read, change or delete that account's progress. As the number
of accounts grows, hitting *some* valid code by guessing becomes more realistic – hence codes have 12 digits. The app stores nothing
else worth protecting.

Limits of the rate limiting: it is per IP (IPv6: per /64) and in memory only. An attacker who controls an IPv6 prefix larger than /64
or a botnet can get around the per-IP limits, and all limits reset when the server restarts.

## Data and assets

All front-end assets are committed, so there is no build step. Sources:

| Path                                                           | Origin                                                                                                                                                          |
|----------------------------------------------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `site/resources/countries.json` (countries, capitals, regions) | Derived from `world-countries` (ODbL 1.0); German names and capitals are maintained by hand. The `region` keys are stored in user settings – do not rename them |
| `site/resources/map.json` (map geometry)                       | `world-atlas` (`countries-50m`, TopoJSON based on Natural Earth, public domain; ISC)                                                                            |
| `site/resources/flags/*.svg`                                   | `flag-icons` (`flags/4x3`, MIT)                                                                                                                                 |
| `site/vendor/*.min.js`                                         | `d3-array`, `d3-geo`, `topojson-client` (UMD builds)                                                                                                            |

To update flags, map or libraries, copy the new files from the respective npm package into `site/`.

## Development

```bash
npm run check   # syntax check of server and front-end
npm start       # run the server locally
```

There is no build step for the front-end; edit files in `site/` and reload.

## License

[MIT](LICENSE).
