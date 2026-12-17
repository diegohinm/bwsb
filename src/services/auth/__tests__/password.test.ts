import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { hashPassword, validatePasswordStrength, verifyPassword } from "../password.service.js";

/**
 * The password rules behind sign-up (set-password) and recovery (reset). The
 * pages enforce the same policy before calling the API (fwsb passwordProblem);
 * this is the server's copy, which is the one that counts.
 */

describe("validatePasswordStrength", () => {
  it("accepts 8+ characters with a letter and a digit", () => {
    for (const ok of ["abcdefg1", "e2e-Passw0rd-1", "1234567a"]) {
      assert.doesNotThrow(() => validatePasswordStrength(ok), ok);
    }
  });

  it("names the rule a weak password breaks, and never echoes the password", () => {
    const cases: [string, RegExp][] = [
      ["short1", /at least 8 characters/],
      ["12345678", /at least one letter/],
      ["abcdefgh", /at least one number/],
    ];
    for (const [weak, rule] of cases) {
      assert.throws(
        () => validatePasswordStrength(weak),
        (err: unknown) => err instanceof Error && rule.test(err.message) && !err.message.includes(weak),
        weak,
      );
    }
  });

  it("rejects a non-string instead of crashing", () => {
    assert.throws(() => validatePasswordStrength(undefined as unknown as string), /at least 8 characters/);
  });
});

describe("hashPassword / verifyPassword", () => {
  it("stores a salted bcrypt hash that verifies only the original password", async () => {
    const hash = await hashPassword("e2e-Passw0rd-1");
    assert.match(hash, /^\$2[aby]\$12\$/, "bcrypt, cost 12");
    assert.ok(!hash.includes("e2e-Passw0rd-1"));
    assert.notEqual(await hashPassword("e2e-Passw0rd-1"), hash, "each hash gets its own salt");

    assert.equal(await verifyPassword("e2e-Passw0rd-1", hash), true);
    assert.equal(await verifyPassword("e2e-Passw0rd-2", hash), false);
    assert.equal(await verifyPassword("e2e-Passw0rd-1", ""), false, "no stored hash never verifies");
  });
});
