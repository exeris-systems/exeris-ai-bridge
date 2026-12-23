#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { bootSummary, bridgeServerFactory } from "./bridge-server.js";
import { loadConfig } from "./config/env.js";
import { hostedBundle, hostedConfig } from "./config/hosted.js";
import { loadHttpSettings, resolveTransport, StartupError } from "./config/transport.js";
import { loadBundle } from "./data/bundle.js";
import { listenHttp, MCP_PATH } from "./http/listener.js";
import { withoutEnd } from "./protocol/stdio.js";

async function main(): Promise<void> {
  if (resolveTransport() === "http") await serveHttp();
  else await serveStdio();
}

async function serveStdio(): Promise<void> {
  // Never throws: a family whose dependency did not resolve is dark, not fatal
  // (src/config/env.ts). The server boots on a machine with no ecosystem
  // checkout at all — that is the P2 contract, not a degraded mode.
  const config = loadConfig();

  // Read once at boot, like the config: the bundle ships inside the package and
  // cannot change under a running server.
  const bundle = loadBundle();
  process.stderr.write(bootSummary(config, bundle));

  const server = bridgeServerFactory(config, bundle)();
  const input = withoutEnd(process.stdin);
  const previousOnClose = server.onclose;
  server.onclose = () => {
    input.release();
    previousOnClose?.();
  };
  await server.connect(new StdioServerTransport(input.stream));
}

async function serveHttp(): Promise<void> {
  const settings = loadHttpSettings();
  const config = hostedConfig();
  const bundle = hostedBundle();
  const create = bridgeServerFactory(config, bundle);
  const listener = await listenHttp(({ era }) => create({ modern: era === "modern" }), settings).catch((err: NodeJS.ErrnoException) => {
    throw new StartupError(
      `cannot listen on EXERIS_AI_BRIDGE_HTTP_HOST ${JSON.stringify(settings.host)}, EXERIS_AI_BRIDGE_HTTP_PORT ${settings.port}: ${err.code ?? err.message}.`,
    );
  });

  const { address, port, family } = listener.address;
  const authority = family === "IPv6" ? `[${address}]:${port}` : `${address}:${port}`;
  process.stderr.write(bootSummary(config, bundle));
  process.stderr.write(
    `[exeris-ai-bridge] listening on http://${authority}${MCP_PATH} for hosts ${settings.allowedHosts.join(", ")}\n`,
  );

  // Once per signal, so that a second one ends the process at once.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      process.stderr.write(`[exeris-ai-bridge] ${signal}: finishing requests in progress\n`);
      void listener.close();
    });
  }
}

main().catch((err) => {
  console.error("[exeris-ai-bridge] fatal:", err instanceof StartupError ? err.message : err);
  process.exit(1);
});
