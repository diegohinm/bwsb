import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createShutdownHandler } from "../prisma.js";
import { closeHttpServer } from "../httpShutdown.js";

/**
 * SIGTERM handling without signals, databases or process exits: the sequence is
 * driven directly with an injected disconnect and exit.
 */

function quietConsole<T>(fn: () => Promise<T>): Promise<T> {
  const { error, log } = console;
  console.error = () => {};
  console.log = () => {};
  return fn().finally(() => {
    console.error = error;
    console.log = log;
  });
}

describe("createShutdownHandler", () => {
  it("stops work, then closes the pool, then exits 0", async () => {
    const order: string[] = [];
    const handler = createShutdownHandler({
      label: "test",
      timeoutMs: 1_000,
      onSignal: async () => {
        order.push("stop accepting work");
        await new Promise((r) => setTimeout(r, 5));
        order.push("in-flight work finished");
      },
      disconnect: async () => {
        order.push("disconnect");
      },
      exit: (code) => order.push(`exit ${code}`),
    });

    await quietConsole(() => handler("SIGTERM"));
    assert.deepEqual(order, ["stop accepting work", "in-flight work finished", "disconnect", "exit 0"]);
  });

  it("still closes the pool and exits when the cleanup throws", async () => {
    const order: string[] = [];
    const handler = createShutdownHandler({
      label: "test",
      timeoutMs: 1_000,
      onSignal: async () => {
        throw new Error("server.close failed");
      },
      disconnect: async () => {
        order.push("disconnect");
      },
      exit: (code) => order.push(`exit ${code}`),
    });

    await quietConsole(() => handler("SIGINT"));
    assert.deepEqual(order, ["disconnect", "exit 0"]);
  });

  it("forces exit 1 at the deadline when in-flight work hangs, and never exits twice", async () => {
    const exits: number[] = [];
    let releaseHang: () => void = () => {};
    const handler = createShutdownHandler({
      label: "test",
      timeoutMs: 30,
      onSignal: () => new Promise<void>((resolve) => (releaseHang = resolve)),
      disconnect: async () => {},
      exit: (code) => exits.push(code),
    });

    await quietConsole(async () => {
      const pending = handler("SIGTERM");
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(exits, [1], "the deadline must fire while the cleanup hangs");

      // The hung step finishing afterwards must not produce a second exit.
      releaseHang();
      await pending;
    });
    assert.deepEqual(exits, [1]);
  });

  it("runs once even if the signal arrives twice", async () => {
    let cleanups = 0;
    const exits: number[] = [];
    const handler = createShutdownHandler({
      label: "test",
      timeoutMs: 1_000,
      onSignal: () => {
        cleanups += 1;
      },
      disconnect: async () => {},
      exit: (code) => exits.push(code),
    });

    await quietConsole(() => Promise.all([handler("SIGTERM"), handler("SIGTERM")]).then(() => undefined));
    assert.equal(cleanups, 1);
    assert.deepEqual(exits, [0]);
  });
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** Start a GET and resolve once the response headers have arrived. */
function openRequest(port: number, path: string) {
  let body = "";
  let resolveEnd: (outcome: string) => void = () => {};
  const ended = new Promise<string>((resolve) => (resolveEnd = resolve));
  const headers = new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      resolve(res.statusCode ?? 0);
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolveEnd(`end:${body}`));
      res.on("error", () => resolveEnd("cut"));
      res.on("aborted", () => resolveEnd("cut"));
    });
    req.on("error", (err) => {
      reject(err);
      resolveEnd("cut");
    });
    req.end();
  });
  return { headers, ended };
}

describe("closeHttpServer", () => {
  it("lets a short in-flight request finish normally", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.write("partial;");
      setTimeout(() => res.end("done"), 40);
    });
    const port = await listen(server);
    const inFlight = openRequest(port, "/slow");
    assert.equal(await inFlight.headers, 200);

    await closeHttpServer(server, { drainMs: 2_000 });
    assert.equal(await inFlight.ended, "end:partial;done");
    assert.equal(server.listening, false);
  });

  it("cuts a never-ending stream (SSE) after the drain window instead of hanging", async () => {
    let forced = false;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: hello\n\n"); // and never end
    });
    const port = await listen(server);
    const stream = openRequest(port, "/events");
    assert.equal(await stream.headers, 200);

    const started = Date.now();
    await closeHttpServer(server, { drainMs: 50, onForce: () => (forced = true) });
    const elapsed = Date.now() - started;

    assert.ok(forced, "onForce must run when the drain window expires");
    assert.ok(elapsed < 1_500, `close took ${elapsed}ms`);
    assert.equal(await stream.ended, "cut", "the stream must be cut, not left open");
  });

  it("resolves at once for a server that is not listening", async () => {
    await closeHttpServer(createServer(), { drainMs: 10_000 });
  });
});
