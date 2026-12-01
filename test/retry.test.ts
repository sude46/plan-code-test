import test from "node:test";
import assert from "node:assert/strict";

import { BudgetExceededError } from "../src/roles/budget.ts";
import {
  isTransientStatus,
  transientStatus,
  withModelRetry,
} from "../src/roles/retry.ts";

test("transientStatus：识别 status/statusCode/response.status/cause", () => {
  assert.equal(transientStatus({ status: 429 }), 429);
  assert.equal(transientStatus({ statusCode: 503 }), 503);
  assert.equal(transientStatus({ response: { status: 502 } }), 502);
  assert.equal(transientStatus({ cause: { status: 500 } }), 500);
  assert.equal(transientStatus(new Error("plain")), undefined);
});

test("isTransientStatus：429 与 5xx 重试，4xx 不重试", () => {
  assert.equal(isTransientStatus(429), true);
  assert.equal(isTransientStatus(500), true);
  assert.equal(isTransientStatus(599), true);
  assert.equal(isTransientStatus(400), false);
  assert.equal(isTransientStatus(401), false);
  assert.equal(isTransientStatus(undefined), false);
});

test("withModelRetry：429 后成功，重试次数正确", async () => {
  let calls = 0;
  let attempts = 0;
  const value = await withModelRetry(
    async () => {
      calls += 1;
      if (calls === 1) throw { status: 429 };
      return "ok";
    },
    { retries: 2, sleep: async () => {}, beforeAttempt: () => { attempts += 1; } },
  );
  assert.equal(value, "ok");
  assert.equal(calls, 2);
  assert.equal(attempts, 2);
});

test("withModelRetry：连续 5xx 用尽后抛出原错误", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      withModelRetry(
        async () => {
          calls += 1;
          throw { status: 503, message: "busy" };
        },
        { retries: 1, sleep: async () => {} },
      ),
    (error: unknown) => (error as { status?: number }).status === 503,
  );
  assert.equal(calls, 2);
});

test("withModelRetry：402 余额不足不重试，按预算错误抛出", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      withModelRetry(
        async () => {
          calls += 1;
          throw { status: 402, message: "402 Insufficient Balance" };
        },
        { retries: 2, sleep: async () => {} },
      ),
    (error: unknown) => error instanceof BudgetExceededError,
  );
  assert.equal(calls, 1);
});

test("withModelRetry：401 不重试", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      withModelRetry(
        async () => {
          calls += 1;
          throw { status: 401 };
        },
        { retries: 2, sleep: async () => {} },
      ),
    (error: unknown) => (error as { status?: number }).status === 401,
  );
  assert.equal(calls, 1);
});
