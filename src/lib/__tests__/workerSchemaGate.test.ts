import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, describe, it } from "node:test";

// The verdict logic lives in lib/schemaGate.ts, not in the worker entrypoint:
// importing worker.ts would load config/requireConnectionEnv.ts, which (rightly)
// exits a process that has no database credentials. The test needs none.
import {
  actOnSchemaVerdict,
  resetSchemaGateForTests,
  setSchemaGateStateForTests,
  type SchemaGateState,
} from "../schemaGate.js";

/**
 * The worker and the schema gate: an incompatible database means NO job loop,
 * no retention run, no provider request and no queued job — and a non-zero exit
 * so the platform fails the deploy and keeps the previous instance.
 */
const at = (status: SchemaGateState["status"]): SchemaGateState => ({ status, since: new Date().toISOString() });

describe("worker boot against the schema gate", () => {
  afterEach(() => resetSchemaGateForTests());

  function quietly<T>(fn: () => T): T {
    const { error, warn, log } = console;
    console.error = console.warn = console.log = () => undefined;
    try {
      return fn();
    } finally {
      Object.assign(console, { error, warn, log });
    }
  }

  it("compatible: the schedulers start", () => {
    let starts = 0;
    const exits: number[] = [];
    const outcome = actOnSchemaVerdict(at("compatible"), { start: () => (starts += 1), exit: (c) => exits.push(c) });
    assert.equal(outcome, "started");
    assert.equal(starts, 1);
    assert.deepEqual(exits, []);
  });

  it("incompatible (the previous production schema): nothing is scheduled and the process exits 1", () => {
    let starts = 0;
    const exits: number[] = [];
    const outcome = quietly(() =>
      actOnSchemaVerdict(at("incompatible"), { start: () => (starts += 1), exit: (c) => exits.push(c) }),
    );
    assert.equal(outcome, "refused");
    assert.equal(starts, 0, "no scheduler, so no job, retention run or provider request");
    assert.deepEqual(exits, [1]);
  });

  it("unreachable: waits, and starts once a retry verifies the schema", () => {
    let starts = 0;
    const outcome = quietly(() =>
      actOnSchemaVerdict(at("unreachable"), { start: () => (starts += 1), exit: () => assert.fail("must not exit") }),
    );
    assert.equal(outcome, "waiting");
    assert.equal(starts, 0);
    quietly(() => setSchemaGateStateForTests(at("compatible")));
    assert.equal(starts, 1);
  });

  it("worker.ts runs the gate before startSchedulers and never migrates", async () => {
    const source = await readFile(new URL("../../worker.ts", import.meta.url), "utf8");
    const main = source.slice(source.indexOf("async function main()"));
    const gate = main.indexOf("startSchemaGate(");
    const act = main.indexOf("actOnSchemaVerdict(first");
    assert.ok(gate > 0 && act > gate, "main() verifies the schema, then acts on the verdict");
    assert.equal(main.slice(0, act).includes("startSchedulers()"), false, "no scheduler before the verdict");
    assert.doesNotMatch(source, /migrate deploy|db:setup/);
  });
});
