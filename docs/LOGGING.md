# Logging

Every bwsb process — `bwsb-api` (`dist/server.js`), `bwsb-worker`
(`dist/worker.js`), the Reddit worker (`dist/workers/redditWorker.js`) and the
standalone `npm run <job>` scripts — writes **one JSON object per line**:

- `stdout`: `trace` … `warn`
- `stderr`: `error`, `fatal`

There are no log files, transports or agents. The platform (Render, Docker)
collects both streams. The code is in `src/lib/logger.ts` (Pino) and
`src/middleware/requestLogging.ts` (pino-http).

The operator CLIs under `src/scripts/` (banbet audits, backfills, diagnostics)
are run by hand and still print plain text.

## Line format

```json
{"level":"info","time":"2026-12-15T11:51:27.533Z","service":"yolopulse-bwsb","role":"api","environment":"production","version":"1.0.15","commit":"abc1234","hostname":"srv-…","pid":1,"requestId":"9f1c…","method":"GET","route":"/api/tickers/:ticker","statusCode":200,"durationMs":12,"msg":"request completed"}
```

| Field | On | Meaning |
|---|---|---|
| `level` | every line | `fatal` `error` `warn` `info` `debug` `trace`, as text |
| `time` | every line | ISO-8601, UTC |
| `service` | every line | `yolopulse-bwsb` |
| `role` | every line | `SERVICE_ROLE`: `api`, `worker` or `all` |
| `environment` | every line | `NODE_ENV` |
| `version`, `commit` | every line | the running build (same values as `GET /version`) |
| `hostname`, `pid` | every line | which instance wrote it. Useful while an old and a new deploy overlap. |
| `requestId` | inside an HTTP request | see below |
| `jobName`, `jobRunId` | inside a job run | see below |
| `err` | errors | `type`, `message`, `stack`, `code`, `status`, `cause`. Text is redacted. |
| `msg` | every line | the message |

Existing `console.log/info/warn/error` calls are routed through the same logger,
so they get these fields too. Their text becomes `msg`, and an `Error` argument
becomes `err`. Prisma's `prisma:error` / `prisma:warn` output keeps its level.

## Levels: `LOG_LEVEL`

`LOG_LEVEL` = `fatal` | `error` | `warn` | `info` | `debug` | `trace` | `silent`.
It is case-insensitive. If it is unset or blank, the default for `NODE_ENV`
applies:

| `NODE_ENV` | default | why |
|---|---|---|
| `production` | `info` | no debug detail in the deployed logs by accident |
| `development` | `debug` | local terminal, where detail is the point |
| `test` | `warn` | quiet test runs that still show what went wrong |

Render sets `NODE_ENV=production` on both services, so they log at `info`
unless `LOG_LEVEL` says otherwise.

**Any other value stops the process at startup.** The error names the variable,
and that one message is plain text because it comes before the logger exists.
For example, `verbose` is rejected rather than silently treated as something
else.

Set it per service (API and worker separately). A level change needs a restart.

## Request correlation

- Each request gets a request ID. If the caller sends an `X-Request-Id` header
  containing only `A–Z a–z 0–9 . _ : -` and at most 128 characters, that value
  is used. Otherwise a new UUID is generated. Spaces, quotes, oversized or
  repeated headers are never trusted.
- The ID is returned in the **`X-Request-Id` response header**. It is also on
  every line written while the request is handled: route code, services,
  bridged `console.*` calls and the error line.
- One access line is written when the response finishes:
  `msg: "request completed"` (or `"request failed"` for a 5xx). It contains
  `method`, `route`, `statusCode` and `durationMs`. The level is `info` below
  400, `warn` for 4xx and `error` for 5xx.
- An unhandled route error is logged **once**, with its stack, as
  `msg: "unhandled request error"` with `requestId` and `route`. The client
  only receives `{"error":"Internal server error"}`.
- `route` is the matched Express pattern, such as
  `/api/arena/banbets/user/:handle`, never the raw path. The set of patterns is
  bounded, and raw paths can contain Reddit handles. Requests that match no
  route get `route: "unmatched"` plus a redacted `path` (no query string,
  truncated).
- The health probes get no access line: `GET`/`HEAD /health` (liveness:
  Render's `healthCheckPath`, the Docker healthcheck) and `GET`/`HEAD
  /health/ready` (readiness: deploy smoke tests, uptime monitors), with or
  without a trailing slash or query string. They are polled on a timer, and a
  line per probe would bury everything else. They still get a request ID. An
  error inside one is still logged as an `"unhandled request error"`, and a
  failed readiness check logs its own cause
  (`"[health] database readiness check failed: …"`, level `error`).
- `/health/metrics` is not a probe. It is operator-only, so its access lines are
  kept (a `403` there is worth seeing).

To trace a user-reported failure, get the `X-Request-Id` from the response.
It is visible in the browser DevTools Network tab. Then search the logs for
that value.

## Job correlation

Every scheduled tick, standalone job execution and Reddit worker cycle gets a
`jobRunId` (UUID). Every line written for it carries that `jobRunId` and the
`jobName` (`arcticShiftCycle` for the Reddit worker). The ID is assigned
before the overlap check and the lease, so the lease lines below share it with
the job's own lines. The outcome is one of these lines:

- `"job completed"` (info): `status` (`success`, `success_without_change`,
  `skipped_market_closed`), `durationMs` and the job's `metadata`
- `"job failed"` (error): `status: "error"`, `durationMs` and `err`
- `"job skipped: previous run still active"` (warn): an overlapping tick
- `"job skipped: another worker instance holds its lease"` (info) and
  `"job not run: could not acquire its lease"` (error): an exclusive job's tick
  that did not run

Lease lines for an exclusive job that did run: `"could not renew job lease"`
(warn), `"job lease lost — stopping the run"` (error, with `reason`) and
`"could not release job lease; it will expire"` (warn). The Reddit worker's
lease skip and release-failure lines are tagged the same way.

`"job scheduled"` (info, once per job at boot, with `intervalSeconds`) is the
only job line without a `jobRunId`, because it is not part of a run.

To follow one run in Render, search for its `jobRunId`. To find runs that lost
their lease, search for `"job lease lost"` and then search for that line's
`jobRunId`.

The `worker_runs` table is still written exactly as before. Its `errorMessage`
uses the same redaction as the log.

## What is never logged

- Request and response headers. This covers `Cookie`/`Set-Cookie`,
  `Authorization`, `x-admin-secret` and the worker secret header.
- Query strings (for example OAuth `code`/`state`), request and response
  bodies, client IP addresses, user agents, user IDs and path parameters.
- Error properties other than the whitelist above. HTTP clients and database
  drivers keep request configs and connection details there.

The following are redacted wherever they appear:

- **Structured fields by name**: `password`, `token`, `accessToken`,
  `refreshToken`, `secret`, `clientSecret`, `apiKey`, `authorization`,
  `cookie`, `set-cookie`, `email`, `databaseUrl`, `connectionString` and
  similar, plus any `headers`, `body` and `req.query` object. Beyond that fixed
  list, any key at any depth whose name ends in a credential word (`…password`,
  `…secret`, `…token`, `…api_key`/`…-api-key`, `…cookie`, `…authorization`,
  `…credentials`, `…connection_string`, `…database_url`, `dsn`) is censored
  too, in any casing or separator (`client_secret`, `x-api-key`). The value
  becomes `"[REDACTED]"`. Counters such as `tokensExpired` are not affected.
- **Structured field values**: every string value, at any depth, gets the
  free-text rules below. So a connection string or a token under an innocent
  key (`{ "target": "postgres://…" }`) is still redacted. An `Error` nested
  anywhere goes through the same whitelist as `err`. Nesting deeper than six
  levels is written as `"[Truncated]"` instead of being written unchecked.
- **Free text** (messages, including one taken from a logged error, error
  messages, stacks, `console.*` output, string field values):
  - passwords inside connection URLs (`postgres://user:[REDACTED]@host`)
  - `Bearer`/`Basic` credentials
  - JWTs
  - `key=value` / `key: value` pairs whose key names a secret (`password`,
    `secret`, `token`, `api_key`, `authorization`, `cookie`, …)
  - OAuth `code`/`state` query parameters
  - e-mail addresses (`[REDACTED_EMAIL]`)

Redaction is a safety net, not a licence. New code should not put secrets or
personal data into log calls in the first place.

## Metrics

Logging does not change metrics. The in-process counters in `src/lib/metrics.ts`
and `GET /health/metrics` are unchanged. No log field or metric key is built
from request IDs, raw paths or user input.

## Seeing the logs in Render

This is how to read the logs without changing anything on the platform. The
steps describe the Render dashboard as documented by Render. They were not
exercised against the live account from this repository, so confirm the exact
menu names there.

1. Open the Render Dashboard and select the service: **bwsb-api** (web service)
   or **bwsb-worker** (background worker). Each service has its own log.
2. Open the **Logs** tab. It live-tails stdout and stderr of every running
   instance. Use the time-range selector to look back, within the retention of
   the workspace's plan.
3. Use the search box with plain text. Every line is JSON, so these work:
   - one request: the `X-Request-Id` value, e.g. `9f1c2b7e-…`
   - errors only: `"level":"error"`
   - one job run: the `jobRunId` value. All runs of a job: `"jobName":"syncWsbBanbets"`
   - failing jobs: `"job failed"`
   - slow or failing endpoints: `"route":"/api/tickers/:ticker"`, `"statusCode":500`
   - one deploy: `"commit":"abc1234"`. One instance: its `hostname`.
4. If the service runs more than one instance, the instance filter (or the
   `hostname` field) separates them.
5. To change verbosity, set `LOG_LEVEL` in the service's **Environment**
   settings. Saving triggers a redeploy. Use `debug` only temporarily.

The Render CLI can also stream a service's logs (`render logs`; run
`render logs --help` for the current flags). Longer retention or shipping to
another system is configured in Render as a log stream. That is a platform
setting and is not configured from this repository.

## Locally

- `npm run dev` / `npm run dev:worker`: the same JSON on the terminal. To make
  it readable, pipe it through any JSON line viewer (e.g. `| jq -c .`).
- Docker Compose: `docker compose logs -f api`. See [DOCKER.md](DOCKER.md).
- Tests: `npm test` covers the format, level filtering, redaction, request and
  job correlation (`src/lib/__tests__/logger.test.ts`,
  `src/lib/__tests__/jobLogging.test.ts`,
  `src/workers/reddit/__tests__/cycleLogging.test.ts`,
  `src/middleware/__tests__/requestLogging.test.ts`,
  `src/config/__tests__/logLevel.test.ts`).
