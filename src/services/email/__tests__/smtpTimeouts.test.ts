import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { after, before, describe, it } from "node:test";
import nodemailer from "nodemailer";

import { SMTP_TIMEOUTS, smtpTransportOptions } from "../email.service.js";

/**
 * SMTP sends run on a user's sign-up / reset request. nodemailer's defaults
 * would let a silent mail server hold that request for minutes; these bounds
 * make it fail instead.
 *
 * No real mail server: the "server" is a local TCP socket that accepts the
 * connection and never says a word.
 */

const CONFIG = {
  host: "127.0.0.1",
  port: 0,
  secure: false,
  user: "sender@example.com",
  password: "not-a-real-password",
  from: "sender@example.com",
};

describe("SMTP transport timeouts", () => {
  it("bounds connecting, the greeting and socket inactivity", () => {
    const options = smtpTransportOptions(CONFIG);
    for (const key of ["connectionTimeout", "greetingTimeout", "socketTimeout"] as const) {
      assert.equal(options[key], SMTP_TIMEOUTS[key]);
      assert.ok(options[key] > 0 && options[key] <= 30_000, `${key} must be finite and short`);
    }
    // The configuration itself is carried unchanged.
    assert.equal(options.host, CONFIG.host);
    assert.deepEqual(options.auth, { user: CONFIG.user, pass: CONFIG.password });
  });

  describe("against a server that never greets", () => {
    let server: Server;
    let port = 0;
    const sockets = new Set<Socket>();

    before(async () => {
      server = createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      port = typeof address === "object" && address ? address.port : 0;
    });

    after(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("fails within the greeting timeout instead of hanging", async () => {
      const transport = nodemailer.createTransport(
        smtpTransportOptions(
          { ...CONFIG, port },
          { connectionTimeout: 500, greetingTimeout: 150, socketTimeout: 500 },
        ),
      );
      const started = Date.now();
      await assert.rejects(transport.verify(), (err: Error & { code?: string }) => {
        assert.equal(err.code, "ETIMEDOUT");
        return true;
      });
      assert.ok(Date.now() - started < 3_000, "gave up at the bound, not nodemailer's default");
      transport.close();
    });
  });
});
