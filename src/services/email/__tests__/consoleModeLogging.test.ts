import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { format } from "node:util";

import { sendPasswordResetEmail, sendVerificationEmail } from "../email.service.js";
import { clearDevOutbox, latestDevEmailFor } from "../devOutbox.js";

/**
 * Console email mode (DEV_EMAIL_MODE, local and CI only) must not put a live
 * one-time token in the log. The token is a bearer credential: whoever reads
 * the log line can set the account's password. The link stays reachable through
 * the in-memory dev outbox, which is what the auth integration suite and the
 * E2E helpers read.
 *
 * Nothing here relies on lib/installLogging: the integration runner prints
 * plain console output, so the redaction has to happen before console.info.
 */

const TOKEN = "dGhpcy1pcy1hLW9uZS10aW1lLXRva2VuLWZvci10ZXN0cw";
const saved: Record<string, string | undefined> = {};
let lines: string[] = [];
let restore: Array<() => void> = [];

beforeEach(() => {
  for (const key of ["NODE_ENV", "DEV_EMAIL_MODE"]) saved[key] = process.env[key];
  process.env.NODE_ENV = "test";
  process.env.DEV_EMAIL_MODE = "true";
  clearDevOutbox();
  lines = [];
  restore = (["log", "info", "warn", "error", "debug"] as const).map((method) => {
    const original = console[method];
    console[method] = (...args: unknown[]) => {
      lines.push(format(...args));
    };
    return () => {
      console[method] = original;
    };
  });
});

afterEach(() => {
  for (const undo of restore) undo();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearDevOutbox();
});

describe("console email mode", () => {
  for (const [name, send, path] of [
    ["verification", sendVerificationEmail, "/set-password"],
    ["password reset", sendPasswordResetEmail, "/reset-password"],
  ] as const) {
    it(`never prints the ${name} token, and keeps the full link in the dev outbox`, async () => {
      const link = `http://localhost:5173${path}?token=${TOKEN}`;

      await send("ci-user@example.com", link);

      const printed = lines.join("\n");
      assert.ok(lines.length > 0, "console mode still reports the message");
      assert.ok(!printed.includes(TOKEN), `the token leaked into the console output:\n${printed}`);
      assert.match(printed, new RegExp(`${path}\\?token=\\[REDACTED\\]`));
      assert.equal(latestDevEmailFor("ci-user@example.com")?.link, link);
    });
  }
});
