# YOLOPulse

YOLOPulse is an external web application for organizing public retail investing discussions into aggregated, read-only market intelligence dashboards.

The project is currently in development/testing.

## Purpose

YOLOPulse helps users track public market discussion activity from investing-related online communities. The app focuses on aggregated analytics such as ticker mentions, public sentiment, structured bet activity, and retail attention trends.

The app is informational only and does not provide investment advice.

## Key Features

- Public market discussion dashboards
- Aggregated ticker mention tracking
- Public sentiment and stance indicators
- Structured bet activity tracking
- Retail attention trend detection
- Ticker pages
- Watchlists
- Alerts
- Virtual paper-trading portfolios
- Rankings and competitions

## Data providers

YOLOPulse never scrapes Reddit. Public discussion data is retrieved server-side
from swappable third-party providers, selected entirely through environment
variables:

| Domain | Variable | Options |
|---|---|---|
| Reddit posts/comments | `REDDIT_DATA_MODE` | `mindcase`, `arctic_shift`, `hybrid`, `fallback` |
| Subreddit Pulse | `SOCIAL_DATA_PROVIDER` | `mock`, `mindcase`, `brandwatch`, `reddit_official`, `off` |
| Market data | `MARKET_DATA_PROVIDER` | `mock`, `databento`, `polygon`, `alpaca`, `twelvedata` |

`hybrid` queries every enabled Reddit provider and merges the results,
de-duplicated by Reddit id; `fallback` uses a secondary provider only when the
primary is rate-limited, times out, errors or returns nothing. Switching
between them requires no code change — see
[`src/providers/reddit/README.md`](src/providers/reddit/README.md) and
`.env.example`.

Two processes run from this repo. **Only the worker** (`npm run worker`) calls
an upstream provider; the API (`npm start`) reads PostgreSQL and the frontend
reads the API. Provider API keys exist only in the worker's environment, and
the boundary is enforced in code, not just documented. If every provider is
unavailable the app continues serving the most recent stored data.

## Email (verification links + password resets)

Signup is link-first: the user submits an address, receives a one-time link, and
sets their password on that page. That only works if the backend can actually
send mail, so the endpoint reports a delivery failure instead of pretending the
message went out — `POST /auth/email/start` answers **502** when the mail server
refuses it, and **200** only after the message was accepted.

### Local development

Nothing to configure. With `DEV_EMAIL_MODE=true` (the default) the email is
printed to the backend console with its token redacted, and the full link is kept
in an in-memory dev outbox (`GET /auth/dev/last-email?email=<address>`), so the
whole flow is testable without SMTP.

### Gmail / Google Workspace

Gmail refuses a normal account password over SMTP — it answers
`535-5.7.8 Username and Password not accepted` even when the password is
correct. You need an **App Password**:

1. Turn on **2-Step Verification** on the sending account:
   <https://myaccount.google.com/signinoptions/twosv>
   (App Passwords do not exist until 2FA is on.)
2. Create an App Password — choose *Mail* and name the device:
   <https://myaccount.google.com/apppasswords>
3. Google shows **16 characters in four groups**, e.g. `abcd efgh ijkl mnop`.
   Copy them into `SMTP_PASSWORD`. The spaces are presentation only; the backend
   strips them, but storing it without spaces is clearer.
4. **Restart the backend.** `.env` is read once at startup, so an edited value
   does nothing until the process restarts.

```env
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=you@yourdomain.com
SMTP_PASSWORD=abcdefghijklmnop
SMTP_FROM=YOLOPulse <you@yourdomain.com>
DEV_EMAIL_MODE=false
```

Notes:

- **Port and TLS go together.** 465 is implicit TLS (`SMTP_SECURE=true`); 587 is
  STARTTLS (`SMTP_SECURE=false`). Leave `SMTP_SECURE` blank and the correct
  value is derived from the port. 465 with `secure=false` will hang.
- **`SMTP_FROM` must be the authenticated account** or an alias Google allows it
  to send as. An unrelated address is rewritten or rejected.
- `SMTP_PASS` and `EMAIL_FROM` are still accepted as older names for
  `SMTP_PASSWORD` and `SMTP_FROM`.

### Checking the configuration

The backend verifies SMTP once at startup and prints the result. It never prints
the password — only whether one is set and how long it is, which is exactly what
distinguishes a correct 16-character app password from a pasted 19-character one:

```
[email] SMTP ready { host: 'smtp.gmail.com', port: 465, secure: true,
                     user: 'you@yourdomain.com', passwordConfigured: true,
                     passwordLength: 16, consoleMode: false }
```

A failure is logged as `[email] SMTP verification FAILED` with the SMTP `code`,
`responseCode` and `command`. It never blocks startup: a broken mail
configuration must not take the whole API down.

## Reddit Integration

YOLOPulse is an external web app, not a Reddit-hosted Devvit app.

The app intends to use Reddit OAuth only for optional user sign-in.

Requested OAuth scope:

```text
identity
```

## Versioning

bwsb follows Semantic Versioning — `MAJOR.MINOR.PATCH` — independently of the
frontend (fwsb keeps its own version and tags).

| Part | Lives in | Changed by |
|---|---|---|
| `MAJOR`, `MINOR` | [`version.json`](version.json) | you, by hand, in a normal commit |
| `PATCH` | git tags `vMAJOR.MINOR.PATCH` | CI, automatically, on every push to `main` |

### How a version is assigned

On every push to `main`, the **Generate Version** job of
[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs
[`scripts/assign-version.mjs`](scripts/assign-version.mjs), which:

1. reads `major`/`minor` from `version.json` *as committed in that push*;
2. lists the repository's `v*` tags;
3. if the commit already has a `vMAJOR.MINOR.*` tag — a re-run — reuses it;
4. otherwise tags it `vMAJOR.MINOR.<highest patch + 1>`, or `.0` for a new
   `MAJOR.MINOR`, and pushes the tag.

Nothing is committed, so nothing re-triggers the workflow. Tagging runs are
serialized (`concurrency: semver-tagging`), and a tag push never overwrites an
existing tag: if two runs ever claim the same number, the loser re-reads the
tags and takes the next one. The version is the job's `version` output and
appears in the run's job summary. **Deploy Production** needs it as well as
every validation job, and both Render deploy hooks pass `ref=<sha>`, so the API
and the Worker build exactly the commit that passed CI.

A tag records the version *assigned* to a commit — not a successful deployment.

Deploy order, database migrations (backups, expand/contract, irreversible
changes) and rollback of the API, worker, frontend and database:
[`docs/RELEASE.md`](docs/RELEASE.md).

### Changing MAJOR or MINOR

Edit `version.json` and push to `main`:

```json
{
  "major": 1,
  "minor": 1
}
```

That push becomes `v1.1.0`, the following ones `v1.1.1`, `v1.1.2`, … Never add a
`patch` field (the scripts reject it), and do not lower the numbers below a
series that already exists (CI warns). The workflow run number is deliberately
not used as the patch: it could never restart at 0.

`npm run version:assign -- --dry-run` shows what CI would assign to `HEAD`
without pushing anything.

### Which version a build reports

`npm run build` runs [`scripts/generate-version.mjs`](scripts/generate-version.mjs)
before `tsc`. It identifies the version of the **exact commit being compiled**
and writes `dist/build-info.json` (application, version, commit SHA, build
date). The compiled API and worker read that file, so they report the code they
are actually running — not the latest tag on GitHub. The version is taken from:

1. a `vMAJOR.MINOR.*` tag on the commit among the local tags; otherwise
2. on CI / Render / Vercel only, the remote's tags: `git ls-remote` on `origin`,
   then on `https://github.com/<owner>/<repo>.git` (from `RENDER_GIT_REPO_SLUG`
   or `GITHUB_REPOSITORY`). Render clones shallowly and without tags, and may
   not keep `.git` at all, which is why this step exists; otherwise
3. a **development version**, `MAJOR.MINOR.0-dev+<sha7>`. Builds never create a
   tag or bump anything.

Under `npm run dev` (tsx) nothing is compiled, so the API reports
`MAJOR.MINOR.0-dev+<sha7>` from `version.json` and the checkout's commit.

**Docker.** `.dockerignore` excludes `.git`, so an image build cannot ask git.
Pass the metadata as build arguments instead (the Dockerfile's `ARG`s reach
`npm run build` as environment variables):

```bash
docker build --build-arg GIT_COMMIT="$(git rev-parse HEAD)" --build-arg APP_VERSION=1.0.15 .
```

With Docker Compose the same args are read from the shell
(`GIT_COMMIT="$(git rev-parse HEAD)" docker compose build`); see
[`docs/DOCKER.md`](docs/DOCKER.md) for running the API and workers locally.

`GIT_COMMIT` replaces `git rev-parse HEAD` (the version is still read from that
commit's tag unless `APP_VERSION` is given too); `APP_VERSION` is used as-is,
with no tag lookup, and needs a commit. The Dockerfile defaults `unknown` and
`dev` mean "not provided" and fall back to the steps above, which yields
`MAJOR.MINOR.0-dev` inside an image. Any other value must be a full commit SHA
and a `MAJOR.MINOR.PATCH` (optionally `v`-prefixed) in the `version.json`
series, or the build fails.

Optional build-time variables:

| Variable | Purpose |
|---|---|
| `GIT_COMMIT` | Full SHA of the commit being built; takes precedence over git (Docker) |
| `APP_VERSION` | Release version CI assigned to that commit; takes precedence over tags (Docker) |
| `VERSION_REMOTE_LOOKUP` | `true` / `false`: force or skip step 2 (default: on in CI, Render and Vercel; off locally) |
| `VERSION_GITHUB_TOKEN` | Read-only token (fine-grained, *Contents: read*) for step 2 — only needed if this repository becomes private |
| `EXPECTED_APP_VERSION` | Fail the build unless it resolves to exactly this version |

None of these, nor any other secret, is ever written to the metadata.

### Checking versions

- **HTTP:** `GET /version` — public, no authentication, `Cache-Control: no-store`,
  and allowed by the existing CORS policy for `FRONTEND_ORIGIN`:

  ```json
  { "application": "bwsb", "version": "1.0.15", "commit": "abc1234", "buildDate": "2026-12-02T18:00:00Z" }
  ```

- **Logs:** at startup the API prints `[API] Version: bwsb v1.0.15 (commit abc1234, built …)`
  and the worker `[worker] Version: …`.
- **Locally:** `npm run version:show` prints what a build of the current checkout
  would report (run `git fetch --tags` first to see released versions).
- **History:** `git tag --list "v*" --sort=-v:refname`, or the repository's Tags page.
