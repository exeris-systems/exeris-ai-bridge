#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { bootSummary, bridgeServerFactory } from "./bridge-server.js";
import { loadConfig } from "./config/env.js";
import { loadBundle } from "./data/bundle.js";
import { withoutEnd } from "./protocol/stdio.js";

async function main(): Promise<void> {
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

main().catch((err) => {
  console.error("[exeris-ai-bridge] fatal:", err);
  process.exit(1);
});
