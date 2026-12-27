import { isSdkAvailable, loadBundle, type BundleState } from "../data/bundle.js";
import { defaultDataRoot, loadDocsSnapshot } from "../data/docs-snapshot.js";
import type { BridgeConfig, Unavailable } from "./env.js";

// Configuration of a server that answers remote clients (ADR-025, amendment
// "The Hosted Transport Is Streamable HTTP").
//
// Nothing here takes an environment or reads the working directory. That is
// the guarantee: a hosted server cannot reach a project, a checkout or a
// launch command because no code path looks for one, not because a check
// turned the result down.

/** What a remote user can do about a family the hosted server does not serve. */
export const RUN_LOCALLY =
  "Run the bridge locally, where it can reach your machine: configure your MCP client to start `npx -y @exeris/ai-bridge` over stdio inside your project.";

function localOnly(reason: string): Unavailable {
  return { state: "unavailable", reason: `This is the hosted server. ${reason}`, remedy: RUN_LOCALLY };
}

/**
 * The configuration of the hosted server: docs-* from the bundled snapshot,
 * and no project, ecosystem or child process.
 *
 * @param dataRoot - the package's `data/`; injectable for tests.
 */
export function hostedConfig(dataRoot: string = defaultDataRoot()): BridgeConfig {
  const snapshot = loadDocsSnapshot(dataRoot);
  return {
    hosted: true,
    mode: "app",
    modeSource: "default",
    ecosystemRoot: null,
    docs:
      snapshot.state === "available"
        ? { ...snapshot, source: "snapshot" }
        : localOnly("It carries no usable documentation snapshot."),
    lsp: localOnly("lsp-* starts a language server over your sources, which a hosted server does not have."),
    kernel: localOnly("kernel-* starts a diagnostics process beside your kernel, which a hosted server cannot reach."),
    project: localOnly("build-* and caps-* read your own project's build output, which a hosted server does not have."),
  };
}

/**
 * The bundled reference data of the hosted server. A bundle that cannot serve
 * sdk-* is reported in terms a remote user can act on.
 *
 * @param dataRoot - the package's `data/`; injectable for tests.
 */
export function hostedBundle(dataRoot?: string): BundleState {
  const bundle = loadBundle(dataRoot);
  return isSdkAvailable(bundle) ? bundle : localOnly("It carries no usable SDK reference data.");
}
