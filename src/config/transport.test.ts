import { strict as assert } from "node:assert";
import { test } from "node:test";

import { HTTP_DEFAULTS, loadHttpSettings, resolveTransport, StartupError } from "./transport.js";

const http = (name: string, value: string) => loadHttpSettings({ [`EXERIS_AI_BRIDGE_HTTP_${name}`]: value });

test("stdio is the default, and an unknown transport is an error", () => {
  assert.equal(resolveTransport({}), "stdio");
  assert.equal(resolveTransport({ EXERIS_AI_BRIDGE_TRANSPORT: " " }), "stdio");
  assert.equal(resolveTransport({ EXERIS_AI_BRIDGE_TRANSPORT: "HTTP" }), "http");
  for (const value of ["sse", "https", "stdio,http"]) {
    assert.throws(() => resolveTransport({ EXERIS_AI_BRIDGE_TRANSPORT: value }), StartupError, value);
  }
});

test("the listener defaults to loopback, loopback names and no proxy", () => {
  const settings = loadHttpSettings({});
  assert.deepEqual(settings, HTTP_DEFAULTS);
  assert.equal(settings.host, "127.0.0.1");
  assert.deepEqual(settings.allowedHosts, ["localhost", "127.0.0.1", "[::1]"]);
  assert.equal(settings.trustProxy, false);
});

test("numbers outside their range are refused, not clamped", () => {
  assert.equal(http("PORT", "0").port, 0);
  assert.equal(http("RATE_LIMIT", "30").requestsPerMinute, 30);
  for (const [name, value] of [
    ["PORT", "65536"],
    ["PORT", "-1"],
    ["PORT", "80a"],
    ["RATE_LIMIT", "0"],
    ["RATE_LIMIT", "1.5"],
    ["MAX_BODY_BYTES", "10"],
    ["MAX_CONCURRENT", "0"],
    ["TRUST_PROXY", "yes please"],
  ]) {
    assert.throws(() => http(name, value), StartupError, `${name}=${value}`);
  }
});

test("allowed hosts are bare host names", () => {
  assert.deepEqual(http("ALLOWED_HOSTS", "MCP.example.org, ::1,10.0.0.1").allowedHosts, [
    "mcp.example.org",
    "[::1]",
    "10.0.0.1",
  ]);
  for (const value of ["*", "*.example.org", "https://example.org", "example.org:443", "example.org/mcp", "a,,b"]) {
    assert.throws(() => http("ALLOWED_HOSTS", value), StartupError, value);
  }
});
