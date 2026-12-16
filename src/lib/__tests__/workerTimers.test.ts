import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const worker = readFileSync(resolve(SRC, "worker.ts"), "utf8");

/**
 * "Stop taking work" on SIGTERM means every clock the worker started is
 * stopped, not just the job loops. A timer kept in a local `const` cannot be
 * cleared by stopSchedulers() and keeps firing (e.g. calling the API) for the
 * whole drain window.
 *
 * Source-level because importing src/worker.ts pulls in every job and provider;
 * starting the schedulers for real would run them.
 */
describe("worker timers", () => {
  const stopBody = worker.slice(worker.indexOf("export function stopSchedulers"));

  it("keeps every interval in a module variable", () => {
    const local = worker.match(/\b(?:const|let)\s+\w+\s*=\s*setInterval\(/g) ?? [];
    assert.deepEqual(local, [], "an interval held in a local cannot be stopped on shutdown");
  });

  it("clears every interval in stopSchedulers", () => {
    const assigned = [...worker.matchAll(/(\w+)\s*=\s*setInterval\(/g)].map((m) => m[1]);
    assert.ok(assigned.length > 0, "expected the worker to start at least one interval");
    for (const name of assigned) {
      assert.match(
        stopBody,
        new RegExp(`clearInterval\\(${name}\\)`),
        `${name} is started but never cleared by stopSchedulers()`,
      );
    }
  });
});
