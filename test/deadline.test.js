import assert from "node:assert/strict";
import test from "node:test";
import { withDeadline } from "../src/utils/deadline.js";

const later = (ms, value) =>
  new Promise((resolve) => {
    setTimeout(() => resolve(value), ms);
  });

test("passes the result through when the work finishes in time", async () => {
  assert.equal(
    await withDeadline(later(5, "ok"), 200, () => new Error("late")),
    "ok",
  );
});

test("rejects with the given error once the deadline passes", async () => {
  const error = Object.assign(new Error("PhonePe is not responding"), {
    status: 504,
  });
  await assert.rejects(
    withDeadline(later(500, "ok"), 20, () => error),
    error,
  );
});

test("keeps the work's own failure", async () => {
  await assert.rejects(
    withDeadline(Promise.reject(new Error("refused")), 200, () => new Error()),
    /refused/,
  );
});
