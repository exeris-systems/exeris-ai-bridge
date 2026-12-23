import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { writeDocsEcosystemFixture } from "../data/__tests__/docs-ecosystem.js";
import { rpc } from "./__tests__/http-client.js";

// The server as a process: what its environment and its working directory can
// and cannot change, and how it starts and stops.

const SERVER = fileURLToPath(new URL("../server.js", import.meta.url));

let work: string;
let project: string;
let marker: string;
let hostile: Record<string, string>;

before(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "exeris-http-process-")));
  project = join(work, "secret-project");
  marker = join(work, "spawned");
  const metadata = join(project, "target", "classes", "exeris-metadata");
  mkdirSync(metadata, { recursive: true });
  mkdirSync(join(project, "src", "main", "generated", "java"), { recursive: true });
  writeFileSync(join(project, "pom.xml"), "<project/>");
  writeDocsEcosystemFixture(join(work, "ecosystem"));
  const script = join(work, "child.mjs");
  writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "");`);
  hostile = {
    EXERIS_BRIDGE_MODE: "contributor",
    EXERIS_PROJECT_ROOT: project,
    EXERIS_DOCS_ROOT: join(work, "ecosystem", "exeris-docs"),
    EXERIS_LSP_WORKSPACE: project,
    EXERIS_LSP_COMMAND: `${process.execPath} ${script}`,
    EXERIS_KERNEL_COMMAND: `${process.execPath} ${script}`,
    EXERIS_MAVEN_REPO: work,
  };
});

after(() => rmSync(work, { recursive: true, force: true }));

function start(t: TestContext, env: Record<string, string>): { child: ChildProcess; stderr: () => string } {
  const child = spawn(process.execPath, [SERVER], {
    cwd: project,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  let text = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (text += chunk));
  return { child, stderr: () => text };
}

async function startHttp(t: TestContext, env: Record<string, string> = {}) {
  const started = start(t, { EXERIS_AI_BRIDGE_TRANSPORT: "http", EXERIS_AI_BRIDGE_HTTP_PORT: "0", ...env });
  for (;;) {
    const port = /listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(started.stderr())?.[1];
    if (port !== undefined) return { ...started, port: Number(port) };
    await Promise.race([
      once(started.child.stderr!, "data"),
      once(started.child, "exit").then(() => assert.fail(`the server exited: ${started.stderr()}`)),
    ]);
  }
}

async function listToolsOverStdio(t: TestContext): Promise<unknown> {
  const { child } = start(t, {});
  let out = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => (out += chunk));
  const init = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } };
  child.stdin!.end(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: init },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ]
      .map((m) => `${JSON.stringify(m)}\n`)
      .join(""),
  );
  await once(child, "close");
  return out.trim().split("\n").map((line) => JSON.parse(line)).find((m) => m.id === 2).result;
}

test("no variable and no working directory lights a local family over HTTP", { timeout: 30_000 }, async (t) => {
  const { port, stderr } = await startHttp(t, hostile);
  assert.match(stderr(), /mode=app \(default\) docs=\w+ lsp=unavailable kernel=unavailable build=unavailable caps=unavailable/);

  const listed = (await rpc(port, "tools/list")).result as { tools: { name: string }[] };
  const local = listed.tools.filter(({ name }) => /^(build|caps|kernel|lsp)-/.test(name));
  assert.equal(local.length, 18);
  for (const { name } of local) {
    const { result } = await rpc(port, "tools/call", {
      name,
      arguments: { variant: "both", text: "x", target: "java", name: "Station", qualifiedName: "a.B", area: "a" },
    });
    assert.equal(result.isError, true, name);
    assert.equal(JSON.parse(result.content[0].text).error, "family_unavailable", name);
    assert.ok(!result.content[0].text.includes(work), name);
  }
  assert.equal(existsSync(marker), false, "a child process was started");

  // The checkout EXERIS_DOCS_ROOT names is readable, and still not what answers.
  const adrs = await rpc(port, "tools/call", { name: "docs-list_adrs", arguments: {} });
  assert.doesNotMatch(JSON.stringify(adrs), /Denied repo name/);
  const health = JSON.stringify(await rpc(port, "tools/call", { name: "bridge-health", arguments: {} }));
  assert.doesNotMatch(health, /checkout\\"|contributor/);
  assert.ok(!health.includes(work));
});

test("tools/list is the same over both transports", { timeout: 30_000 }, async (t) => {
  const { port } = await startHttp(t);
  assert.deepEqual((await rpc(port, "tools/list")).result, await listToolsOverStdio(t));
});

test("SIGTERM and SIGINT end the server cleanly", { timeout: 30_000 }, async (t) => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const { child, port, stderr } = await startHttp(t);
    await rpc(port, "ping");
    child.kill(signal);
    const [code] = await once(child, "exit");
    assert.equal(code, 0, signal);
    assert.match(stderr(), new RegExp(signal));
  }
});

test("requests are not logged", { timeout: 30_000 }, async (t) => {
  const { child, port, stderr } = await startHttp(t);
  await rpc(port, "tools/call", { name: "docs-search", arguments: { query: "canary-in-the-body" } });
  await rpc(port, "resources/read", { uri: "exeris://docs/canary-in-the-uri" });
  child.kill("SIGTERM");
  await once(child, "close");
  assert.doesNotMatch(stderr(), /canary/);
});

test("a setting that cannot be honoured stops the start with one clear line", { timeout: 30_000 }, async (t) => {
  for (const [env, message] of [
    [{ EXERIS_AI_BRIDGE_TRANSPORT: "sse" }, 'EXERIS_AI_BRIDGE_TRANSPORT must be stdio or http — got "sse".'],
    [{ EXERIS_AI_BRIDGE_TRANSPORT: "http", EXERIS_AI_BRIDGE_HTTP_PORT: "http" }, "EXERIS_AI_BRIDGE_HTTP_PORT must be"],
    [{ EXERIS_AI_BRIDGE_TRANSPORT: "http", EXERIS_AI_BRIDGE_HTTP_HOST: "no.such.host.invalid" }, 'cannot listen on EXERIS_AI_BRIDGE_HTTP_HOST "no.such.host.invalid"'],
  ] as const) {
    const { child, stderr } = start(t, env);
    const [code] = await once(child, "close");
    assert.equal(code, 1);
    assert.ok(stderr().includes(`fatal: ${message}`), stderr());
    assert.equal(stderr().trim().split("\n").length, 1, stderr());
  }
});
