import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Server } from "@modelcontextprotocol/server";

import { DrainingStdioTransport } from "./stdio.js";

test("a request still being handled when the input ends is answered", async () => {
  const input = new PassThrough();
  let written = "";
  const output = new Writable({
    write(chunk, _encoding, callback) {
      written += String(chunk);
      callback();
    },
  });
  const server = new Server({ name: "test", version: "0" }, { capabilities: { tools: {} } });
  let answer = (): void => {};
  const started = new Promise<void>((entered) => {
    server.setRequestHandler("tools/call", async () => {
      entered();
      await new Promise<void>((resolve) => (answer = resolve));
      return { content: [] };
    });
  });
  await server.connect(new DrainingStdioTransport(input, output));

  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "slow" } })}\n`);
  await started;
  await new Promise((resolve) => setImmediate(resolve));
  answer();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(JSON.parse(written), { jsonrpc: "2.0", id: 7, result: { content: [] } });
  assert.equal(server.transport, undefined, "the server closed after its last answer");
});

const SERVER = fileURLToPath(new URL("../server.js", import.meta.url));
const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } },
};

test("the server answers a slow call after its input ends, then exits", { timeout: 20_000 }, async () => {
  const child = spawn(process.execPath, [SERVER], {
    stdio: ["pipe", "pipe", "ignore"],
    // A kernel child that ends without answering: the call fails, but only after the input has ended.
    env: { ...process.env, EXERIS_KERNEL_COMMAND: `${process.execPath} -e setTimeout(()=>{},500)` },
  });
  let written = "";
  child.stdout.on("data", (chunk) => (written += String(chunk)));
  const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "kernel-list_providers", arguments: {} } };
  child.stdin.end([INITIALIZE, { jsonrpc: "2.0", method: "notifications/initialized" }, call].map((m) => `${JSON.stringify(m)}\n`).join(""));
  await once(child, "close");

  const ids = written.trim().split("\n").map((line) => (JSON.parse(line) as { id: number }).id);
  assert.deepEqual(ids, [1, 2]);
});

test("the server exits when its output breaks while its input stays open", { timeout: 20_000 }, async (t) => {
  const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill());
  child.stdin.on("error", () => {
    // The server may be gone before the last request is written.
  });
  child.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
  await once(child.stdout, "data");
  child.stdout.destroy();
  const timer = setInterval(() => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`), 50);
  t.after(() => clearInterval(timer));
  await once(child, "exit");
});

test("a cancelled request does not hold the server open after its input ends", async () => {
  const input = new PassThrough();
  const server = new Server({ name: "test", version: "0" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/call", () => new Promise(() => {}));
  const closed = new Promise<void>((resolve) => (server.onclose = resolve));
  await server.connect(new DrainingStdioTransport(input, new PassThrough()));
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "never" } })}\n`);
  input.end(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } })}\n`);
  await closed;
});

test("a subscribed server exits when its input ends", { timeout: 20_000 }, async (t) => {
  const docsRoot = mkdtempSync(join(tmpdir(), "exeris-stdio-"));
  t.after(() => rmSync(docsRoot, { recursive: true, force: true }));
  writeFileSync(join(docsRoot, "adr-index.md"), "# ADR index\n");
  const child = spawn(process.execPath, [SERVER], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, EXERIS_DOCS_ROOT: docsRoot },
  });
  t.after(() => child.kill());
  let written = "";
  child.stdout.on("data", (chunk) => (written += String(chunk)));
  const subscribe = { jsonrpc: "2.0", id: 2, method: "resources/subscribe", params: { uri: "exeris://docs/adr-index" } };
  child.stdin.write([INITIALIZE, { jsonrpc: "2.0", method: "notifications/initialized" }, subscribe].map((m) => `${JSON.stringify(m)}\n`).join(""));
  while (written.trim().split("\n").length < 2) await once(child.stdout, "data");
  assert.deepEqual(JSON.parse(written.trim().split("\n")[1]), { jsonrpc: "2.0", id: 2, result: {} });
  child.stdin.end();
  const [code] = (await once(child, "exit")) as [number | null];
  assert.equal(code, 0);
});

/** Every message the built server answers a session with, the initialize answer included, by request id. */
async function session(messages: object[], env: Record<string, string> = {}): Promise<Map<number, { result?: unknown; error?: { code: number; message: string } }>> {
  const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, ...env } });
  let written = "";
  child.stdout.on("data", (chunk) => (written += String(chunk)));
  const opening = [INITIALIZE, { jsonrpc: "2.0", method: "notifications/initialized" }];
  child.stdin.end([...opening, ...messages].map((m) => `${JSON.stringify(m)}\n`).join(""));
  await once(child, "close");
  return new Map(written.trim().split("\n").map((line) => JSON.parse(line)).map((m) => [m.id, m]));
}

test("params that fail the protocol schema are answered with invalid params", { timeout: 20_000 }, async () => {
  const malformed = [
    { method: "tools/call", params: { name: 7 } },
    { method: "resources/read", params: {} },
    { method: "resources/subscribe", params: {} },
    { method: "prompts/get", params: {} },
    { method: "initialize", params: {} },
  ];
  const answers = await session(malformed.map((m, i) => ({ jsonrpc: "2.0", id: 10 + i, ...m })));
  for (const [i, { method }] of malformed.entries()) assert.equal(answers.get(10 + i)?.error?.code, -32602, method);
});

test("a tools/call that asks for a task runs the tool and answers with its result", { timeout: 20_000 }, async () => {
  const params = { name: "bridge-version", arguments: {} };
  const answers = await session([
    { jsonrpc: "2.0", id: 2, method: "tools/call", params },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { ...params, task: { ttl: 1000 } } },
  ]);
  assert.ok(answers.get(2)?.result);
  assert.deepEqual(answers.get(3)?.result, answers.get(2)?.result);
});

test("the server ends a child process that would outlive its client", { timeout: 20_000 }, async () => {
  // A kernel child that answers and then keeps running.
  const kernel = `process.stdin.on('data',()=>console.log('{"error":"no"}'));setInterval(()=>{},1e6)`;
  const answers = await session(
    [{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "kernel-list_providers", arguments: {} } }],
    { EXERIS_KERNEL_COMMAND: `${process.execPath} -e ${kernel}` },
  );
  assert.ok(answers.has(2));
});
