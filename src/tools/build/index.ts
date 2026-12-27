import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { BridgeConfig, ProjectConfig, Unavailable } from "../../config/env.js";
import { resolveProjectToolingVersion } from "../../config/tooling-pin.js";
import { loadBundle, type BundleState } from "../../data/bundle.js";
import { loadAppStarter } from "../../data/app-starter.js";
import { loadBriefSchema } from "../../data/brief-schema.js";
import {
  loadGeneratorCatalogue,
  type CatalogueState,
  type OutputRoot,
} from "../../data/generator-catalogue.js";
import { resolveInside, SandboxEscapeError } from "../../fs/sandbox.js";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { RegisteredTool } from "../types.js";
import { guard } from "../unavailable.js";
import { getStarterTool } from "./starter.js";
import { validateBriefTool, type BriefDeps } from "./brief-tool.js";
import {
  looksLikeExerisOutput,
  MAX_DIAGNOSTIC_CHARS,
  scanDiagnostics,
} from "./diagnostics.js";
import {
  explainArtefact,
  GENERATED_ROOT,
  GENERATED_TREES,
  GITIGNORE_ENTRY,
  INTEGRATION_TEST_GENERATED_ROOT,
  MANIFEST_NAME,
  matchesEntity,
  OWNED_ROOT,
  parseCodegenManifest,
  TEST_GENERATED_ROOT,
} from "./artefacts.js";
import { computeToolingSkew } from "./tooling-skew.js";
import { previewGenerationTool, type PreviewDeps } from "./preview/tool.js";
import {
  classifyMetadataFile,
  isJavaSimpleName,
  MetadataShapeError,
  parseMetadataEnvelope,
  prefixFor,
  type MetadataEntry,
  type MetadataKind,
} from "./shapes.js";

// build:* — read-only questions about the USER'S OWN build output. Nothing here
// runs a build, and no handler writes into the project: this family reads what
// `mvn compile` already produced and nothing else (ADR-025 §"Preview, never
// write"; the no-mutation hard constraint extended across families by the
// 2026-06-24 amendment).
//
// Source of truth is the annotation processor's own output directory —
// CLASS_OUTPUT/exeris-metadata, i.e. target/classes/exeris-metadata for a
// Maven build (ExerisDomainProcessor.METADATA_DIR).

const METADATA_DIR = "target/classes/exeris-metadata";

const KINDS: readonly MetadataKind[] = ["domain", "enum", "capability", "view"];

type BuildFamily = { readonly state: "available"; readonly project: ProjectConfig } | Unavailable;

/**
 * `bundle` and `rootOverride` are injectable for tests; production reads the
 * bundle shipped in the package. The generator catalogue and the application
 * starter are loaded once, here, so a catalogue or starter the bridge cannot
 * use is a state every call reports rather than a failure each call
 * rediscovers.
 */
export function registerBuildTools(
  config: BridgeConfig,
  bundle: BundleState = loadBundle(),
  rootOverride?: string,
  preview: PreviewDeps = {},
  brief: BriefDeps = {},
): RegisteredTool[] {
  const catalogue = loadGeneratorCatalogue(bundle, rootOverride);
  const handle: BuildFamily =
    config.project.state === "available"
      ? { state: "available", project: config.project }
      : config.project;
  return [
    listDomainsTool(handle),
    getDomainMetadataTool(handle),
    explainArtefactsTool(handle, catalogue),
    getDetachStateTool(handle),
    explainDiagnosticTool(handle),
    // The starter needs no project, but the whole family is local only: a
    // hosted server answers for none of it.
    getStarterTool(
      config.hosted === true && config.project.state === "unavailable"
        ? config.project
        : loadAppStarter(bundle, rootOverride),
    ),
    previewGenerationTool(handle, config.ecosystemRoot, preview, catalogue),
    validateBriefTool(handle, loadBriefSchema(bundle, rootOverride), brief),
  ];
}

/**
 * Discovery, and not an optional nicety.
 *
 * `lsp-list_domains` answers the same question, but that family needs a
 * platform LSP that has no published artifact yet, so it is contributor-only —
 * which leaves P2, the persona this whole family exists for, with no way to
 * learn an entity name. Without this, the first call into `build:*` would have
 * to be a guess. Every other family in this server pairs a list with a get; so
 * does this one.
 */
function listDomainsTool(handle: BuildFamily): RegisteredTool {
  return {
    definition: {
      name: "build-list_domains",
      description:
        "List what this project's last build emitted into target/classes/exeris-metadata: every @ExerisDomain entity, plus the enums, capabilities and views the processor wrote alongside them, each with its kind. Use it to discover names before calling build-get_domain_metadata. A project that has not been built, or has no @ExerisDomain sources, returns present:false rather than an error.",
      inputSchema: { type: "object", properties: {} },
    },
    handler: guard("build", handle, async ({ project }) => {
      const dir = resolveMetadataDir(project);
      if (dir.kind === "error") return dir.result;
      if (dir.kind === "absent") return notBuiltAnswer();

      let entries: MetadataEntry[];
      try {
        entries = readdirSync(dir.path)
          .map(classifyMetadataFile)
          .filter((e): e is MetadataEntry => e !== null)
          .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
      } catch {
        return notBuiltAnswer();
      }

      return jsonResult({
        present: true,
        entries,
        counts: Object.fromEntries(
          KINDS.map((kind) => [kind, entries.filter((e) => e.kind === kind).length]),
        ),
      });
    }),
  };
}

function getDomainMetadataTool(handle: BuildFamily): RegisteredTool {
  return {
    definition: {
      name: "build-get_domain_metadata",
      description:
        "Fetch the DomainMetadata JSON the annotation processor emitted for one declaration of this project — the authoritative AST the code generators consume, including fields, actions, events, relationships and the system-field flags. `name` is the Java simple name (e.g. 'Station'), as listed by build-list_domains. Returns the record verbatim, plus the schemaVersion and (when the build could compute one) the ADR-042 sourceDigest.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Java simple name of the entity, enum, capability or view.",
          },
          kind: {
            type: "string",
            enum: [...KINDS],
            description: "Which kind of declaration to read. Defaults to 'domain'.",
          },
        },
        required: ["name"],
      },
    },
    handler: guard("build", handle, async ({ project }, args) => {
      const name = args.name;
      if (typeof name !== "string" || name.trim().length === 0) {
        return errorResult("'name' is required and must be a non-empty string.");
      }
      const kind = args.kind ?? "domain";
      if (typeof kind !== "string" || !KINDS.includes(kind as MetadataKind)) {
        return errorResult(`'kind' must be one of: ${KINDS.join(", ")}.`);
      }
      // Checked against the grammar it is meant to satisfy before it is ever
      // joined into a path. The sandbox below still decides; this only means a
      // fat-fingered name gets a sentence about names.
      if (!isJavaSimpleName(name.trim())) {
        return errorResult(
          `'${name}' is not a Java simple name. Pass the bare type name, such as 'Station' — not a package-qualified name, a file path, or a filename.`,
        );
      }

      const dir = resolveMetadataDir(project);
      if (dir.kind === "error") return dir.result;
      if (dir.kind === "absent") return notBuiltAnswer();

      const fileName = `${prefixFor(kind as MetadataKind)}${name.trim()}.json`;
      let raw: string;
      try {
        raw = readFileSync(resolveInside(dir.path, join(dir.path, fileName)), "utf8");
      } catch (err) {
        if (err instanceof SandboxEscapeError && err.resolved !== null) {
          return errorResult(
            `${fileName} resolves outside the project's metadata directory (sandbox escape); refusing to read it.`,
          );
        }
        return errorResult(notFoundMessage(dir.path, name.trim(), kind as MetadataKind));
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        return errorResult(
          `${METADATA_DIR}/${fileName} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      try {
        const envelope = parseMetadataEnvelope(parsed, `${METADATA_DIR}/${fileName}`);
        return jsonResult({
          name: envelope.entityName,
          kind,
          packageName: envelope.packageName,
          schemaVersion: envelope.schemaVersion,
          // Null when the build could not compute one — an incremental or IDE
          // build without the Compiler Tree API. Normal, not damaged.
          sourceDigest: envelope.sourceDigest,
          metadata: envelope.metadata,
        });
      } catch (err) {
        if (err instanceof MetadataShapeError) return errorResult(err.message);
        throw err;
      }
    }),
  };
}

/**
 * The tool the observed failure asked for.
 *
 * An agent building on Exeris hand-wrote an `init-db.sql` and got the column
 * naming wrong, while `KernelFlywayGenerator` was already emitting the CREATE
 * TABLE, its indexes, its CHECK constraints and its RLS policy for that same
 * entity. Nothing was missing. The generated artefact simply was not
 * discoverable from inside the agent's session — so this turns "run the build
 * and look" into a question with an answer.
 */
function explainArtefactsTool(handle: BuildFamily, catalogue: CatalogueState): RegisteredTool {
  return {
    definition: {
      name: "build-explain_artefacts",
      description:
        "List the files Exeris codegen has generated into this project, each with the generator that produced it and when that generator emits — handlers, services, repositories, domain errors, event publishers, graph projections, sagas, Flyway migrations, OpenAPI specs, the project-wide bootstrap, and the generated tests and integration tests (src/test/generated/java and src/test/generated-it/java, where the project has them). Ask this BEFORE hand-writing SQL, a DTO or a controller for an Exeris entity: the build usually already emits it. Optional `entity` narrows to one entity's artefacts. Reports what the pipeline actually emitted, read from its own output manifest and explained by the generator catalogue exeris-tooling publishes with its codegen jar. Each artefact carries `candidates`: every catalogue row that can have written the path, first match first. One candidate means `generator` names it; several mean the path shape is shared and `generator` is null rather than a guess; none means the path is unrecognised. A project that has not run codegen returns present:false.",
      inputSchema: {
        type: "object",
        properties: {
          entity: {
            type: "string",
            description:
              "Optional Java simple name (e.g. 'Station'). Narrows to the artefacts whose filename carries that name; project-wide artefacts are always included.",
          },
        },
      },
    },
    handler: guard("build", handle, async ({ project }, args) => {
      const entity = args.entity;
      if (entity !== undefined && (typeof entity !== "string" || !isJavaSimpleName(entity.trim()))) {
        return errorResult(
          `'entity' must be a Java simple name such as 'Station' — not a package-qualified name, a file path, or a filename.`,
        );
      }
      const filter = typeof entity === "string" ? entity.trim() : null;

      const roots: { root: string; outputRoot: OutputRoot; entries: string[] }[] = [];
      for (const { root, outputRoot } of GENERATED_TREES) {
        const manifest = readCodegenManifest(project, root);
        if (manifest.kind === "error") return manifest.result;
        if (manifest.kind === "ok") roots.push({ root, outputRoot, entries: manifest.entries });
      }
      if (roots.length === 0) return notGeneratedAnswer();

      const generators = catalogue.state === "available" ? catalogue.catalogue : null;
      const all = roots.flatMap(({ root, outputRoot, entries }) =>
        entries.map((path) => ({ root, ...explainArtefact(path, generators, outputRoot) })),
      );
      const selected =
        filter === null
          ? all
          : all.filter((a) => a.scope !== "entity" || matchesEntity(a.path, filter));

      const missing = all
        .filter((a) => !existsInProject(project, `${a.root}/${a.path}`))
        .map((a) => `${a.root}/${a.path}`);

      return jsonResult({
        present: true,
        catalogue: describeCatalogue(catalogue),
        toolingSkew: computeToolingSkew(catalogue, resolveProjectToolingVersion(project.projectRoot)),
        roots: roots.map(({ root, entries }) => ({ root, generatedFiles: entries.length })),
        total: all.length,
        filter,
        ...(filter === null
          ? {}
          : {
              matched: selected.length,
              note: `Filtered to '${filter}' by filename match, plus every project-wide artefact and every file whose scope is not known. A Flyway migration is named after the SQL table, so an entity with an explicit @ExerisDomain(tableName) override can miss this filter — call without 'entity' to see everything.`,
            }),
        artefacts: selected,
        ...(missing.length === 0
          ? {}
          : {
              missingOnDisk: missing,
              missingNote:
                "The codegen manifest lists these paths but they are not on disk. The pipeline still considers them its own; re-running codegen restores them.",
            }),
      });
    }),
  };
}

/**
 * "If I edit this file, does my edit survive the next build?"
 *
 * The answer is ownership, and ownership is recorded rather than inferred:
 * `OutputWriter` writes `.exeris-codegen-manifest` at the root of each output
 * tree listing every path that run emitted, and the next run deletes the paths
 * it no longer produces. A file in that manifest is the pipeline's, full stop.
 *
 * `exeris:detach` (L2) is what changes the answer, and it deliberately destroys
 * the L1 signal: it moves every regular file out of the generated root into
 * src/main/java, prunes the emptied tree, and strips the .gitignore entry.
 * Detecting the AFTER state therefore rests on weaker evidence than the before
 * state, which is why this tool reports the observations and not only a verdict.
 */
function getDetachStateTool(handle: BuildFamily): RegisteredTool {
  return {
    definition: {
      name: "build-get_detach_state",
      description:
        "Report whether this project's generated code is still pipeline-owned (L1, src/main/generated/java — regenerated on every build, so edits are lost) or has been detached into the developer's own sources (L2, src/main/java — owned, safe to edit). exeris:detach moves the main tree only: the generated test trees (src/test/generated/java, src/test/generated-it/java) stay pipeline-owned. Ask this before editing anything under a generated tree. Returns the state, the observations behind it, and how many files the pipeline claims.",
      inputSchema: { type: "object", properties: {} },
    },
    handler: guard("build", handle, async ({ project }) => {
      const evidence: string[] = [];

      const main = readCodegenManifest(project, GENERATED_ROOT);
      if (main.kind === "error") return main.result;
      const tests = readCodegenManifest(project, TEST_GENERATED_ROOT);
      if (tests.kind === "error") return tests.result;
      const integrationTests = readCodegenManifest(project, INTEGRATION_TEST_GENERATED_ROOT);
      if (integrationTests.kind === "error") return integrationTests.result;
      const promoted = readCodegenManifest(project, OWNED_ROOT);
      if (promoted.kind === "error") return promoted.result;

      const roots: { root: string; layer: "L1" | "L2"; ownedByPipeline: number }[] = [];
      if (main.kind === "ok") {
        roots.push({ root: GENERATED_ROOT, layer: "L1", ownedByPipeline: main.entries.length });
        evidence.push(
          `${GENERATED_ROOT}/${MANIFEST_NAME} is present and lists ${main.entries.length} file(s); the pipeline owns them.`,
        );
      }
      if (tests.kind === "ok") {
        roots.push({ root: TEST_GENERATED_ROOT, layer: "L1", ownedByPipeline: tests.entries.length });
        evidence.push(
          `${TEST_GENERATED_ROOT}/${MANIFEST_NAME} is present and lists ${tests.entries.length} file(s) — the generated-test root is a separate output tree with its own manifest (ADR-058), and exeris:detach defaults do not cover it.`,
        );
      }
      if (integrationTests.kind === "ok") {
        roots.push({
          root: INTEGRATION_TEST_GENERATED_ROOT,
          layer: "L1",
          ownedByPipeline: integrationTests.entries.length,
        });
        evidence.push(
          `${INTEGRATION_TEST_GENERATED_ROOT}/${MANIFEST_NAME} is present and lists ${integrationTests.entries.length} file(s) — the generated integration-test root is a separate output tree with its own manifest (ADR-058), and exeris:detach defaults do not cover it.`,
        );
      }
      if (promoted.kind === "ok") {
        roots.push({ root: OWNED_ROOT, layer: "L2", ownedByPipeline: 0 });
        evidence.push(
          `${OWNED_ROOT}/${MANIFEST_NAME} is present, listing ${promoted.entries.length} file(s). Detach promotes every regular file under the generated root, and the manifest sits at that root, so it travels with them. It is a record of what was promoted, not a claim of ownership — codegen does not write into ${OWNED_ROOT}.`,
        );
      }

      const ignored = gitignoreCarriesGeneratedEntry(project);
      if (ignored === true) {
        evidence.push(
          `.gitignore still carries '${GITIGNORE_ENTRY}', which exeris:detach removes — so this project has not detached. (The reverse does not follow: nothing in the build ever ADDS that entry, so its absence is not evidence of a detach.)`,
        );
      } else if (ignored === false) {
        evidence.push(
          `.gitignore does not carry '${GITIGNORE_ENTRY}'. That is not evidence either way — nothing in the build ever adds the entry, so it may simply never have been there.`,
        );
      }

      const state =
        main.kind === "ok" ? "l1_generated" : promoted.kind === "ok" ? "l2_detached" : "not_generated";

      return jsonResult({ state, summary: SUMMARIES[state], roots, evidence, guidance: GUIDANCE[state] });
    }),
  };
}

const SUMMARIES = {
  l1_generated: `Generated code is pipeline-owned (L1), under ${GENERATED_ROOT}.`,
  l2_detached: `Generated code has been detached (L2) — the developer owns it under ${OWNED_ROOT}.`,
  not_generated: "No Exeris-generated tree was found in this project.",
} as const;

const GUIDANCE = {
  l1_generated: `Do not edit these files. The next \`mvn exeris:generate\` rewrites every one of them, and deletes any it no longer emits, so an edit is lost silently. To take ownership, run \`mvn exeris:detach\` — it moves the tree into ${OWNED_ROOT}, never overwrites a file already there, and reports a conflict instead. To change what is generated, change the @ExerisDomain source and rebuild.`,
  l2_detached: `These files are the developer's. Codegen does not write into ${OWNED_ROOT}, so edits are safe and permanent — and correspondingly, changing the @ExerisDomain source no longer updates them.`,
  not_generated: "Run `mvn exeris:generate` (it is bound to generate-sources, so `mvn compile` runs it too). If it produces nothing, the project declares no @ExerisDomain types, or the codegen plugin is not configured.",
} as const;

/** exeris-tooling's own table of every identifier, with what to do about each. */
const DIAGNOSTICS_TABLE =
  "docs/diagnostics.md in exeris-tooling (https://github.com/exeris-systems/exeris-tooling/blob/main/docs/diagnostics.md)";

/**
 * The answer for well-formed identifiers the catalogue has no entry for. The
 * identifier is upstream's closed registry speaking, so the gap is this
 * catalogue's, and upstream's table is the place that does know it.
 */
function identifierGap(ids: readonly string[]): string {
  const list = ids.join(", ");
  const verb = ids.length === 1 ? "is a well-formed exeris-tooling identifier" : "are well-formed exeris-tooling identifiers";
  return `${list} ${verb} (ADR-095) that this bridge's catalogue has no entry for. That is a gap in this bridge's catalogue, not a verdict on the diagnostic. ${DIAGNOSTICS_TABLE} lists every identifier with its meaning and what to do; the message text after the identifier is written to be read on its own.`;
}

/**
 * Decode a diagnostic the developer pasted.
 *
 * Gated with the rest of `build:*` even though the catalogue ships in this
 * package and the answer needs no project on disk. Leaving one tool of a family
 * lit while the family is dark would make `bridge-health` wrong about it, and
 * the 1.0 contract is that a family is available or dark as a unit. The cost is
 * near zero in practice: `build:*` lights up wherever a pom.xml sits at or
 * above the working directory, which is exactly where a build diagnostic comes
 * from — and where it does not, the unavailable result names the remedy.
 */
function explainDiagnosticTool(handle: BuildFamily): RegisteredTool {
  return {
    definition: {
      name: "build-explain_diagnostic",
      description:
        "Decode an error, warning or note exeris-tooling printed — an annotation-processor message, a codegen plugin goal failure or warning, a capability-graph or cap-tier Wall refusal, a missing runtime driver, a code-generation pipeline or CodegenMain line, or an exeris-initializr error. Paste the diagnostic text verbatim; returns what it means, the rule behind it, and what to do. Looks each diagnostic up by its stable EXT- identifier (ADR-095), which exeris-tooling prints from 0.9.0, and falls back to message text only for output that carries none. An identifier with no catalogue entry is named back as a catalogue gap, and a diagnostic it does not recognise is reported as not in the catalogue — never as not being an Exeris problem.",
      inputSchema: {
        type: "object",
        properties: {
          text: {
            type: "string",
            description:
              "The diagnostic, pasted verbatim. A whole build log is fine — every recognised diagnostic in it is returned.",
          },
        },
        required: ["text"],
      },
    },
    handler: guard("build", handle, async (_project, args) => {
      const text = args.text;
      if (typeof text !== "string" || text.trim().length === 0) {
        return errorResult("'text' is required and must be the diagnostic text, pasted verbatim.");
      }
      if (text.length > MAX_DIAGNOSTIC_CHARS) {
        return errorResult(
          `'text' is ${text.length} characters; the limit is ${MAX_DIAGNOSTIC_CHARS}. Paste the failing diagnostic rather than the whole build log.`,
        );
      }

      const { matches, unrecognisedIds } = scanDiagnostics(text);
      const gap = unrecognisedIds.length > 0 ? identifierGap(unrecognisedIds) : null;
      if (matches.length > 0) {
        const byIdentifier = matches.some((m) => m.matchedBy === "identifier");
        const byText = matches.some((m) => m.matchedBy === "text");
        const note =
          byIdentifier && !byText
            ? "Matched by stable EXT- identifier (ADR-095). `extId` is the identifier the build printed; where several entries share one, `matchedOn` shows the text that chose between them. The `id` is this bridge's own label for the entry, not something the build prints."
            : byIdentifier
              ? "Matched by EXT- identifier where the paste carried one, and on message text where it did not — exeris-tooling before 0.9.0 prints no identifiers. Each match's `matchedBy` and `matchedOn` say which. The `id` is this bridge's own label for the entry, not something the build prints."
              : "Matched on message text — the paste carries no EXT- identifier, which exeris-tooling prints from 0.9.0 on, so each match echoes the fragment it keyed on. The `id` is this bridge's own label for the entry, not something the build prints.";
        return jsonResult({
          recognised: true,
          matches,
          note,
          ...(gap === null ? {} : { unrecognisedIds, gap }),
        });
      }

      // Three different misses, and the difference is the whole point: "this
      // names an identifier we have no entry for", "this is ours and we have no
      // entry", and "we cannot tell". The catalogue's silence is never evidence
      // that the problem is not Exeris's.
      return jsonResult({
        recognised: false,
        matches: [],
        ...(gap === null ? {} : { unrecognisedIds }),
        reason:
          gap ??
          (looksLikeExerisOutput(text)
            ? "This looks like Exeris build output, but no catalogue entry matches it. That is a gap in this bridge's catalogue, not a verdict on the diagnostic."
            : "Nothing in this text matches a catalogue entry, and it carries no Exeris marker either — no '[Exeris] ' prefix, no EXT- identifier, no eu.exeris reference, no exeris:* goal. It may still be an Exeris problem; this tool only knows what is in its catalogue."),
        remedy:
          `Read the message itself: everything exeris-tooling prints carries the '[Exeris] ' prefix, from 0.9.0 followed by an EXT- identifier, and ${DIAGNOSTICS_TABLE} lists every identifier with what to do about it. build-explain_artefacts shows what codegen emitted for the entity, and build-get_detach_state shows whether a file it names is generated or owned.`,
      });
    }),
  };
}

type ManifestResolution =
  | { kind: "ok"; entries: string[] }
  | { kind: "absent" }
  | { kind: "error"; result: CallToolResult };

/**
 * Read one output tree's manifest, inside the pinned project root.
 *
 * The path is the bridge's own constant, and it is still sandbox-checked for
 * the same reason `resolveMetadataDir` is: a source tree can be symlinked, and
 * "we wrote this string ourselves" is not containment.
 */
function readCodegenManifest(project: ProjectConfig, root: string): ManifestResolution {
  const rel = `${root}/${MANIFEST_NAME}`;
  try {
    const path = resolveInside(project.projectRoot, join(project.projectRoot, rel));
    return { kind: "ok", entries: parseCodegenManifest(readFileSync(path, "utf8")) };
  } catch (err) {
    if (err instanceof SandboxEscapeError && err.resolved !== null) {
      return {
        kind: "error",
        result: errorResult(`${rel} resolves outside the project root (sandbox escape); refusing to read it.`),
      };
    }
    return { kind: "absent" };
  }
}

/** Normalised the way DetachService compares it: trimmed, leading and trailing slash dropped. */
function gitignoreCarriesGeneratedEntry(project: ProjectConfig): boolean | null {
  try {
    const path = resolveInside(project.projectRoot, join(project.projectRoot, ".gitignore"));
    const lines = readFileSync(path, "utf8").split("\n");
    return lines.some((line) => line.trim().replace(/^\//, "").replace(/\/$/, "") === GITIGNORE_ENTRY);
  } catch {
    return null;
  }
}

/** Where the explanations come from, or why there are none. */
function describeCatalogue(catalogue: CatalogueState) {
  if (catalogue.state === "unavailable") {
    return { state: "unavailable", reason: catalogue.reason, remedy: catalogue.remedy };
  }
  return {
    state: "available",
    catalogueFormat: catalogue.catalogue.catalogueFormat,
    sourceArtifact: catalogue.sourceArtifact,
  };
}

function existsInProject(project: ProjectConfig, rel: string): boolean {
  try {
    resolveInside(project.projectRoot, join(project.projectRoot, rel));
    return true;
  } catch {
    return false;
  }
}

/** Symmetric with notBuiltAnswer(): a state with an obvious next step, not an error. */
function notGeneratedAnswer() {
  return jsonResult({
    present: false,
    reason: `This project has no codegen output manifest under ${GENERATED_ROOT}, ${TEST_GENERATED_ROOT} or ${INTEGRATION_TEST_GENERATED_ROOT}, so Exeris codegen has not written a tree here.`,
    remedy:
      "Run `mvn exeris:generate` (bound to generate-sources, so `mvn compile` runs it too). If the project has already run `mvn exeris:detach`, the tree is owned rather than generated — call build-get_detach_state.",
    artefacts: [],
  });
}

type DirResolution =
  | { kind: "ok"; path: string }
  | { kind: "absent" }
  | { kind: "error"; result: CallToolResult };

/**
 * Resolve the metadata directory inside the pinned project root.
 *
 * The path is the bridge's own constant, not agent input, and it is still
 * sandbox-checked: `target/` is build output, a build can be configured to
 * symlink it, and "we wrote this string ourselves" is not containment.
 */
function resolveMetadataDir(project: ProjectConfig): DirResolution {
  try {
    return { kind: "ok", path: resolveInside(project.projectRoot, join(project.projectRoot, METADATA_DIR)) };
  } catch (err) {
    if (err instanceof SandboxEscapeError && err.resolved !== null) {
      return {
        kind: "error",
        result: errorResult(
          `${METADATA_DIR} resolves outside the project root (sandbox escape); refusing to read it.`,
        ),
      };
    }
    return { kind: "absent" };
  }
}

/**
 * "You have not built this yet" is an answer with an obvious next step, so it
 * is not an error — the same discipline `caps:*` applies to a cap-less project.
 * An agent that reads this as a broken server stops asking; one that reads it
 * as state runs the build and asks again.
 */
function notBuiltAnswer() {
  return jsonResult({
    present: false,
    reason: `This project has no ${METADATA_DIR} directory, so the annotation processor has not written any metadata yet.`,
    remedy:
      "Build the project (for example `mvn compile`). If it builds and this stays empty, the sources declare no @ExerisDomain types.",
    entries: [],
  });
}

/** A miss the agent can act on: say what is actually there. */
function notFoundMessage(dir: string, name: string, kind: MetadataKind): string {
  let available: MetadataEntry[];
  try {
    available = readdirSync(dir)
      .map(classifyMetadataFile)
      .filter((e): e is MetadataEntry => e !== null && e.kind === kind);
  } catch {
    available = [];
  }
  const known =
    available.length === 0
      ? `This build emitted no ${kind} metadata at all.`
      : `Known ${kind} names: ${available.map((e) => e.name).sort((a, b) => a.localeCompare(b)).join(", ")}.`;
  return `No ${kind} metadata for '${name}' in ${METADATA_DIR}. ${known} Call build-list_domains for the full inventory.`;
}

function jsonResult(payload: unknown): CallToolResult {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function errorResult(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}
