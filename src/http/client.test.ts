import { strict as assert } from "node:assert";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";

import { addressKey, clientKey } from "./client.js";

function from(remoteAddress: string | undefined, forwarded?: string): IncomingMessage {
  return { socket: { remoteAddress }, headers: { "x-forwarded-for": forwarded } } as unknown as IncomingMessage;
}

test("the forwarded header is ignored without a trusted proxy", () => {
  assert.equal(clientKey(from("192.0.2.1", "203.0.113.1"), false), "192.0.2.1");
});

test("a trusted proxy's own hop is the last one, and anything but an address falls back to the socket", () => {
  assert.equal(clientKey(from("192.0.2.1", "198.51.100.1, 203.0.113.1"), true), "203.0.113.1");
  for (const forwarded of [undefined, "", "unknown", "203.0.113.1,", "203.0.113.1:443", "203.0.113.1, evil"]) {
    assert.equal(clientKey(from("192.0.2.1", forwarded), true), "192.0.2.1", forwarded);
  }
  assert.equal(clientKey(from(undefined), true), "unknown");
});

test("an IPv6 client is its /64 and an IPv4-mapped one is its IPv4 address", () => {
  assert.equal(addressKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(addressKey("2001:0DB8:1:2:bbbb:0:0:9"), "2001:db8:1:2::/64");
  assert.equal(addressKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(addressKey("fe80::1%eth0"), "fe80:0:0:0::/64");
  assert.equal(addressKey("::ffff:192.0.2.1"), "192.0.2.1");
  assert.equal(addressKey("::ffff:c000:201"), "192.0.2.1");
});
