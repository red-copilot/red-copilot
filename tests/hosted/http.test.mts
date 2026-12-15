import assert from "node:assert/strict";
import {createServer} from "node:http";
import type {Server} from "node:http";
import {test} from "node:test";
import {
  httpRequestText,
  RequestAbortedError,
  RequestTimeoutError,
} from "../../src/harness/hosted/http.mts";
import {startServer} from "./support.mts";

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

test("httpRequestText reads success bodies, sends bodies and keeps headers", async (t) => {
  const server = await startServer((request, response) => {
    response.writeHead(200, {"content-type": "text/plain"});
    response.end(`${request.method}:${request.url}:${request.body}:${request.headers["x-test"]}:${request.headers["content-length"]}`);
  });
  t.after(() => server.close());
  const response = await httpRequestText(`${server.url}/path`, {
    method: "POST",
    headers: {"content-type": "text/plain", "X-Test": "yes", "Content-Length": "3"},
    body: "abc",
    timeoutMs: 2000,
    maxBytes: 1000,
  });
  assert.equal(response.status, 200);
  assert.equal(response.truncated, false);
  assert.equal(response.body.toString(), "POST:/path:abc:yes:3");
  const request = server.requests[0];
  assert.equal(request?.headers["x-test"], "yes");
});

test("httpRequestText reports non-2xx with bounded error bodies", async (t) => {
  const server = await startServer((_request, response) => {
    response.writeHead(409, {"content-type": "text/plain"});
    response.end("environment_limit and more");
  });
  t.after(() => server.close());
  const limited = await httpRequestText(`${server.url}/`, {
    timeoutMs: 2000,
    maxBytes: 100,
    errorLimit: 17,
  });
  assert.equal(limited.status, 409);
  assert.equal(limited.body.toString(), "environment_limit");
  assert.equal(limited.truncated, true);
  const none = await httpRequestText(`${server.url}/`, {
    timeoutMs: 2000,
    maxBytes: 100,
  });
  assert.equal(none.status, 409);
  assert.equal(none.body.length, 0);
  assert.equal(none.truncated, false);
});

test("httpRequestText marks a success body at the byte limit as truncated", async (t) => {
  const server = await startServer((_request, response) => {
    response.writeHead(200);
    response.end("abcdef");
  });
  t.after(() => server.close());
  const exact = await httpRequestText(`${server.url}/`, {
    timeoutMs: 2000,
    maxBytes: 5,
  });
  assert.equal(exact.body.toString(), "abcdef");
  assert.equal(exact.truncated, true);
  const fit = await httpRequestText(`${server.url}/`, {
    timeoutMs: 2000,
    maxBytes: 6,
  });
  assert.equal(fit.truncated, false);
  assert.equal(fit.body.toString(), "abcdef");
});

test("httpRequestText rejects invalid urls, refused connections and timeouts", async (t) => {
  await assert.rejects(() => httpRequestText("not a url", {timeoutMs: 100, maxBytes: 10}));
  const free = createServer();
  const freeUrl = await listen(free);
  await new Promise<void>((resolve) => free.close(() => resolve()));
  await assert.rejects(() =>
    httpRequestText(`${freeUrl}/`, {timeoutMs: 1000, maxBytes: 10})
  );

  const slow = createServer((_request, response) => {
    // Never finish the response so the timeout wins.
    response.writeHead(200);
    response.write("partial");
  });
  const slowUrl = await listen(slow);
  t.after(() => new Promise<void>((resolve) => slow.close(() => resolve())));
  await assert.rejects(
    () => httpRequestText(slowUrl, {timeoutMs: 30, maxBytes: 100}),
    (error: unknown) => error instanceof RequestTimeoutError && error.message === "timeout",
  );
});

test("httpRequestText honours pre-aborted and in-flight abort signals", async (t) => {
  const server = await startServer((_request, response) => {
    response.writeHead(200);
    response.write("partial");
  });
  t.after(() => server.close());
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(
    () => httpRequestText(`${server.url}/`, {
      timeoutMs: 1000, maxBytes: 10, signal: pre.signal,
    }),
    (error: unknown) => error instanceof RequestAbortedError && error.message === "aborted",
  );
  const controller = new AbortController();
  const pending = httpRequestText(`${server.url}/`, {
    timeoutMs: 1000, maxBytes: 10, signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(() => pending, RequestAbortedError);
});

test("an abrupt response close rejects instead of resolving a partial body", async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, {"content-length": "100"});
    response.write("abc");
    response.socket?.destroy();
  });
  const url = await listen(server);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await assert.rejects(() => httpRequestText(url, {timeoutMs: 1000, maxBytes: 1000}));
});
