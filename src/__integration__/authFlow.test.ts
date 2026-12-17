// FIRST: refuses unless TEST_DATABASE=true and the test project is configured.
import "./requireTestDatabase.js";

import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import cookieParser from "cookie-parser";
import express from "express";

import { useConsoleEmailMode } from "../config/smtp.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { optionalAuth } from "../middleware/optionalAuth.js";
import { authRouter } from "../routes/auth.routes.js";
import { hashToken } from "../services/auth/token.service.js";
import { latestDevEmailFor } from "../services/email/devOutbox.js";
import { CI_AUTH_EMAIL, removeFixtureAccount } from "./fixtures.js";

/**
 * THE EMAIL ACCOUNT LIFECYCLE, THROUGH THE REAL ROUTER, AGAINST THE TEST DATABASE.
 *
 * sign-up link → set password → session → login (wrong, then right) → logout →
 * password reset → the old password and the old sessions stop working.
 *
 * The unit suite cannot reach these: every step is a token or session row in
 * Postgres. The Playwright spec (fwsb/e2e/auth.spec.ts) drives the same flow
 * through the pages; this one pins the server's half on its own, with the
 * assertions only the database can answer (hashed tokens, revoked sessions).
 *
 * No mail leaves the process: DEV_EMAIL_MODE puts email in console mode, and
 * the links are read from the in-memory dev outbox. The address is on the
 * reserved `.invalid` TLD, so even a misconfigured sender could not deliver.
 *
 * Mounted the way server.ts mounts it: json → cookies → optionalAuth → /auth.
 * Sequential: each test continues the account the previous one left.
 */

const PASSWORD = "ci-Passw0rd-1";
const NEW_PASSWORD = "ci-Rec0vered-2";

let server: Server | undefined;
let baseUrl = "";

type Call = { status: number; body: Record<string, unknown>; session: string | null | undefined };

/**
 * One request. `session` in the result is the yt_session cookie the response
 * set: a token, `null` when it was cleared, `undefined` when untouched.
 */
async function call(method: "GET" | "POST", path: string, body?: unknown, session?: string): Promise<Call> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (session) headers.Cookie = `yt_session=${session}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith("yt_session="));
  const value = cookie ? decodeURIComponent(cookie.slice("yt_session=".length).split(";")[0]) : undefined;
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
    session: cookie === undefined ? undefined : value || null,
  };
}

/** Who the server thinks this session is: the email, or null. */
async function whoAmI(session: string): Promise<string | null> {
  const res = await call("GET", "/auth/me", undefined, session);
  assert.equal(res.status, 200);
  const data = res.body.data as { user: { email: string } | null };
  return data.user?.email ?? null;
}

/** The token carried by the newest dev email for the address, checked against its page. */
function latestLinkToken(expectedPath: "/set-password" | "/reset-password"): { id: number; token: string } {
  const mail = latestDevEmailFor(CI_AUTH_EMAIL);
  assert.ok(mail?.link, "the dev outbox must hold a link for the fixture address");
  const link = new URL(mail.link);
  assert.equal(link.pathname, expectedPath);
  const token = link.searchParams.get("token");
  assert.ok(token, "the emailed link must carry a token");
  return { id: mail.id, token };
}

before(async () => {
  // Console mode is read at call time; force it so no configuration in the
  // environment or a .env file can turn this suite into a mail sender.
  process.env.DEV_EMAIL_MODE = "true";
  assert.equal(useConsoleEmailMode(), true, "email must be in console mode for this suite");

  await removeFixtureAccount(CI_AUTH_EMAIL); // a leftover from a crashed run — ours, by exact address

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(optionalAuth);
  app.use("/auth", authRouter);
  const listening = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  server = listening;
  baseUrl = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
});

after(async () => {
  // `server` is unset when before() failed (e.g. the database was unreachable):
  // cleanup must not throw over the error that explains the failure.
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  try {
    await removeFixtureAccount(CI_AUTH_EMAIL);
  } finally {
    await disconnectPrisma();
  }
});

describe("email account lifecycle", () => {
  let firstSession = "";
  let loginSession = "";

  it("registration: the link sets a password, verifies the email and signs the user in", async () => {
    const start = await call("POST", "/auth/email/start", { email: CI_AUTH_EMAIL });
    assert.equal(start.status, 200);

    const user = await prisma.appUsers.findUnique({
      where: { emailNormalized: CI_AUTH_EMAIL },
      select: { id: true, passwordHash: true, emailVerifiedAt: true },
    });
    assert.ok(user, "sign-up must create the account");
    assert.equal(user.passwordHash, null);
    assert.equal(user.emailVerifiedAt, null);

    const { token } = latestLinkToken("/set-password");
    const stored = await prisma.emailVerificationTokens.findMany({
      where: { userId: user.id, usedAt: null, status: "sent" },
      select: { tokenHash: true },
    });
    assert.deepEqual(
      stored.map((t) => t.tokenHash),
      [hashToken(token)],
      "exactly one live token, stored as a hash — never the raw link token",
    );

    // The policy is enforced before the token is looked at, so a weak password
    // leaves the link usable.
    const weak = await call("POST", "/auth/email/set-password", { token, password: "short1" });
    assert.equal(weak.status, 400);
    assert.match(String(weak.body.error), /at least 8 characters/);
    assert.equal(weak.session, undefined);

    const set = await call("POST", "/auth/email/set-password", { token, password: PASSWORD });
    assert.equal(set.status, 200);
    assert.ok(set.session, "setting the password must start a session");
    firstSession = set.session;

    const me = await call("GET", "/auth/me", undefined, firstSession);
    const data = me.body.data as { user: { email: string; emailVerified: boolean } | null };
    assert.equal(data.user?.email, CI_AUTH_EMAIL);
    assert.equal(data.user?.emailVerified, true);

    const reuse = await call("POST", "/auth/email/set-password", { token, password: PASSWORD });
    assert.equal(reuse.status, 400, "a set-password link is single use");
    assert.match(String(reuse.body.error), /invalid or has expired/);
  });

  it("login: refuses a wrong password and an unknown address with the same answer", async () => {
    const wrong = await call("POST", "/auth/email/login", { email: CI_AUTH_EMAIL, password: "not-the-Passw0rd" });
    const unknown = await call("POST", "/auth/email/login", {
      email: "ci_nobody@example.invalid",
      password: PASSWORD,
    });
    for (const res of [wrong, unknown]) {
      assert.equal(res.status, 401);
      assert.equal(res.body.error, "Invalid email or password");
      assert.equal(res.session, undefined, "a failed login must not set a cookie");
    }
  });

  it("login: the right password opens a new session and retires the one presented", async () => {
    const res = await call("POST", "/auth/email/login", { email: CI_AUTH_EMAIL, password: PASSWORD }, firstSession);
    assert.equal(res.status, 200);
    assert.equal((res.body.data as { user: { email: string } }).user.email, CI_AUTH_EMAIL);
    assert.ok(res.session);
    assert.notEqual(res.session, firstSession, "login must rotate the session token");
    loginSession = res.session;

    assert.equal(await whoAmI(loginSession), CI_AUTH_EMAIL);
    assert.equal(await whoAmI(firstSession), null, "the session presented at login must be revoked");
  });

  it("logout: clears the cookie and kills the session on the server", async () => {
    const res = await call("POST", "/auth/logout", undefined, loginSession);
    assert.equal(res.status, 200);
    assert.equal(res.session, null, "logout must clear the yt_session cookie");
    assert.equal(await whoAmI(loginSession), null, "replaying the old cookie must not bring the session back");

    const rows = await prisma.userSessions.count({ where: { sessionTokenHash: hashToken(loginSession) } });
    assert.equal(rows, 0);
  });

  it("password recovery: the emailed link replaces the password and revokes every session", async () => {
    const signedIn = await call("POST", "/auth/email/login", { email: CI_AUTH_EMAIL, password: PASSWORD });
    assert.ok(signedIn.session);
    const before = latestDevEmailFor(CI_AUTH_EMAIL)?.id ?? 0;

    const start = await call("POST", "/auth/password-reset/start", { email: CI_AUTH_EMAIL });
    assert.equal(start.status, 200);
    const { id, token } = latestLinkToken("/reset-password");
    assert.ok(id > before, "the reset request must produce a new email");

    const weak = await call("POST", "/auth/password-reset/complete", { token, password: "abcdefgh" });
    assert.equal(weak.status, 400);
    assert.match(String(weak.body.error), /at least one number/);

    const done = await call("POST", "/auth/password-reset/complete", { token, password: NEW_PASSWORD });
    assert.equal(done.status, 200);

    assert.equal(await whoAmI(signedIn.session), null, "a password reset must revoke existing sessions");

    const old = await call("POST", "/auth/email/login", { email: CI_AUTH_EMAIL, password: PASSWORD });
    assert.equal(old.status, 401, "the old password must stop working");
    const fresh = await call("POST", "/auth/email/login", { email: CI_AUTH_EMAIL, password: NEW_PASSWORD });
    assert.equal(fresh.status, 200);
    assert.ok(fresh.session);
    assert.equal(await whoAmI(fresh.session), CI_AUTH_EMAIL);

    const reuse = await call("POST", "/auth/password-reset/complete", { token, password: "ci-Another-3" });
    assert.equal(reuse.status, 400, "a reset link is single use");
  });

  it("password recovery: an unknown address gets the same answer and no email", async () => {
    const unknown = "ci_nobody@example.invalid";
    const res = await call("POST", "/auth/password-reset/start", { email: unknown });
    assert.equal(res.status, 200);
    assert.equal(latestDevEmailFor(unknown), null);
  });
});
