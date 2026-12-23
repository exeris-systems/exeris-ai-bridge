import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { withoutEnd } from "./stdio.js";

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
  await server.connect(new StdioServerTransport(withoutEnd(input).stream, output));

  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "slow" } })}\n`);
  await started;
  await new Promise((resolve) => setImmediate(resolve));
  answer();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(JSON.parse(written), { jsonrpc: "2.0", id: 7, result: { content: [] } });
  await server.close();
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
