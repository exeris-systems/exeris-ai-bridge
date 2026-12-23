import { strict as assert } from "node:assert";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server, type McpServerFactory } from "@modelcontextprotocol/server";

import { bridgeServerFactory } from "../bridge-server.js";
import { hostedBundle, hostedConfig } from "../config/hosted.js";
import { HTTP_DEFAULTS, type HttpSettings } from "../config/transport.js";
import { writeHostedData } from "./__tests__/hosted-data.js";
import { MCP_HEADERS, messageOf, rpc, rpcBody, send } from "./__tests__/http-client.js";
import { listenHttp, type HttpListener, type HttpTimeouts } from "./listener.js";

let work: string;
let factory: McpServerFactory;
const open: HttpListener[] = [];

before(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "exeris-http-")));
  const { dataRoot } = await writeHostedData(work);
  const create = bridgeServerFactory(hostedConfig(dataRoot), hostedBundle(dataRoot), dataRoot);
  factory = ({ era }) => create({ modern: era === "modern" });
});

after(() => rmSync(work, { recursive: true, force: true }));

afterEach(async () => {
  await Promise.all(open.splice(0).map((listener) => listener.close()));
});

async function start(
  settings: Partial<HttpSettings> = {},
  { serve = factory, ...timeouts }: HttpTimeouts & { serve?: McpServerFactory } = {},
): Promise<number> {
  const listener = await listenHttp(serve, { ...HTTP_DEFAULTS, port: 0, ...settings }, { graceMs: 200, ...timeouts });
  open.push(listener);
  return listener.address.port;
}

/** A server whose one tool answers when told to, and the promise of that tool having been called. */
function slowServer() {
  let answer = (): void => {};
  let entered = (): void => {};
  const called = new Promise<void>((resolve) => (entered = resolve));
  const serve: McpServerFactory = () => {
    const server = new Server({ name: "slow", version: "0" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/call", async () => {
      entered();
      await new Promise<void>((resolve) => (answer = resolve));
      return { content: [{ type: "text", text: "done" }] };
    });
    return server;
  };
  return { serve, called, answer: () => answer() };
}

const LOCAL_ONLY = /^(build|caps|kernel|lsp)-/;

/** Arguments that reach each hosted tool's own work. */
const ARGUMENTS: Record<string, Record<string, unknown>> = {
  "docs-get_adr": { number: 1 },
  "docs-get_template": { kind: "ADR" },
  "docs-search": { query: "Wall" },
  "docs-list_repo_docs": { repo: "exeris-sdk" },
  "docs-get_repo_doc": { repo: "exeris-sdk", path: "docs/adr/ADR-003-sibling-by-url.md" },
  "sdk-describe_annotation": { annotation: "ExerisDomain" },
};

test("the hosted families answer from bundled content and the local ones say to run locally", async () => {
  const port = await start({ requestsPerMinute: 1000 });
  const { tools } = (await rpc(port, "tools/list")).result as { tools: { name: string }[] };
  const answered: string[] = [];
  for (const { name } of tools) {
    const { result } = await rpc(port, "tools/call", { name, arguments: ARGUMENTS[name] ?? {} });
    const text = result.content[0].text as string;
    if (LOCAL_ONLY.test(name)) {
      const body = JSON.parse(text);
      assert.equal(result.isError, true, name);
      assert.equal(body.error, "family_unavailable", name);
      assert.equal(body.family, name.split("-")[0], name);
      assert.match(body.remedy, /npx -y @exeris\/ai-bridge/, name);
      assert.doesNotMatch(text, /EXERIS_/, name);
    } else if (result.isError !== true) {
      answered.push(name);
    }
  }
  assert.deepEqual(answered.sort(), [
    "bridge-health",
    "bridge-version",
    "docs-get_adr",
    "docs-get_hla",
    "docs-get_template",
    "docs-get_whitepaper",
    "docs-list_adrs",
    "docs-search",
    "sdk-describe_annotation",
    "sdk-get_ast_schema",
    "sdk-get_scoping_rules",
    "sdk-list_annotations",
    "sdk-list_deprecations",
  ]);
});

test("nothing served describes the machine", async () => {
  const port = await start({ requestsPerMinute: 1000 });
  const served: string[] = [];
  const ask = async (method: string, params: unknown = {}) => {
    const message = await rpc(port, method, params);
    served.push(JSON.stringify(message));
    return message.result;
  };

  await ask("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  for (const { name } of (await ask("tools/list")).tools) {
    await ask("tools/call", { name, arguments: ARGUMENTS[name] ?? {} });
    await ask("tools/call", { name, arguments: { number: 999, kind: "../..", repo: "../..", path: "../../etc/passwd" } });
  }
  for (const { uri } of (await ask("resources/list")).resources) await ask("resources/read", { uri });
  await ask("resources/read", { uri: "exeris://docs/adr/007" });
  for (const prompt of (await ask("prompts/list")).prompts) {
    const required = (prompt.arguments ?? []).filter((a: { required?: boolean }) => a.required);
    const args = Object.fromEntries(required.map((a: { name: string }) => [a.name, "station"]));
    await ask("prompts/get", { name: prompt.name, arguments: args });
  }

  const all = served.join("\n");
  assert.ok(served.length > 80);
  for (const detail of [work, process.cwd(), homedir(), tmpdir(), hostname(), process.version, process.execPath]) {
    assert.ok(!all.includes(detail), `served content names ${detail}`);
  }
});

test("bridge-health reports the hosted state", async () => {
  const port = await start();
  const { result } = await rpc(port, "tools/call", { name: "bridge-health", arguments: {} });
  const health = JSON.parse(result.content[0].text);
  assert.deepEqual(
    health.families.map((f: { family: string; state: string }) => `${f.family}=${f.state}`),
    ["docs=available", "lsp=unavailable", "kernel=unavailable", "build=unavailable", "caps=unavailable", "sdk=available"],
  );
  const docs = health.families[0];
  assert.equal(docs.source, "snapshot");
  assert.equal("subscriptions" in docs, false);
});

test("an unexpected failure is answered without its message", async () => {
  const create = bridgeServerFactory(hostedConfig(join(work, "data")), hostedBundle(join(work, "data")));
  const port = await start({}, {
    serve: () => {
      const server = create();
      server.setRequestHandler("tools/call", () => {
        throw new Error(`ENOENT: no such file, open '${work}/secret'`);
      });
      return server;
    },
  });
  const { error } = await rpc(port, "tools/call", { name: "docs-get_hla", arguments: {} });
  assert.deepEqual(error, { code: -32603, message: "Internal error" });
});

test("a server without its bundled data boots, dark, with a remedy for a remote user", async () => {
  const empty = join(work, "empty");
  const create = bridgeServerFactory(hostedConfig(empty), hostedBundle(empty), empty);
  const port = await start({}, { serve: () => create() });
  for (const name of ["docs-get_hla", "sdk-list_annotations"]) {
    const { result } = await rpc(port, "tools/call", { name, arguments: {} });
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.error, "family_unavailable");
    assert.match(body.remedy, /npx -y @exeris\/ai-bridge/);
  }
});

// ---------------------------------------------------------------------------
// Protocol revisions

test("a record that does not exist is -32002 on the 2025 revisions", async () => {
  const port = await start();
  for (const version of ["2025-06-18", "2025-11-25"]) {
    const { error } = await rpc(port, "resources/read", { uri: "exeris://docs/adr/999" }, { "MCP-Protocol-Version": version });
    assert.equal(error.code, -32002, version);
    assert.match(error.message, /^MCP error -32002: /);
  }
});

test("revision 2026-07-28 is served, with its own code for absent content and the same tools", async () => {
  const port = await start();
  const wire: any[] = [];
  const connectAs = async (mode: "legacy" | "auto") => {
    const client = new Client({ name: "test", version: "0" }, { versionNegotiation: { mode } });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        if (response.headers.get("content-type")?.startsWith("application/json")) wire.push(await response.clone().json());
        return response;
      },
    });
    await client.connect(transport);
    return client;
  };
  const legacy = await connectAs("legacy");
  const modern = await connectAs("auto");
  assert.equal(modern.getNegotiatedProtocolVersion(), "2026-07-28");
  assert.equal(modern.getServerCapabilities()?.resources?.subscribe, undefined);
  assert.deepEqual((await modern.listTools()).tools, (await legacy.listTools()).tools);

  await assert.rejects(modern.readResource({ uri: "exeris://docs/adr/999" }));
  const { error } = wire.at(-1);
  assert.equal(error.code, -32602);
  assert.match(error.message, /^MCP error -32602: /);
  await legacy.close();
  await modern.close();
});

test("subscriptions are neither advertised nor accepted", async () => {
  const port = await start();
  const init = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } };
  assert.deepEqual((await rpc(port, "initialize", init)).result.capabilities, { tools: {}, resources: {}, prompts: {} });
  const { error } = await rpc(port, "resources/subscribe", { uri: "exeris://docs/adr-index" });
  assert.equal(error.code, -32601);
  const { resources } = (await rpc(port, "resources/list")).result;
  assert.doesNotMatch(JSON.stringify(resources[0]), /[Ss]ubscri/);
});

test("the session operations of HTTP+SSE and of stateful serving are refused", async () => {
  const port = await start();
  for (const method of ["GET", "DELETE", "PUT", "OPTIONS"]) {
    const reply = await send(port, { method, headers: { Accept: "text/event-stream" } });
    assert.equal(reply.status, 405, method);
    assert.equal(reply.headers.allow, "POST");
  }
  assert.equal((await send(port, { path: "/sse", method: "GET" })).status, 404);
});

// ---------------------------------------------------------------------------
// Who may ask

test("a Host or Origin outside the allowed hosts is refused, and loopback is the default", async () => {
  const port = await start();
  const status = async (headers: Record<string, string>) =>
    (await send(port, { headers: { ...MCP_HEADERS, ...headers }, body: rpcBody("ping") })).status;
  assert.equal(await status({}), 200);
  assert.equal(await status({ Host: "localhost:9999", Origin: "http://localhost:3000" }), 200);
  assert.equal(await status({ Host: "[::1]:80" }), 200);
  assert.equal(await status({ Host: "attacker.example" }), 403);
  assert.equal(await status({ Host: "localhost.attacker.example" }), 403);
  assert.equal(await status({ Origin: "https://attacker.example" }), 403);
  assert.equal(await status({ Origin: "null" }), 403);
});

test("configured hosts replace the loopback default", async () => {
  const port = await start({ allowedHosts: ["mcp.example.org"] });
  const status = async (Host: string) =>
    (await send(port, { headers: { ...MCP_HEADERS, Host }, body: rpcBody("ping") })).status;
  assert.equal(await status("mcp.example.org"), 200);
  assert.equal(await status("localhost"), 403);
});

test("the liveness path answers any host and says nothing else", async () => {
  const port = await start({ requestsPerMinute: 1 });
  for (let i = 0; i < 3; i += 1) {
    const reply = await send(port, { method: "GET", path: "/healthz", headers: { Host: "10.0.0.7:8080" } });
    assert.equal(reply.status, 200);
    assert.equal(reply.text, "ok\n");
    assert.deepEqual(Object.keys(reply.headers).sort(), ["connection", "content-type", "date", "transfer-encoding"]);
  }
});

// ---------------------------------------------------------------------------
// How much, and how often

const ping = (port: number, headers: Record<string, string> = {}) =>
  send(port, { headers: { ...MCP_HEADERS, ...headers }, body: rpcBody("ping") });

test("a client over its rate is answered 429 with Retry-After", async () => {
  const port = await start({ requestsPerMinute: 3 });
  for (let i = 0; i < 3; i += 1) assert.equal((await ping(port)).status, 200);
  const reply = await ping(port);
  assert.equal(reply.status, 429);
  const seconds = Number(reply.headers["retry-after"]);
  assert.ok(seconds >= 1 && seconds <= 20, `Retry-After: ${seconds}`);
  assert.equal(messageOf(reply).error.message, "Rate limit exceeded");
});

test("a batch spends one allowance per message", async () => {
  const port = await start({ requestsPerMinute: 5 });
  const batch = (size: number) =>
    send(port, {
      headers: { ...MCP_HEADERS, "MCP-Protocol-Version": "2025-03-26" },
      body: `[${Array.from({ length: size }, (_, i) => rpcBody("ping", {}, i)).join(",")}]`,
    });
  assert.equal((await batch(6)).status, 400);
  assert.equal((await batch(4)).status, 200);
  assert.equal((await ping(port)).status, 429);
});

test("X-Forwarded-For names nobody unless a proxy is trusted", async () => {
  const port = await start({ requestsPerMinute: 2 });
  assert.equal((await ping(port, { "X-Forwarded-For": "203.0.113.1" })).status, 200);
  assert.equal((await ping(port, { "X-Forwarded-For": "203.0.113.2" })).status, 200);
  assert.equal((await ping(port, { "X-Forwarded-For": "203.0.113.3" })).status, 429);
});

test("behind a trusted proxy only the hop it appended names the client", async () => {
  const port = await start({ requestsPerMinute: 2, trustProxy: true });
  // The client varies what it sends; the proxy appends the same address each time.
  assert.equal((await ping(port, { "X-Forwarded-For": "198.51.100.1, 203.0.113.9" })).status, 200);
  assert.equal((await ping(port, { "X-Forwarded-For": "198.51.100.2, 203.0.113.9" })).status, 200);
  assert.equal((await ping(port, { "X-Forwarded-For": "198.51.100.3, 203.0.113.9" })).status, 429);
  assert.equal((await ping(port, { "X-Forwarded-For": "203.0.113.9, 203.0.113.10" })).status, 200);
});

test("a body over the cap is answered 413, declared or streamed", async () => {
  const port = await start({ maxBodyBytes: 1024 });
  const body = rpcBody("ping", { padding: "x".repeat(4 * 1024 * 1024) });
  const declared = await send(port, { headers: { ...MCP_HEADERS, "Content-Length": Buffer.byteLength(body) }, body });
  assert.equal(declared.status, 413);
  const streamed = await send(port, { headers: { ...MCP_HEADERS, "Transfer-Encoding": "chunked" }, body });
  assert.equal(streamed.status, 413);
  assert.equal((await ping(port)).status, 200);
});

test("a body that is not JSON, or not declared as JSON, is refused", async () => {
  const port = await start();
  const broken = await send(port, { headers: MCP_HEADERS, body: "{" });
  assert.equal(broken.status, 400);
  assert.equal(messageOf(broken).error.code, -32700);
  const text = await send(port, { headers: { ...MCP_HEADERS, "Content-Type": "text/plain" }, body: rpcBody("ping") });
  assert.equal(text.status, 415);
});

test("requests in progress are capped, for one client below the total", async () => {
  const slow = slowServer();
  const port = await start({ maxConcurrent: 2, trustProxy: true }, slow);
  const call = (client: string) =>
    send(port, {
      headers: { ...MCP_HEADERS, "X-Forwarded-For": client },
      body: rpcBody("tools/call", { name: "slow", arguments: {} }),
    });
  const first = call("203.0.113.1");
  await slow.called;
  assert.equal((await call("203.0.113.1")).status, 429);
  // A second client takes the last slot by not finishing its body.
  const stalled = request({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/mcp",
    headers: { ...MCP_HEADERS, "X-Forwarded-For": "203.0.113.2", "Content-Length": 100 },
  });
  stalled.on("error", () => {});
  stalled.write("{");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const third = await call("203.0.113.3");
  assert.equal(third.status, 503);
  assert.equal(third.headers["retry-after"], "1");

  stalled.destroy();
  slow.answer();
  assert.equal(messageOf(await first).result.content[0].text, "done");
  assert.equal((await ping(port, { "X-Forwarded-For": "203.0.113.3" })).status, 200);
});

test("a batch takes one slot per message, up to one client's share", async () => {
  const slow = slowServer();
  const port = await start({ maxConcurrent: 8, trustProxy: true }, slow);
  const batch = (size: number, client: string) =>
    send(port, {
      headers: { ...MCP_HEADERS, "MCP-Protocol-Version": "2025-03-26", "X-Forwarded-For": client },
      body: `[${Array.from({ length: size }, (_, i) => rpcBody("ping", {}, i)).join(",")}]`,
    });
  const tooLarge = await batch(3, "203.0.113.1");
  assert.equal(tooLarge.status, 400);
  assert.equal(messageOf(tooLarge).error.message, "A batch must not hold more than 2 messages");

  const pending = send(port, {
    headers: { ...MCP_HEADERS, "X-Forwarded-For": "203.0.113.1" },
    body: rpcBody("tools/call", { name: "slow", arguments: {} }),
  });
  await slow.called;
  assert.equal((await batch(2, "203.0.113.1")).status, 429);
  assert.equal((await batch(2, "203.0.113.2")).status, 200);
  slow.answer();
  await pending;
  assert.equal((await batch(2, "203.0.113.1")).status, 200);
});

test("one address cannot take every connection", { timeout: 20_000 }, async (t) => {
  const port = await start();
  const sockets = Array.from({ length: 140 }, () => connect(port, "127.0.0.1").on("error", () => {}));
  t.after(() => sockets.forEach((socket) => socket.destroy()));
  let closed = 0;
  await new Promise<void>((resolve) => {
    for (const socket of sockets) {
      socket.on("close", () => {
        closed += 1;
        if (closed === 12) resolve();
      });
    }
  });
  sockets.find((socket) => !socket.destroyed)!.destroy();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await send(port, { method: "GET", path: "/healthz" })).status, 200);
});

test("an oversized body that never ends is cut off", { timeout: 20_000 }, async () => {
  const port = await start({ maxBodyBytes: 1024 }, { discardMs: 200 });
  const started = performance.now();
  const upload = request({ host: "127.0.0.1", port, method: "POST", path: "/mcp", headers: { ...MCP_HEADERS, "Transfer-Encoding": "chunked" } });
  const answered = new Promise<number | undefined>((resolve) => upload.on("response", (res) => resolve(res.resume().statusCode)));
  const cut = new Promise<void>((resolve) => upload.on("close", resolve));
  upload.on("error", () => {});
  const timer = setInterval(() => upload.write("x".repeat(2048)), 20);
  try {
    assert.equal(await answered, 413);
    await cut;
  } finally {
    clearInterval(timer);
  }
  assert.ok(performance.now() - started < 5000);
});

// ---------------------------------------------------------------------------
// For how long

/** Send raw bytes, then nothing; resolves with how long the server kept the connection. */
function stall(port: number, bytes: string): Promise<number> {
  const started = performance.now();
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(bytes));
    socket.on("error", () => {});
    socket.resume();
    socket.on("close", () => resolve(performance.now() - started));
  });
}

test("a request that never completes is cut off", { timeout: 20_000 }, async () => {
  const port = await start({}, { headersMs: 200, requestMs: 400, exchangeMs: 1000 });
  const head = "POST /mcp HTTP/1.1\r\nHost: localhost\r\n";
  assert.ok((await stall(port, head)) < 5000, "headers");
  assert.ok((await stall(port, `${head}Content-Type: application/json\r\nContent-Length: 50\r\n\r\n{`)) < 5000, "body");
  assert.ok((await stall(port, "")) < 5000, "nothing at all");
});

test("a response that takes too long is cut off and frees its slot", { timeout: 20_000 }, async () => {
  const slow = slowServer();
  const port = await start({ maxConcurrent: 1 }, { ...slow, exchangeMs: 300 });
  await assert.rejects(send(port, { headers: MCP_HEADERS, body: rpcBody("tools/call", { name: "slow", arguments: {} }) }));
  assert.equal((await ping(port)).status, 200);
});

test("closing lets a request in progress finish and accepts no other", { timeout: 20_000 }, async () => {
  const slow = slowServer();
  const listener = await listenHttp(slow.serve, { ...HTTP_DEFAULTS, port: 0 });
  const { port } = listener.address;
  const pending = send(port, { headers: MCP_HEADERS, body: rpcBody("tools/call", { name: "slow", arguments: {} }) });
  await slow.called;
  const closed = listener.close();
  await assert.rejects(ping(port), /ECONNREFUSED/);
  slow.answer();
  assert.equal(messageOf(await pending).result.content[0].text, "done");
  await closed;
});

test("closing does not wait for a request that never finishes", { timeout: 20_000 }, async () => {
  const slow = slowServer();
  const listener = await listenHttp(slow.serve, { ...HTTP_DEFAULTS, port: 0 }, { graceMs: 100 });
  const pending = send(listener.address.port, {
    headers: MCP_HEADERS,
    body: rpcBody("tools/call", { name: "slow", arguments: {} }),
  });
  const cut = assert.rejects(pending);
  await slow.called;
  await listener.close();
  await cut;
});
