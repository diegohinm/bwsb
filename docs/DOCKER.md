# Docker Compose (local)

`compose.yaml` runs the backend's processes from **one** image built by the
multi-stage `Dockerfile`: `api` and `jobs-worker` are Render's `bwsb-api` and
`bwsb-worker`; `reddit-worker` is the standalone Arctic Shift loop, which has no
Render service. Production does not run this image; how releases and rollbacks
work on Render, Vercel and Supabase is in [RELEASE.md](RELEASE.md).

| Service | Command | Ports | Starts with `docker compose up`? |
|---|---|---|---|
| `api` | `node dist/server.js` | `127.0.0.1:8081 → 3000` | yes |
| `jobs-worker` | `node dist/worker.js` | none | no — profile `workers` |
| `reddit-worker` | `node dist/workers/redditWorker.js` | none | no — profile `workers` |

Only `api` has a `build:` section; both workers run the image it builds
(`bwsb:local`, or `$BWSB_IMAGE`), so one build produces one image.

## First-time setup

```bash
cp .env.docker.example .env.docker   # then fill in the TEST Supabase project
```

`.env.docker` is ignored by git and by the build context. It reaches the
containers at runtime only (`env_file`, `format: raw` — values are passed
literally, so a `$` in a password is safe). Compose itself sets the per-process
values: `SERVICE_ROLE` (`api` / `worker`), `PORT=3000` and, for the workers,
`API_INTERNAL_URL=http://api:3000`.

> Use test services only. The template keeps every provider on `mock`/`none`,
> every ingestion flag off and `WORKER_INTERNAL_SECRET` empty.

## Commands

All commands run from `bwsb/`.

### 1. Validate the configuration

```bash
docker compose config --quiet                          # exit 0 = valid
docker compose config --services                       # api
docker compose --profile workers config --services     # api, jobs-worker, reddit-worker
```

Do not share the output of a plain `docker compose config`: it prints the
resolved environment, including the values from `.env.docker`.

### 2. Build the image with git metadata

`.git` is not in the build context, so the commit and version are passed as
build args to `scripts/generate-version.mjs` (see the README, *Versioning*).
The build never creates a tag or increments anything.

Bash:

```bash
GIT_COMMIT="$(git rev-parse HEAD)" docker compose build
```

PowerShell:

```powershell
$env:GIT_COMMIT = git rev-parse HEAD
docker compose build
Remove-Item Env:GIT_COMMIT
```

This reports `MAJOR.MINOR.0-dev+<sha7>`. To build a **release** image, the
working tree must be clean and `HEAD` must carry the version tag CI assigned:

```bash
git fetch --tags
GIT_COMMIT="$(git rev-parse HEAD)" \
APP_VERSION="$(git describe --tags --exact-match --match 'v*' HEAD)" \
docker compose build
```

```powershell
git fetch --tags
$env:GIT_COMMIT = git rev-parse HEAD
$env:APP_VERSION = git describe --tags --exact-match --match "v*" HEAD
docker compose build
Remove-Item Env:GIT_COMMIT, Env:APP_VERSION
```

An `APP_VERSION` outside the `version.json` series, or a malformed
`GIT_COMMIT`, fails the build. Check the result without starting anything:

```bash
docker image inspect bwsb:local --format '{{json .Config.Labels}}'
docker run --rm --entrypoint cat bwsb:local dist/build-info.json
```

Build first, then start: `docker compose up --build` builds with whatever
`GIT_COMMIT`/`APP_VERSION` the current shell has, i.e. `unknown`/`dev` if unset.

### 3. Start the API only

```bash
docker compose up -d
curl http://127.0.0.1:8081/health
curl http://127.0.0.1:8081/version
```

### 4. Start workers selectively

```bash
docker compose up -d jobs-worker      # also starts api (depends_on, healthy)
docker compose up -d reddit-worker
```

Naming a service starts it even though its profile is inactive. With the
template's settings `reddit-worker` exits 1 at once
(`ARCTIC_SHIFT_ENABLED is not true — refusing to start`), by design.

### 5. Start everything

```bash
docker compose --profile workers up -d
```

### 6. Status

```bash
docker compose ps                         # running services of active profiles
docker compose --profile workers ps -a    # every service, including stopped/exited
```

### 7. Logs

```bash
docker compose logs -f api
docker compose logs -f jobs-worker
docker compose logs --tail 100 --since 10m reddit-worker
```

Logs are rotated (json-file, 3 × 10 MB per container). Every process writes one
JSON object per line (errors on stderr); fields, redaction and request/job
correlation are described in [LOGGING.md](LOGGING.md). To follow one request:
`docker compose logs api | grep '"requestId":"<X-Request-Id value>"'`.

### 8. Stop one service

```bash
docker compose stop jobs-worker
```

### 9. Restart a service

```bash
docker compose restart api
```

### 10. Rebuild and recreate

```bash
GIT_COMMIT="$(git rev-parse HEAD)" docker compose build
docker compose up -d                       # recreates api if the image changed
docker compose up -d --force-recreate api  # recreate even if nothing changed
docker compose up -d jobs-worker           # recreate a running worker by name
```

### 11. Stop and remove everything

```bash
docker compose --profile workers down
docker image rm bwsb:local                 # optional: the image too
```

Pass `--profile workers`: without it `down` ignores worker containers, and
the network they are still attached to cannot be removed. There are no
volumes to remove.

## Health

Three separate questions, answered separately:

| Question | How to check | Used by |
|---|---|---|
| Is the process alive? | `docker compose ps` (state, exit code) | restart policy |
| Does it serve HTTP? | `GET /health` (no DB, no provider) | image `HEALTHCHECK` and the `api` healthcheck (disabled for the workers, which serve no HTTP) |
| Can it reach the database? | `GET /health/ready` (`SELECT 1`, 3 s timeout, cached 5 s) | humans, smoke tests |

`/health/ready` answers `200 {"status":"ready"}` or `503 {"status":"unavailable"}`.
It is deliberately not the container health check: a slow database must not
turn into restarts.

Workers listen on no port, and none is published to check them:

- **Process**: `docker compose --profile workers ps -a` — `running`, or
  `exited (N)` with its logs.
- **Work done**: every job execution writes a `worker_runs` row;
  `GET http://127.0.0.1:8081/api/ingestion/status` reports them through the API
  (the image runs with `NODE_ENV=production`, so send `x-admin-secret`).
- **Startup**: `docker compose logs jobs-worker` shows `[worker] database
  reachable`, the version line and `[worker] ready.`

Restart policies: `api` `on-failure:5`, `jobs-worker` `on-failure:3`,
`reddit-worker` `no`. A crash is retried a bounded number of times; a
misconfiguration ends as `Exited (1)` instead of looping; a clean stop
(`exit 0`) is never restarted.

## Design notes

- **Network**: one bridge network, `bwsb_backend`. Containers resolve each other
  by service name (`http://api:3000`); outbound traffic to Supabase works as
  usual. Only `api` publishes a port, on loopback only.
- **Volumes**: none. The API and workers are stateless: sessions, worker state
  (including the Arctic Shift lease) and uploads (avatars, via Supabase
  Storage) live in Supabase, and logs go to stdout. There is no local Postgres.
- **Image**: Node 22 on Debian 13 slim, with Debian security updates applied at
  build time. Builder and runtime share that base, so the Prisma engine
  generated in the builder (`debian-openssl-3.0.x`) is the one the runtime
  loads. The runtime holds `dist/`, `package.json` and the runtime packages
  only: devDependencies, the Prisma CLI and TypeScript are pruned, and npm,
  npx, yarn and corepack are removed (about 560 MB unpacked, 136 MB
  compressed). Scan it with
  `trivy image --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed bwsb:local`.
- **Hardening**: user `node` (UID 1000), read-only root filesystem with an
  in-memory `/tmp`, all Linux capabilities dropped, `no-new-privileges`, and
  `init: true` so SIGTERM reaches node's shutdown handlers.
- **Secrets**: never in the image. `.env*` is excluded from the build context,
  no secret is passed as `ARG`/`ENV`, and `.env.docker` is read at runtime. To
  check an image: `docker history --no-trunc bwsb:local` lists only the base
  and runtime stages (the builder stage and its build args are discarded), and
  `docker image inspect bwsb:local` shows `NODE_ENV=production` and `PORT=3000`
  as the only application variables, plus the commit/version labels.
- **Cost safety**: `SERVICE_ROLE=api` blocks provider calls in the API process.
  The workers only run when started by hand, and even then, with the template:
  providers are `mock`/`none`, no provider key is present, every ingestion flag
  is off, and without `WORKER_INTERNAL_SECRET` the Reddit sync jobs cannot
  verify their scope and stay paused.
- **Registry later**: `BWSB_IMAGE=<registry>/bwsb:<version> docker compose build`
  names the image for a registry without editing `compose.yaml`.

## Troubleshooting

- **`The "…" variable is not set` warnings.** Compose reads the project's
  `.env` (the `npm run dev` file) for interpolation, and expands `$` inside its
  unquoted values. They do not reach the containers. Single-quote the value
  in `.env` (dotenv reads it identically), or set `COMPOSE_DISABLE_ENV_FILE=1`
  in the shell.
- **`env file .env.docker not found`.** Copy `.env.docker.example` first.
- **Port 8081 in use.** Something else is bound to it; stop it, or change the
  host side of `127.0.0.1:8081:3000`.
