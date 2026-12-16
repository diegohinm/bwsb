import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import express from "express";
import cookieParser from "cookie-parser";
import session from "express-session";

import {
  LEGACY_SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  clearSessionCookieOptions,
  sessionCookieOptions,
} from "../sessionCookie.js";
import { authRouter } from "../../routes/auth.routes.js";
import { SESSION_COOKIE_NAME } from "../../services/auth/session.service.js";

/**
 * Session cookie flags — the one definition shared by the yt_session login
 * cookie and the legacy OAuth session cookie — and the cookie the real logout
 * endpoint sends back.
 */

describe("session cookie flags", () => {
  it("in production: HttpOnly, Secure, SameSite=Lax, path /, 30 days", () => {
    assert.deepEqual(sessionCookieOptions(true), {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });
  });

  it("locally: the same, except Secure (the API runs on plain http)", () => {
    const options = sessionCookieOptions(false);
    assert.equal(options.secure, false);
    assert.equal(options.httpOnly, true);
    assert.equal(options.sameSite, "lax");
  });

  it("the session rows expire with the cookie", () => {
    assert.equal(SESSION_TTL_MS, sessionCookieOptions(true).maxAge);
  });

  it("are cleared with the attributes they were set with", () => {
    assert.deepEqual(clearSessionCookieOptions(true), {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
    });
  });
});

describe("POST /auth/logout", () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use("/auth", authRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("expires the session cookie with HttpOnly, SameSite=Lax and path /", async () => {
    // No cookie is sent, so no session row is looked up: the response is the
    // part under test.
    const response = await fetch(`${baseUrl}/auth/logout`, { method: "POST" });
    assert.equal(response.status, 200);
    const setCookie = response.headers.get("set-cookie") ?? "";
    assert.match(setCookie, new RegExp(`^${SESSION_COOKIE_NAME}=;`));
    assert.match(setCookie, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Path=\//);
  });
});

/**
 * The legacy express-session (yp_oauth.sid). The production middleware
 * (lib/sessionStore.ts) is Postgres-backed; here the same name and cookie flags
 * sit on an in-memory store so the server-side row can be inspected.
 */
describe("POST /auth/logout — legacy OAuth session", () => {
  let server: Server;
  let baseUrl: string;
  let store: session.MemoryStore;

  function storedSessionCount(): Promise<number> {
    return new Promise((resolve, reject) => {
      store.length((err, length) => (err ? reject(err) : resolve(length ?? 0)));
    });
  }

  /** `name=value` of a Set-Cookie header, ready to send back as `Cookie`. */
  function cookiePair(response: Response, name: string): string | undefined {
    return response.headers
      .getSetCookie()
      .find((c) => c.startsWith(`${name}=`))
      ?.split(";")[0];
  }

  before(async () => {
    store = new session.MemoryStore();
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(
      session({
        name: LEGACY_SESSION_COOKIE_NAME,
        secret: "test-only-session-secret",
        store,
        resave: false,
        saveUninitialized: false,
        cookie: sessionCookieOptions(false),
      }),
    );
    // Stand-in for the OAuth callback: an authenticated legacy session.
    app.post("/test/legacy-login", (req, res) => {
      req.session.userId = "user-1";
      req.session.save(() => res.json({ ok: true }));
    });
    app.get("/test/legacy-whoami", (req, res) => {
      res.json({ userId: req.session.userId ?? null });
    });
    app.use("/auth", authRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("destroys the server-side session and expires the yp_oauth.sid cookie", async () => {
    const login = await fetch(`${baseUrl}/test/legacy-login`, { method: "POST" });
    const cookie = cookiePair(login, LEGACY_SESSION_COOKIE_NAME);
    assert.ok(cookie, "the legacy session cookie was not set");
    assert.equal(await storedSessionCount(), 1);

    const loggedIn = await fetch(`${baseUrl}/test/legacy-whoami`, { headers: { cookie } });
    assert.deepEqual(await loggedIn.json(), { userId: "user-1" });

    const logout = await fetch(`${baseUrl}/auth/logout`, {
      method: "POST",
      headers: { cookie },
    });
    assert.equal(logout.status, 200);

    // Server side: the row is gone, so replaying the old cookie is anonymous.
    assert.equal(await storedSessionCount(), 0);
    const replay = await fetch(`${baseUrl}/test/legacy-whoami`, { headers: { cookie } });
    assert.deepEqual(await replay.json(), { userId: null });

    // Browser side: the cookie is expired with the attributes it was set with.
    const cleared = logout.headers
      .getSetCookie()
      .filter((c) => c.startsWith(`${LEGACY_SESSION_COOKIE_NAME}=`));
    assert.equal(cleared.length, 1, "expected exactly one yp_oauth.sid Set-Cookie");
    assert.match(cleared[0], new RegExp(`^${LEGACY_SESSION_COOKIE_NAME.replace(".", "\\.")}=;`));
    assert.match(cleared[0], /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
    assert.match(cleared[0], /HttpOnly/);
    assert.match(cleared[0], /SameSite=Lax/);
    assert.match(cleared[0], /Path=\//);
  });

  it("clears both cookies even when no session is presented", async () => {
    const logout = await fetch(`${baseUrl}/auth/logout`, { method: "POST" });
    assert.equal(logout.status, 200);
    const names = logout.headers.getSetCookie().map((c) => c.split("=")[0]);
    assert.ok(names.includes(SESSION_COOKIE_NAME));
    assert.ok(names.includes(LEGACY_SESSION_COOKIE_NAME));
    assert.equal(await storedSessionCount(), 0);
  });
});
