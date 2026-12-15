import { z } from "zod";

/**
 * LOG_LEVEL — the minimum severity this process writes.
 *
 * Exactly pino's level names plus `silent`. Anything else is a typo, and a
 * typo here is dangerous in both directions: silently falling back to `info`
 * hides the debug output someone asked for, and silently accepting `verbose`
 * as "everything" is not something pino can do. So an unknown value fails env
 * validation and the process refuses to start, naming the variable.
 *
 * Case and surrounding whitespace are ignored (`INFO`, ` warn `); blank or
 * unset means the default for the process's NODE_ENV (`defaultLogLevel`).
 */
export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export type NodeEnv = "development" | "test" | "production";

/**
 * The level used when LOG_LEVEL is unset or blank:
 *   production   info   — never debug detail by accident in the deployed logs
 *   development  debug  — the local terminal, where detail is the point
 *   test         warn   — test runs stay quiet but still show what went wrong
 */
export const DEFAULT_LOG_LEVELS: Readonly<Record<NodeEnv, LogLevel>> = {
  production: "info",
  development: "debug",
  test: "warn",
};

export function defaultLogLevel(nodeEnv: NodeEnv): LogLevel {
  return DEFAULT_LOG_LEVELS[nodeEnv];
}

/** Parses LOG_LEVEL; `undefined` when unset or blank (see `defaultLogLevel`). */
export const logLevelSchema = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const normalized = value.trim().toLowerCase();
    return normalized === "" ? undefined : normalized;
  },
  z.enum(LOG_LEVELS).optional(),
);
