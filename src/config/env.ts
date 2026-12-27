import { realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { defaultDataRoot, loadDocsSnapshot, type SnapshotSource } from "../data/docs-snapshot.js";
import { findArtifactJar, newestReleaseVersion, resolveLocalRepository, type MavenCoordinate } from "./maven.js";

// Config resolution for the two personas the bridge serves (ADR-025,
// 2026-08-16 "Two Personas" amendment):
//
//   P1 — ecosystem contributor: every sibling repo on disk; docs:* / lsp:* /
//        kernel:* all live; the path-sandbox is anchored on the ecosystem root.
//   P2 — application developer: NO ecosystem checkout at all — a Maven
//        dependency on eu.exeris:* and their own sources, nothing else.
//
// P2 is the default. Contributor mode is chosen, never inferred: a checkout on
// disk does not make a machine a contributor's — an application developer may
// clone exeris-docs to read it — and the one behaviour mode changes, which
// launch rung wins, must not flip on what happens to sit next to the install.
//
// Zero-checkout is a hard requirement, not a nicety, so loadConfig() NEVER
// throws. A root that does not resolve disables its family with a structured
// reason + remedy and the server still boots and still serves the families
// that did resolve.
//
// What does NOT vary with the environment is the tool *surface*: tools/list is
// identical on a full checkout and on a bare application project, because 1.0
// freezes it under semver and MCP clients cache it. Only whether a call
// succeeds varies — see src/tools/unavailable.ts.
//
// The path-sandbox is still anchored on a single ecosystem root, derived as
// dirname(docsRoot) rather than from a second env var, because the ADR registry
// links into ../exeris-kernel/…, ../exeris-sdk/… (v0.2.0 locked decision).

/** Which persona the bridge serves: app unless EXERIS_BRIDGE_MODE chose contributor. */
export type BridgeMode = "contributor" | "app";

/**
 * Which rung of the launch ladder produced a child's spec. Ordered by
 * precedence, first hit wins, and `bridge-health` reports which one fired:
 *
 *   env-command  EXERIS_*_COMMAND — a full command line; the escape hatch
 *   env-jar      EXERIS_*_JAR     — a jar this machine already has
 *   m2           a published jar in the local Maven repository, by coordinate
 *   source-tree  mvn against a sibling module; ahead of m2 in contributor mode
 *
 * No rung touches the network. `m2` is what makes the family reachable for an
 * application developer with no checkout.
 */
export type LaunchSource = "env-command" | "env-jar" | "m2" | "source-tree";

/** The tool families whose availability depends on the environment. */
export type ToolFamily = "docs" | "lsp" | "kernel" | "build" | "caps" | "sdk";

/**
 * A family that cannot serve requests in this environment.
 *
 * Both strings are agent-facing — every tool in a dark family returns them,
 * and `bridge-health` lists them — so NEITHER may embed an absolute path.
 * Operator paths go to stderr, never onto the wire. This is the same
 * discipline SandboxEscapeError follows by keeping paths out of `.message`.
 */
export interface Unavailable {
  readonly state: "unavailable";
  /** Why the family is dark, in one sentence. */
  readonly reason: string;
  /** The single most useful thing the operator can do about it. */
  readonly remedy: string;
}

/**
 * The pinned root every `build:*` and `caps:*` read is anchored on: the user's
 * OWN project, not an ecosystem checkout. One resolution serves both families,
 * because both answer questions about the same tree from different artefacts —
 * `caps:*` from `src/main/generated/java/cap-manifest.json`, `build:*` from
 * `target/classes/exeris-metadata/`.
 *
 * `source` records how the root was found, which is the difference between "you
 * pointed me here" and "I guessed from where I was started" — an agent reading
 * an unexpected answer needs to be able to tell those apart.
 */
export interface ProjectConfig {
  readonly state: "available";
  readonly projectRoot: string;
  /** "env" — EXERIS_PROJECT_ROOT; "cwd" — the nearest pom.xml at or above cwd. */
  readonly source: "env" | "cwd";
}

/** The two roots every docs:* read is anchored on. */
export interface DocsRoots {
  /** Absolute, realpath-resolved path to the exeris-docs checkout. */
  readonly docsRoot: string;
  /** Absolute, realpath-resolved path to the parent of docsRoot (= sibling-repo root). */
  readonly ecosystemRoot: string;
}

/**
 * Resolved docs:* configuration.
 *
 * `source` says what answers: an exeris-docs checkout, or the registry
 * snapshot bundled in the package, which serves only when no checkout resolves
 * (ADR-025, 2026-09-30 amendment). For a snapshot the two roots point into it —
 * `ecosystemRoot` is the snapshot's stand-in for the sibling-repo root, not a
 * real ecosystem, which is why BridgeConfig.ecosystemRoot stays null then.
 */
export type DocsConfig = CheckoutDocsConfig | SnapshotDocsConfig;

export interface CheckoutDocsConfig extends DocsRoots {
  readonly state: "available";
  readonly source: "checkout";
}

export interface SnapshotDocsConfig extends DocsRoots {
  readonly state: "available";
  readonly source: "snapshot";
  readonly generatedAt: string;
  readonly sources: readonly SnapshotSource[];
}

/**
 * Launch spec for the LSP child process. Structurally compatible with the
 * transport layer's LspLaunchSpec (command + args); `source` is provenance for
 * bridge:health and is ignored by the spawner.
 */
export interface LspConfig {
  readonly state: "available";
  readonly command: string;
  readonly args: readonly string[];
  readonly source: LaunchSource;
  /** The artifact version, when the spec came from the local Maven repository. */
  readonly artifactVersion?: string;
  /**
   * Workspace root the LSP server indexes for `@ExerisDomain` sources, sent as
   * `rootUri` in the `initialize` handshake. The server walks this tree at
   * initialize time; with no root it returns an empty index. Defaults to the
   * bridge's cwd (the project it was spawned in); override with
   * `EXERIS_LSP_WORKSPACE`.
   */
  readonly workspaceRoot: string;
}

/**
 * Launch spec for the kernel diagnostics CLI child. Structurally compatible
 * with the transport layer's KernelLaunchSpec (command + args); `source` is
 * provenance for bridge:health and is ignored by the spawner.
 */
export interface KernelConfig {
  readonly state: "available";
  readonly command: string;
  readonly args: readonly string[];
  readonly source: LaunchSource;
  /** The artifact version, when the spec came from the local Maven repository. */
  readonly artifactVersion?: string;
}

export interface BridgeConfig {
  /**
   * Set when the server answers remote clients (src/config/hosted.ts). What it
   * says then has to make sense to someone without access to its machine, and
   * must not describe that machine.
   */
  readonly hosted?: true;
  /** The persona the bridge serves: app unless EXERIS_BRIDGE_MODE chose contributor. */
  readonly mode: BridgeMode;
  /** "env" when EXERIS_BRIDGE_MODE pinned the mode, "default" when nothing did. */
  readonly modeSource: "env" | "default";
  /**
   * Parent of the docs checkout, or null in zero-checkout mode. Optional by
   * contract: never assume it exists.
   */
  readonly ecosystemRoot: string | null;
  readonly docs: DocsConfig | Unavailable;
  readonly lsp: LspConfig | Unavailable;
  readonly kernel: KernelConfig | Unavailable;
  /**
   * The user's own project. `build:*` and `caps:*` are both gated on this one
   * resolution and therefore always share a state — kept as a single field
   * rather than two identical copies, with the two family names applied where
   * the vocabulary is agent-facing (bridge-health, the dark-family result).
   */
  readonly project: ProjectConfig | Unavailable;
}

const DEFAULT_DOCS_DIRNAME = "exeris-docs";

/**
 * Resolve the bridge runtime config from the process environment.
 *
 * NEVER throws — see the file header. Every failure to resolve a root becomes
 * an `Unavailable` on the family it belongs to.
 *
 * `mode` is not a mask: it is app unless EXERIS_BRIDGE_MODE chose contributor,
 * it is reported by bridge:health, and it never switches a family off.
 * Availability has exactly one source of truth — whether the family's
 * dependency resolved. App mode still gets docs:* when exeris-docs is on disk.
 * Contributor mode changes two things only: the source tree wins over a
 * published jar in the launch ladder, and a missing root is worded as a
 * misconfiguration to report rather than as the ordinary application state.
 *
 * The `env`, `defaultRoot` and `dataRoot` parameters are injectable for tests.
 * Injecting the install-neighbour default is what makes the zero-checkout
 * branch reachable from a test run that is itself sitting inside an ecosystem
 * checkout, where the real default resolves; injecting the data root keeps a
 * locally generated snapshot out of tests that are not about it.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  defaultRoot: string = defaultDocsRoot(),
  dataRoot: string = defaultDataRoot(),
): BridgeConfig {
  const pinned = resolvePinnedMode(env);
  const docs = resolveDocsConfig(env, pinned, defaultRoot, dataRoot);
  // Only a checkout is an ecosystem. A snapshot serves docs:* but has no
  // module poms to build from, so it never yields an ecosystem root.
  const checkout = docs.state === "available" && docs.source === "checkout";
  const ecosystemRoot = checkout ? docs.ecosystemRoot : null;
  const mode = pinned ?? "app";
  warnIfLocalRepositoryUnresolvable(env);
  const launch: LaunchContext = { env, ecosystemRoot, mode, pinned };
  return {
    mode,
    modeSource: pinned === null ? "default" : "env",
    ecosystemRoot,
    docs,
    lsp: resolveLspConfig(env, launch),
    kernel: resolveChildLaunch("kernel", launch),
    project: resolveProjectConfig(env),
  };
}

/**
 * Resolve the user's own project root for `build:*` / `caps:*`.
 *
 * Two rungs, and the split matters:
 *
 *   env  EXERIS_PROJECT_ROOT — trusted as given. It must be a real directory,
 *        but it is NOT required to contain a pom.xml: an operator naming a root
 *        explicitly has said what they mean, and a build layout this repo has
 *        not anticipated is their business, not ours to veto.
 *   cwd  the nearest pom.xml at or above the working directory. An MCP server
 *        is spawned by the agent inside the developer's project, so cwd is the
 *        honest default; walking up is what makes it work from a module
 *        subdirectory and, in a multi-module build, lands on the module whose
 *        `target/` actually holds the artefacts.
 *
 * Never throws — like every other family, an unresolvable root goes dark with a
 * reason and a remedy rather than failing the boot.
 */
function resolveProjectConfig(env: NodeJS.ProcessEnv): ProjectConfig | Unavailable {
  const explicit = env.EXERIS_PROJECT_ROOT?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    const real = resolveRealDir(explicit);
    if (real !== null) {
      return { state: "available", projectRoot: real, source: "env" };
    }
    warn("EXERIS_PROJECT_ROOT is set but does not resolve to a directory: " + explicit);
    return {
      state: "unavailable",
      reason: "EXERIS_PROJECT_ROOT is set but does not resolve to a directory.",
      remedy: "Point EXERIS_PROJECT_ROOT at the root of the project you are working on, or unset it to use the nearest pom.xml at or above the working directory.",
    };
  }

  const probed = findProjectRoot(cwdOf(env));
  if (probed !== null) {
    return { state: "available", projectRoot: probed, source: "cwd" };
  }
  return {
    state: "unavailable",
    reason:
      "No Maven project was found at or above the working directory, so there is no project to report on.",
    remedy:
      "Start the bridge from inside your project, or set EXERIS_PROJECT_ROOT to its root.",
  };
}

/** Injectable for tests; process.cwd() otherwise. */
function cwdOf(env: NodeJS.ProcessEnv): string {
  const injected = env.EXERIS_TEST_CWD?.trim();
  return injected !== undefined && injected.length > 0 ? injected : process.cwd();
}

/**
 * Walk up from `start` looking for a pom.xml.
 *
 * Bounded rather than "until the root": an unbounded climb on a machine where
 * cwd is deep and no pom exists would stat its way to `/`, and a pom.xml found
 * twelve levels above the working directory is not the project the developer
 * means anyway. Stops at the filesystem root regardless.
 */
function findProjectRoot(start: string): string | null {
  let dir = resolveRealDir(start);
  for (let depth = 0; dir !== null && depth < 12; depth += 1) {
    if (isRealFile(join(dir, "pom.xml"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = resolveRealDir(parent);
  }
  return null;
}

function isRealFile(path: string): boolean {
  try {
    return statSync(realpathSync(path)).isFile();
  } catch {
    return false;
  }
}

/** Everything the launch ladder needs, resolved before the children are. */
interface LaunchContext {
  readonly env: NodeJS.ProcessEnv;
  readonly ecosystemRoot: string | null;
  readonly mode: BridgeMode;
  readonly pinned: BridgeMode | null;
}

/**
 * EXERIS_MAVEN_REPO is the one explicitly-set path here whose failure would
 * otherwise be silent: an unresolvable value simply switches the local
 * repository rung off, which is indistinguishable from a machine that does not
 * have the artifact installed. Every other explicit path in this file already
 * warns when it does not resolve; this closes the gap.
 *
 * Warned once, from here rather than per-family, because the variable is global
 * to the ladder — two families probing must not produce two warnings.
 */
function warnIfLocalRepositoryUnresolvable(env: NodeJS.ProcessEnv): void {
  const configured = env.EXERIS_MAVEN_REPO?.trim();
  if (configured === undefined || configured.length === 0) return;
  if (resolveLocalRepository(env) !== null) return;
  warn(
    `EXERIS_MAVEN_REPO is not an existing directory: ${configured} — the local ` +
      `Maven repository rung of the launch ladder is disabled.`,
  );
}

/**
 * Read EXERIS_BRIDGE_MODE. Unset or blank means the default, app mode.
 * Any other value warns and falls back to the default rather than throwing —
 * a typo in an operator's MCP client config must not take the server down.
 * `auto` gets its own warning because it reads as a request to infer the mode,
 * which the bridge never does.
 */
function resolvePinnedMode(env: NodeJS.ProcessEnv): BridgeMode | null {
  const raw = env.EXERIS_BRIDGE_MODE?.trim().toLowerCase();
  if (raw === undefined || raw.length === 0) return null;
  if (raw === "contributor" || raw === "app") return raw;
  if (raw === "auto") {
    warn(
      `EXERIS_BRIDGE_MODE=auto is not a mode: contributor mode is never inferred, so this runs ` +
        `in the default app mode. Set contributor to prefer the sibling source tree, or unset the variable.`,
    );
    return null;
  }
  warn(
    `EXERIS_BRIDGE_MODE must be contributor or app — got ${JSON.stringify(raw)}; ` +
      `falling back to the default app mode.`,
  );
  return null;
}

/**
 * Resolve the docs roots from `EXERIS_DOCS_ROOT`, falling back to the
 * install-neighbour layout (`../exeris-docs` relative to the package root),
 * and then to the registry snapshot bundled in the package.
 *
 * An explicitly configured root that does not resolve takes the family dark
 * rather than falling through to the snapshot: the operator named a checkout,
 * and quietly answering from a snapshot would hide the typo. Same stance as an
 * unresolvable EXERIS_*_JAR.
 *
 * A pinned contributor with no checkout still gets the snapshot, with a
 * warning: pinning changes wording, never availability.
 */
function resolveDocsConfig(
  env: NodeJS.ProcessEnv,
  pinned: BridgeMode | null,
  defaultRoot: string,
  dataRoot: string,
): DocsConfig | Unavailable {
  const explicit = env.EXERIS_DOCS_ROOT?.trim();
  const configured = explicit !== undefined && explicit.length > 0 ? explicit : null;
  const real = resolveRealDir(configured ?? defaultRoot);
  if (real !== null) {
    return { state: "available", source: "checkout", docsRoot: real, ecosystemRoot: dirname(real) };
  }
  if (configured !== null) {
    warn(`EXERIS_DOCS_ROOT does not resolve to a readable directory: ${configured} — docs:* is unavailable.`);
    return {
      state: "unavailable",
      reason: "EXERIS_DOCS_ROOT is set but does not resolve to a readable directory.",
      remedy:
        "Point EXERIS_DOCS_ROOT at an exeris-docs checkout, or unset it to use the documentation snapshot bundled in the package. The path that failed to resolve is on the bridge's stderr.",
    };
  }

  const snapshot = loadDocsSnapshot(dataRoot);
  if (pinned === "contributor") {
    warn(
      "EXERIS_BRIDGE_MODE=contributor, but no exeris-docs checkout was found next to the bridge " +
        (snapshot.state === "available"
          ? "installation — docs:* answers from the bundled snapshot."
          : "installation — docs:* is unavailable."),
    );
  }
  if (snapshot.state === "available") {
    return {
      state: "available",
      source: "snapshot",
      docsRoot: snapshot.docsRoot,
      ecosystemRoot: snapshot.ecosystemRoot,
      generatedAt: snapshot.generatedAt,
      sources: snapshot.sources,
    };
  }
  if (pinned === "contributor") {
    return {
      state: "unavailable",
      reason:
        "EXERIS_BRIDGE_MODE pins contributor mode, but no exeris-docs checkout was found next to the bridge installation, and no documentation snapshot is bundled.",
      remedy:
        "Set EXERIS_DOCS_ROOT to an exeris-docs checkout, or unset EXERIS_BRIDGE_MODE to run in application-developer mode.",
    };
  }
  return snapshot;
}

/**
 * Resolve the LSP launch spec. The ladder itself lives in resolveChildLaunch;
 * this adds the workspace root, which is lsp-specific.
 *
 * The env vars are split on whitespace into command + args — they do NOT honour
 * shell quoting or globbing (no shell is involved; the spawner exec's the
 * command directly). None of this is agent-supplied: these are operator-supplied
 * executables, never derived from a tool argument, so the path-sandbox does not
 * apply.
 */
function resolveLspConfig(env: NodeJS.ProcessEnv, launch: LaunchContext): LspConfig | Unavailable {
  const explicitWorkspace = env.EXERIS_LSP_WORKSPACE?.trim();
  const workspaceRoot = explicitWorkspace || process.cwd();
  // An empty workspace is legal (a project with no @ExerisDomain sources yet),
  // so a missing root must NOT throw — but a misspelled EXERIS_LSP_WORKSPACE
  // would otherwise yield a silent empty index that looks like "no domains".
  // Warn to stderr (never stdout — that channel is JSON-RPC) when an explicitly
  // set root does not resolve to a directory, so the `[]` is diagnosable.
  if (explicitWorkspace && !isExistingDir(workspaceRoot)) {
    warn(
      `EXERIS_LSP_WORKSPACE is not an existing directory: ${workspaceRoot} — ` +
        `lsp:* tools will return an empty index.`,
    );
  }
  const resolved = resolveChildLaunch("lsp", launch);
  if (resolved.state === "unavailable") return resolved;
  return { ...resolved, workspaceRoot };
}

type ChildFamily = "lsp" | "kernel";

interface ChildFamilySpec {
  /** What the child is, in operator-facing prose. */
  readonly artefact: string;
  readonly commandVar: string;
  readonly jarVar: string;
  readonly versionVar: string;
  /** Module pom, relative to the ecosystem root, for the source-tree rung. */
  readonly pomRelative: string;
  /** Extra Maven args the source-tree rung needs beyond `exec:java`. */
  readonly mavenArgs: readonly string[];
  /**
   * The executable artifact to probe for in the local Maven repository, and the
   * artifact whose newest release names the version — or null when no published
   * artifact is launchable yet, which skips the rung entirely.
   */
  readonly artifact: { readonly target: MavenCoordinate; readonly versionAnchor: MavenCoordinate } | null;
}

// Both children are Java, both are launched the same four ways, and they differ
// only in these values.
//
// NEITHER gets --enable-preview, and the reason is version history rather than
// a blanket rule. exeris-kernel went preview-clean at 0.11.0 — its root pom now
// binds preview to the test-compile execution and the surefire JVM only, citing
// ADR-066 ("the DISTRIBUTED artifact is preview-clean"). Scanning the published
// shaded jars confirms the boundary exactly: 0.10.2 carries 12 preview-stamped
// classes out of 799, and 0.11.0 carries 0 out of 897. exeris-platform uses no
// preview at all.
//
// So the flag is NOT passed, and a pre-0.11.0 kernel jar is out of scope for the
// jar rungs. That is deliberate: adding version-conditional flags would encode
// upstream release history in this file, and the failure is already loud and
// self-describing — the JVM answers "Preview features are not enabled … Try
// running with '--enable-preview'", which the transport surfaces verbatim. An
// operator on an older jar uses EXERIS_KERNEL_COMMAND, which takes a full
// command line for exactly this reason.
//
// The remaining asymmetry is executability: the kernel CLI is published shaded
// with Main-Class in the manifest, so its m2 rung works. The LSP jar is not
// executable, so lsp:* has no m2 rung until the companion shading ask lands
// upstream (ROADMAP cross-repo table, 0.5.0); EXERIS_LSP_JAR still serves
// anyone who builds a runnable jar themselves.
const CHILD_FAMILIES: Record<ChildFamily, ChildFamilySpec> = {
  lsp: {
    artefact: "exeris-platform-lsp",
    commandVar: "EXERIS_LSP_COMMAND",
    jarVar: "EXERIS_LSP_JAR",
    versionVar: "EXERIS_LSP_VERSION",
    pomRelative: "exeris-platform/exeris-platform-lsp/pom.xml",
    mavenArgs: [],
    artifact: null,
  },
  kernel: {
    artefact: "exeris-kernel-diagnostics-cli",
    commandVar: "EXERIS_KERNEL_COMMAND",
    jarVar: "EXERIS_KERNEL_JAR",
    versionVar: "EXERIS_KERNEL_VERSION",
    pomRelative: "exeris-kernel/exeris-kernel-diagnostics-cli/pom.xml",
    mavenArgs: [`-Dexec.mainClass=eu.exeris.kernel.diagnostics.cli.DiagnosticsCli`],
    artifact: {
      target: { groupId: "eu.exeris", artifactId: "exeris-kernel-diagnostics-cli" },
      versionAnchor: { groupId: "eu.exeris", artifactId: "exeris-kernel-core" },
    },
  },
};

interface ChildLaunch {
  readonly state: "available";
  readonly command: string;
  readonly args: readonly string[];
  readonly source: LaunchSource;
  readonly artifactVersion?: string;
}

/**
 * Walk the launch ladder for one child family. First hit wins; nothing here
 * touches the network.
 */
function resolveChildLaunch(family: ChildFamily, launch: LaunchContext): ChildLaunch | Unavailable {
  const { env, ecosystemRoot, mode, pinned } = launch;
  const spec = CHILD_FAMILIES[family];

  // Rung 1 — a full command line. The escape hatch: anything the other rungs
  // cannot express (a different JDK, an agent, a wrapper script) goes here.
  const command = env[spec.commandVar]?.trim();
  if (command !== undefined && command.length > 0) {
    const tokens = command.split(/\s+/);
    return { state: "available", command: tokens[0], args: tokens.slice(1), source: "env-command" };
  }

  // Rung 2 — a jar this machine already has. An explicitly named jar that is
  // not there takes the family dark rather than quietly falling through: the
  // operator named a mechanism, and silently using a different one would hide
  // the typo. Same stance as an unresolvable EXERIS_DOCS_ROOT.
  const jar = env[spec.jarVar]?.trim();
  if (jar !== undefined && jar.length > 0) {
    if (!isExistingFile(jar)) {
      warn(`${spec.jarVar} does not point at an existing file: ${jar} — ${family}:* is unavailable.`);
      return {
        state: "unavailable",
        reason: `${spec.jarVar} is set but does not point at an existing file.`,
        remedy:
          `Point ${spec.jarVar} at a runnable ${spec.artefact} jar, or unset it to let the bridge ` +
          `resolve one itself. The path that failed is on the bridge's stderr.`,
      };
    }
    return { state: "available", ...jarLaunch(env, jar), source: "env-jar" };
  }

  // Rungs 3 and 4 — a published jar from the local Maven repository, and a
  // build from the sibling checkout. Their ORDER depends on the mode, and this
  // is the one place mode changes behaviour rather than merely describing it:
  //
  //   contributor — the source tree wins. Someone with the checkout is working
  //     ON that tree; answering from a released jar would report the state of
  //     code they are not editing, and they would have no reason to suspect it.
  //     A slow, correct answer beats a fast, quietly stale one.
  //   app — there is usually no tree at all, and where one exists it is not
  //     what the developer is working on, so the published jar wins.
  //
  // This is preference, not gating: whichever rung is second still fires when
  // the first cannot, so availability keeps its single source of truth.
  const rungs = mode === "contributor" ? [sourceTreeRung, localRepositoryRung] : [localRepositoryRung, sourceTreeRung];
  for (const rung of rungs) {
    const hit = rung(spec, launch);
    if (hit !== null) return hit;
  }

  return noLaunchSpec(spec, ecosystemRoot, pinned);
}

/**
 * Build from the sibling checkout — only when the module is actually there. An
 * ecosystem root that predates the module would otherwise produce a spec that
 * fails at spawn time.
 *
 * `-q` silences Maven's own [INFO]/[WARNING] lines, which would otherwise land
 * on the same stdout the framing decoders read and desync them. Both children
 * write their protocol to stdout and their logs to stderr, so with `-q` the
 * channel stays clean; the integration tests exercise exactly this.
 */
function sourceTreeRung(spec: ChildFamilySpec, { ecosystemRoot }: LaunchContext): ChildLaunch | null {
  if (ecosystemRoot === null) return null;
  const pom = join(ecosystemRoot, spec.pomRelative);
  if (!isExistingFile(pom)) return null;
  return {
    state: "available",
    command: "mvn",
    args: ["-q", "-f", pom, "exec:java", ...spec.mavenArgs],
    source: "source-tree",
  };
}

/** A published jar in the local Maven repository — the rung that needs no checkout. */
function localRepositoryRung(spec: ChildFamilySpec, { env }: LaunchContext): ChildLaunch | null {
  const resolved = spec.artifact === null ? null : resolveFromLocalRepository(env, spec);
  if (resolved === null) return null;
  return {
    state: "available",
    ...jarLaunch(env, resolved.jar),
    source: "m2",
    artifactVersion: resolved.version,
  };
}

/**
 * Rung 3: find a runnable jar in the local Maven repository.
 *
 * The version comes from the newest RELEASE of the anchor artifact present in
 * that repository — NOT from the user's project dependency graph, which would
 * need a Maven invocation and therefore a network round-trip on the boot path.
 * Those usually agree, because the anchor is a dependency the project resolved.
 * When they do not, `<FAMILY>_VERSION` pins it.
 */
function resolveFromLocalRepository(
  env: NodeJS.ProcessEnv,
  spec: ChildFamilySpec,
): { jar: string; version: string } | null {
  if (spec.artifact === null) return null;
  const repo = resolveLocalRepository(env);
  if (repo === null) return null;

  const pinnedVersion = env[spec.versionVar]?.trim();
  if (pinnedVersion !== undefined && pinnedVersion.length > 0) {
    const jar = findArtifactJar(repo, spec.artifact.target, pinnedVersion);
    if (jar !== null) return { jar, version: pinnedVersion };
    // Unlike the JAR variable, this one does not name a launch mechanism — it
    // only qualifies this rung — so a miss warns and lets the ladder continue.
    warn(
      `${spec.versionVar}=${pinnedVersion} has no ${spec.artifact.target.artifactId} jar in the ` +
        `local Maven repository — continuing down the launch ladder.`,
    );
    return null;
  }

  const version = newestReleaseVersion(repo, spec.artifact.versionAnchor);
  if (version === null) return null;
  const jar = findArtifactJar(repo, spec.artifact.target, version);
  return jar === null ? null : { jar, version };
}

/**
 * The `java` binary for a jar launch. Honours JAVA_HOME — the universal
 * convention — instead of inventing an Exeris-specific variable, and otherwise
 * takes whatever is on PATH. An operator who needs more control uses rung 1,
 * which accepts a full command line.
 */
function javaCommand(env: NodeJS.ProcessEnv): string {
  const binary = process.platform === "win32" ? "java.exe" : "java";
  const home = env.JAVA_HOME?.trim();
  return home !== undefined && home.length > 0 ? join(home, "bin", binary) : binary;
}

function jarLaunch(env: NodeJS.ProcessEnv, jar: string): { command: string; args: readonly string[] } {
  return { command: javaCommand(env), args: ["-jar", jar] };
}

/**
 * The dark state for a child family: no rung fired. The remedy names the rungs
 * that could realistically be made to fire on this machine, which differs by
 * family — lsp:* has no local-repository rung until its artifact is published
 * as an executable jar.
 */
function noLaunchSpec(
  spec: ChildFamilySpec,
  ecosystemRoot: string | null,
  pinned: BridgeMode | null,
): Unavailable {
  const checkout =
    ecosystemRoot === null
      ? "there is no ecosystem checkout to build it from"
      : `the ecosystem checkout has no ${spec.pomRelative}`;
  const repoClause =
    spec.artifact === null
      ? ""
      : `, no ${spec.artifact.target.artifactId} jar was found in the local Maven repository`;
  const prefix =
    pinned === "contributor" ? "EXERIS_BRIDGE_MODE pins contributor mode, but " : "";
  const repoRemedy =
    spec.artifact === null
      ? ""
      : ` The bridge also looks for a published jar in your local Maven repository; ` +
        `"mvn dependency:get -Dartifact=${spec.artifact.target.groupId}:${spec.artifact.target.artifactId}:<version>" ` +
        `puts one there (it resolves from GitHub Packages, so it needs PACKAGES_READ_TOKEN).`;
  return {
    state: "unavailable",
    reason:
      `${prefix}no launch spec for ${spec.artefact}: ${spec.commandVar} and ${spec.jarVar} are unset` +
      `${repoClause}, and ${checkout}.`,
    remedy:
      `Set ${spec.jarVar} to a runnable ${spec.artefact} jar, or ${spec.commandVar} to a command that ` +
      `starts it on stdio.${repoRemedy}`,
  };
}

/** Non-throwing existence+file probe, for launch specs that name a jar or pom. */
function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Locate the default exeris-docs checkout: sibling of the bridge install root.
 *
 * After build, this file lives at `dist/config/env.js`. Walking up three
 * levels (`config → dist → package root → ecosystem`) lands at the parent
 * directory; appending the docs dirname yields the sibling checkout. Local
 * dev (cloning under `~/exeris-systems/`) gets this for free; an
 * npm-installed deployment resolves it inside `node_modules/@exeris/`, where
 * no such sibling exists — which is exactly the zero-checkout case.
 */
function defaultDocsRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "..", "..", DEFAULT_DOCS_DIRNAME);
}

/** Non-throwing existence+directory probe for warn-only diagnostics. */
function isExistingDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Realpath-resolve `path` and return it only if it is an existing directory.
 * Returns null for every failure mode (missing, unreadable, a file rather than
 * a directory) — the caller turns that into a family-level `Unavailable`.
 */
function resolveRealDir(path: string): string | null {
  try {
    const real = realpathSync(path);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** Operator-facing diagnostic. stderr only — stdout is the MCP channel. */
function warn(message: string): void {
  process.stderr.write(`[exeris-ai-bridge] warning: ${message}\n`);
}
