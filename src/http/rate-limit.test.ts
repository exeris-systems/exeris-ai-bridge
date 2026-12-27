import { strict as assert } from "node:assert";
import { test } from "node:test";

import { RateLimiter } from "./rate-limit.js";

test("the allowance refills evenly over a minute", () => {
  let now = 0;
  const limiter = new RateLimiter(60, 10, () => now);
  assert.equal(limiter.take("a", 60), 0);
  assert.equal(limiter.take("a"), 1);
  assert.equal(limiter.take("a", 30), 30);
  now += 1000;
  assert.equal(limiter.take("a"), 0);
  assert.equal(limiter.take("a"), 1);
  assert.equal(limiter.take("b"), 0, "another client is unaffected");
});

test("refused requests do not push the allowance further away", () => {
  let now = 0;
  const limiter = new RateLimiter(1, 10, () => now);
  assert.equal(limiter.take("a"), 0);
  for (let i = 0; i < 5; i += 1) {
    now += 10_000;
    assert.equal(limiter.take("a"), 60 - (i + 1) * 10);
  }
  now += 10_001;
  assert.equal(limiter.take("a"), 0);
});

test("an allowance that does not divide a minute evenly is granted in full", () => {
  for (const perMinute of [7, 59, 113, 997]) {
    const limiter = new RateLimiter(perMinute, 10, () => 123.456);
    for (let i = 0; i < perMinute; i += 1) assert.equal(limiter.take("a"), 0, `${i} of ${perMinute}`);
    assert.ok(limiter.take("a") > 0);
  }
});

test("the table never outgrows its bound and forgets the least recently used first", () => {
  const limiter = new RateLimiter(1, 3, () => 0);
  for (const client of ["a", "b", "c"]) assert.equal(limiter.take(client), 0);
  assert.ok(limiter.take("a") > 0, "a is remembered, and now the most recent");
  assert.equal(limiter.take("d"), 0);
  assert.equal(limiter.size, 3);
  assert.ok(limiter.take("a") > 0, "a survived");
  assert.equal(limiter.take("b"), 0, "b made room");
  for (let i = 0; i < 1000; i += 1) limiter.take(`client-${i}`);
  assert.equal(limiter.size, 3);
});

test("a client idle for a minute is dropped", () => {
  let now = 0;
  const limiter = new RateLimiter(10, 100, () => now);
  limiter.take("a");
  limiter.take("b");
  now += 60_000;
  limiter.take("c");
  assert.equal(limiter.size, 1);
});
