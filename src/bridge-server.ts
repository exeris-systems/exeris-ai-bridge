import { ProtocolErrorCode } from "@modelcontextprotocol/server";

import type { BridgeConfig } from "./config/env.js";
import { isSdkAvailable, type BundleState } from "./data/bundle.js";
import { buildInstructions } from "./instructions.js";
import { registerPrompts } from "./prompts/index.js";
import { BridgeProtocolError, BridgeServer } from "./protocol/server.js";
import { registerResources } from "./resources/index.js";
import { registerBridgeTools } from "./tools/bridge/index.js";
import { registerBuildTools } from "./tools/build/index.js";
import { registerCapsTools } from "./tools/caps/index.js";
import { registerDocsTools } from "./tools/docs/index.js";
import { registerKernelTools } from "./tools/kernel/index.js";
import { registerLspTools } from "./tools/lsp/index.js";
import { registerSdkTools } from "./tools/sdk/index.js";
import { KernelAdapter } from "./transport/kernel-adapter.js";
import { LspClient } from "./transport/lsp-client.js";
import { getServerVersion } from "./version.js";

const SERVER_NAME = "exeris-ai-bridge";

/** Builds one MCP server; `modern` when it will answer on protocol revision 2026-07-28 or later. */
export type BridgeServerFactory = (options?: { readonly modern?: boolean }) => BridgeServer;

/**
 * Composes the tool registries, resources and prompts into MCP servers. Both
 * transports use it, so what they serve differs only through `config`.
 *
 * What the families share, including the child-process transports, is built
 * once here; each server gets its own subscription state.
 *
 * @param bundleRoot - where the bundled data is read from; injectable for tests.
 */
export function bridgeServerFactory(
  config: BridgeConfig,
  bundle: BundleState,
  bundleRoot?: string,
): BridgeServerFactory {
  // The child-process transports are built here rather than inside each family
  // registry, so bridge:health reports on the SAME instances the families use —
  // a separate instance would report a state nothing else ever reaches.
  // Construction does not spawn; the child starts lazily on the first request.
  // A dark family gets `undefined`, which leaves the registry's own dark path
  // intact: an injected transport is exactly what overrides config-time
  // unavailability, so handing one in here would wrongly light the family up.
  const lsp = config.lsp.state === "available" ? new LspClient(config.lsp) : undefined;
  const kernel = config.kernel.state === "available" ? new KernelAdapter(config.kernel) : undefined;
  const hosted = config.hosted === true;
  const identity = { name: SERVER_NAME, version: getServerVersion() };
  const instructions = buildInstructions(config, bundle);

  const familyTools = [
    ...registerDocsTools(config),
    ...registerLspTools(config, lsp),
    ...registerKernelTools(config, kernel),
    ...registerBuildTools(config, bundle, bundleRoot),
    ...registerCapsTools(config),
    ...registerSdkTools(bundle, config.project, bundleRoot),
  ];

  return ({ modern = false } = {}) => {
    const server = new BridgeServer(
      identity,
      {
        // A hosted server answers each request on its own and serves immutable
        // content, so it has no subscription to keep and does not offer one.
        capabilities: { tools: {}, resources: hosted ? {} : { subscribe: true }, prompts: {} },
        instructions,
      },
      { modern, redactInternalErrors: hosted },
    );
    const resources = registerResources(server, config, bundle, { bundleRoot });

    const tools = new Map(
      [...familyTools, ...registerBridgeTools(config, { lsp, kernel, resources }, bundle, bundleRoot)].map((tool) => [
        tool.definition.name,
        tool,
      ]),
    );

    server.setRequestHandler("tools/list", () => ({
      tools: [...tools.values()].map((t) => t.definition),
    }));

    server.setRequestHandler("tools/call", async (request) => {
      const tool = tools.get(request.params.name);
      if (!tool) {
        const message = `Unknown tool: ${request.params.name}`;
        throw hosted ? new BridgeProtocolError(ProtocolErrorCode.InvalidParams, message) : new Error(message);
      }
      return await tool.handler(request.params.arguments ?? {});
    });

    registerPrompts(server, config, bundle, bundleRoot);

    // The children exist only for a local client, which has one server. Still
    // running, they would keep the process alive after that client left.
    const previousOnClose = server.onclose;
    server.onclose = () => {
      lsp?.dispose();
      kernel?.dispose();
      previousOnClose?.();
    };
    return server;
  };
}

/**
 * One stderr line naming the mode and which families are live. MCP clients
 * surface a server's stderr in their logs, so this is the cheapest answer to
 * "why did docs:* say it was unavailable" — and over stdio, stderr is the only
 * channel available, stdout being the MCP transport.
 */
export function bootSummary(config: BridgeConfig, bundle: BundleState): string {
  const sdkState = isSdkAvailable(bundle) ? "available" : "unavailable";
  const families = [
    `docs=${config.docs.state}`,
    `lsp=${config.lsp.state}`,
    `kernel=${config.kernel.state}`,
    // build:* and caps:* are gated on one project resolution and so always
    // share a state; both are named anyway, because the operator reading this
    // line is looking for the family whose tool just went dark, not for the
    // config field behind it.
    `build=${config.project.state}`,
    `caps=${config.project.state}`,
    `sdk=${sdkState}`,
  ].join(" ");
  return `[exeris-ai-bridge] mode=${config.mode} (${config.modeSource}) ${families}\n`;
}
