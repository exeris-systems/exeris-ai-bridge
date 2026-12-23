import { strict as assert } from "node:assert";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";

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
  await server.connect(new StdioServerTransport(withoutEnd(input), output));

  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "slow" } })}\n`);
  await started;
  await new Promise((resolve) => setImmediate(resolve));
  answer();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(JSON.parse(written), { jsonrpc: "2.0", id: 7, result: { content: [] } });
  await server.close();
});
