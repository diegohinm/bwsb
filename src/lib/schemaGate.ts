import {
  checkSchemaCompatibility,
  describeIncompatibility,
  type SchemaCompatibility,
  type SchemaQuery,
} from "./schemaCompatibility.js";

/**
 * THE PROCESS'S VERDICT ON ITS DATABASE SCHEMA, held in memory.
 *
 *   off           never started in this process (tests, one-off scripts): the
 *                 gate takes no position and blocks nothing
 *   verifying     the boot check is running
 *   compatible    verified once; never re-checked, so a later database stall
 *                 cannot turn a healthy process unhealthy through this gate
 *   incompatible  the database lacks migrations or objects this build needs
 *   unreachable   the check could not query the database; retried
 *
 * The API serves /health from this state (no database round-trip per probe),
 * so a deploy whose schema is not verified never passes the platform's health
 * check and never receives traffic. The worker refuses to schedule anything
 * unless the state is compatible. Provider calls are refused while it is
 * incompatible (config/serviceRole.ts).
 *
 * While incompatible or unreachable the check is repeated every `retryMs`, so
 * a process that started before an operator applied the migrations becomes
 * compatible without a restart.
 */

export type SchemaGateStatus = "off" | "verifying" | "compatible" | "incompatible" | "unreachable";

export interface SchemaGateState {
  status: SchemaGateStatus;
  since: string;
  result?: SchemaCompatibility;
  /** First line of the last error, for logs and the operator endpoint only. */
  error?: string;
}

let state: SchemaGateState = { status: "off", since: new Date().toISOString() };
let timer: ReturnType<typeof setTimeout> | undefined;
let running: Promise<SchemaGateState> | undefined;
const readyCallbacks: Array<() => void> = [];

export class SchemaIncompatibleError extends Error {
  constructor(detail: string) {
    super(`Database schema is incompatible with this build: ${detail}`);
    this.name = "SchemaIncompatibleError";
  }
}

export function schemaGateState(): SchemaGateState {
  return state;
}

/** True when nothing should be blocked: the gate is off, or it verified the schema. */
export function schemaGatePermits(): boolean {
  return state.status === "off" || state.status === "compatible";
}

/** Throw while the gate holds a definitive incompatibility. */
export function assertSchemaNotIncompatible(): void {
  if (state.status === "incompatible") {
    throw new SchemaIncompatibleError(state.result ? describeIncompatibility(state.result) : "unknown");
  }
}

/** Run `fn` once the schema is verified compatible (immediately if it already is). */
export function onSchemaCompatible(fn: () => void): void {
  if (state.status === "compatible") {
    fn();
    return;
  }
  readyCallbacks.push(fn);
}

function setState(next: SchemaGateState): void {
  state = next;
  if (next.status === "compatible") {
    for (const fn of readyCallbacks.splice(0)) {
      try {
        fn();
      } catch (err) {
        console.error("[schema] callback after verification failed:", err instanceof Error ? err.message : err);
      }
    }
  }
}

export interface StartSchemaGateOptions {
  db: SchemaQuery;
  requireHistory: boolean;
  label: string;
  required?: string[];
  /** Re-check interval while incompatible or unreachable. */
  retryMs?: number;
  /** Seam for the check itself (tests). */
  check?: typeof checkSchemaCompatibility;
  log?: Pick<Console, "log" | "error">;
}

/**
 * Verify now, and keep verifying until compatible. Resolves with the state
 * after the FIRST check, whatever it is. Idempotent while a check is running.
 */
export function startSchemaGate(options: StartSchemaGateOptions): Promise<SchemaGateState> {
  if (running) return running;
  const retryMs = options.retryMs ?? 30_000;
  const check = options.check ?? checkSchemaCompatibility;
  const log = options.log ?? console;
  if (state.status === "off") setState({ status: "verifying", since: new Date().toISOString() });

  const once = async (): Promise<SchemaGateState> => {
    try {
      const result = await check(options.db, { required: options.required, requireHistory: options.requireHistory });
      if (result.compatible) {
        if (state.status !== "compatible") {
          log.log(
            `[schema] ${options.label}: database schema verified (${result.schemaVersion ?? "no history table"}; ` +
              `requires ${result.requiredVersion})`,
          );
        }
        setState({ status: "compatible", since: result.checkedAt, result });
      } else {
        log.error(`[schema] ${options.label}: NOT READY — ${describeIncompatibility(result)}. ` +
          "Apply the pending migrations (docs/DATA_INFRASTRUCTURE.md §7); nothing is migrated automatically.");
        setState({
          status: "incompatible",
          since: state.status === "incompatible" ? state.since : result.checkedAt,
          result,
        });
      }
    } catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).split("\n").find((l) => l.trim()) ?? "error";
      log.error(`[schema] ${options.label}: could not verify the database schema: ${error}`);
      setState({ status: "unreachable", since: new Date().toISOString(), error });
    }
    if (state.status !== "compatible") {
      timer = setTimeout(() => {
        void once();
      }, retryMs);
      timer.unref?.();
    }
    return state;
  };

  running = once().finally(() => {
    running = undefined;
  });
  return running;
}

/** Test seam: back to "off", timers and callbacks dropped. */
export function resetSchemaGateForTests(): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
  running = undefined;
  readyCallbacks.length = 0;
  state = { status: "off", since: new Date().toISOString() };
}

/** Test seam: force a state. */
export function setSchemaGateStateForTests(next: SchemaGateState): void {
  setState(next);
}

/** The Prisma adapter for the check: raw, parameterized, bounded on the server side. */
export function prismaSchemaQuery(client: {
  $transaction<T>(fn: (tx: { $queryRawUnsafe<R>(q: string, ...v: unknown[]): Promise<R> }) => Promise<T>, o: { maxWait: number; timeout: number }): Promise<T>;
}, timeoutMs = 10_000): SchemaQuery {
  return {
    query: <T>(sql: string, params: unknown[] = []) =>
      client.$transaction(
        async (tx) => {
          await tx.$queryRawUnsafe(`SELECT set_config('statement_timeout', $1, true)`, String(timeoutMs));
          return tx.$queryRawUnsafe<T[]>(sql, ...params);
        },
        { maxWait: timeoutMs, timeout: timeoutMs },
      ),
  };
}

/**
 * What the worker does with the schema gate's first verdict.
 *
 *   compatible    start the schedulers
 *   unreachable   start them once a retry verifies the schema (the gate keeps
 *                 checking; a database that comes back is the normal case)
 *   incompatible  start NOTHING and exit non-zero. No job loop, no retention,
 *                 no provider request, no queued job: every one of them would
 *                 fail against tables this database does not have (the
 *                 2026-12-30 incident). Exiting is what makes the platform see
 *                 it: the deploy fails and the previous instance keeps running.
 *
 * Called by worker.ts main(). It lives here, not in worker.ts, so tests can
 * exercise it without importing the worker entrypoint (which refuses to load
 * without database credentials). `exit` is called once, with the exit code.
 */
export function actOnSchemaVerdict(
  first: SchemaGateState,
  deps: { start: () => void; exit: (code: number) => void; whenCompatible?: (fn: () => void) => void },
): "started" | "waiting" | "refused" {
  if (first.status === "compatible") {
    deps.start();
    return "started";
  }
  if (first.status === "incompatible") {
    console.error(
      "[worker] REFUSING TO START: the database schema is older than this build. No job was scheduled. " +
        "Apply the pending migrations (docs/DATA_INFRASTRUCTURE.md §7), then deploy again.",
    );
    deps.exit(1);
    return "refused";
  }
  console.warn("[worker] database schema not verified yet — schedulers start once it is");
  (deps.whenCompatible ?? onSchemaCompatible)(() => {
    console.log("[worker] database schema verified — starting schedulers");
    deps.start();
  });
  return "waiting";
}
