import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  TimeoutError,
  fetchWithTimeout,
  withTimeout,
} from "../src/content/lib/timeout.js";

const wait = (ms, value) =>
  new Promise((resolve) => {
    setTimeout(() => resolve(value), ms);
  });

test("withTimeout resolves with the value when the work finishes in time", async () => {
  assert.equal(await withTimeout(wait(5, "done"), 500, "fast"), "done");
});

test("withTimeout rejects with TimeoutError (code TIMEOUT) and the label", async () => {
  await assert.rejects(withTimeout(wait(200), 20, "Claude write"), (error) => {
    assert.ok(error instanceof TimeoutError);
    assert.equal(error.code, "TIMEOUT");
    assert.equal(error.label, "Claude write");
    assert.equal(error.ms, 20);
    assert.match(error.message, /Claude write timed out after 20 ms/);
    return true;
  });
});

test("withTimeout passes through the work's own rejection", async () => {
  await assert.rejects(
    withTimeout(Promise.reject(new Error("boom")), 500, "x"),
    /boom/,
  );
});

test("withTimeout refuses a non-positive limit", () => {
  assert.throws(() => withTimeout(wait(1), 0), TypeError);
  assert.throws(() => withTimeout(wait(1), Number.NaN), TypeError);
});

const startServer = (delayMs) =>
  new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      const timer = setTimeout(() => res.end("ok"), delayMs);
      res.on("close", () => clearTimeout(timer));
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/` });
    });
  });

test("fetchWithTimeout returns the response when the server is fast", async () => {
  const { server, url } = await startServer(0);
  try {
    const response = await fetchWithTimeout(url, {}, 2000, "local");
    assert.equal(await response.text(), "ok");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("fetchWithTimeout aborts a slow request with TimeoutError", async () => {
  const { server, url } = await startServer(2000);
  try {
    await assert.rejects(
      fetchWithTimeout(url, {}, 50, "Cloudflare"),
      (error) => {
        assert.ok(error instanceof TimeoutError);
        assert.equal(error.code, "TIMEOUT");
        assert.equal(error.label, "Cloudflare");
        return true;
      },
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("fetchWithTimeout keeps a caller abort distinct from a timeout", async () => {
  const { server, url } = await startServer(2000);
  const controller = new AbortController();
  try {
    const pending = fetchWithTimeout(
      url,
      { signal: controller.signal },
      5000,
      "x",
    );
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending, (error) => {
      assert.ok(!(error instanceof TimeoutError));
      assert.equal(error.name, "AbortError");
      return true;
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
