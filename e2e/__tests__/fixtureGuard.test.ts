import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fixtureRefusals } from "../fixtureGuard.js";

const LOCAL = "postgresql://postgres:pw@127.0.0.1:55434/e2e";

describe("fixtureRefusals: E2E fixtures only ever reach a database on this machine", () => {
  it("allows an explicit run against loopback", () => {
    assert.deepEqual(fixtureRefusals({ E2E_FIXTURES: "1", DATABASE_URL: LOCAL }), []);
    assert.deepEqual(
      fixtureRefusals({ E2E_FIXTURES: "1", DATABASE_URL: "postgresql://u:p@localhost:5432/x", NODE_ENV: "test" }),
      [],
    );
  });

  it("refuses without the explicit opt-in", () => {
    assert.match(fixtureRefusals({ DATABASE_URL: LOCAL }).join(), /E2E_FIXTURES=1/);
    assert.match(fixtureRefusals({ E2E_FIXTURES: "true", DATABASE_URL: LOCAL }).join(), /E2E_FIXTURES=1/);
  });

  it("refuses in production even on loopback", () => {
    assert.match(
      fixtureRefusals({ E2E_FIXTURES: "1", DATABASE_URL: LOCAL, NODE_ENV: "production" }).join(),
      /production/,
    );
  });

  it("refuses any remote, pooled or unparseable database, and never echoes the URL", () => {
    for (const url of [
      "postgresql://postgres.ref:secret@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
      "postgresql://u:secret@db.example.com:5432/app",
      "postgresql://u:secret@127.0.0.1.example.com:5432/app",
      "not a url",
      "",
    ]) {
      const reasons = fixtureRefusals({ E2E_FIXTURES: "1", DATABASE_URL: url });
      assert.equal(reasons.length, 1, url);
      assert.doesNotMatch(reasons.join(), /secret/);
    }
    assert.equal(fixtureRefusals({ E2E_FIXTURES: "1" }).length, 1);
  });
});
