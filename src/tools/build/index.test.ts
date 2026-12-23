import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BridgeConfig } from "../../config/env.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BundleState } from "../../data/bundle.js";
import { writeCatalogueBundle } from "../../data/__tests__/generator-catalogue-fixture.js";
import type { RegisteredTool } from "../types.js";
import { registerBuildTools } from "./index.js";

const METADATA_REL = "target/classes/exeris-metadata";

const STATION = {
  schemaVersion: "0.11.0",
  sourceDigest: "sha256:abcdef",
  entityName: "Station",
  packageName: "com.example.fleet",
  restApi: true,
  fields: [{ name: "backupStation", type: "java.lang.String" }],
};

const roots: string[] = [];

/** A project whose last build emitted the given metadata files. */
function projectWith(files: Record<string, string> | null): string {
  const root = mkdtempSync(join(tmpdir(), "exeris-build-"));
  roots.push(root);
  if (files !== null) {
    const dir = join(root, METADATA_REL);
    mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  }
  return root;
}

process.on("exit", () => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function configFor(root: string | null): BridgeConfig {
  const na = { state: "unavailable" as const, reason: "not under test", remedy: "not under test" };
  return {
    mode: "app",
    modeSource: "default",
    ecosystemRoot: null,
    docs: na,
    lsp: na,
    kernel: na,
    project:
      root === null
        ? { state: "unavailable", reason: "no project root (test)", remedy: "set EXERIS_PROJECT_ROOT (test)" }
        : { state: "available", projectRoot: root, source: "env" },
  };
}

/** The vendored catalogue, as the bundle would carry it, in a scratch directory. */
function catalogueBundle(): { bundle: BundleState; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "exeris-build-bundle-"));
  roots.push(dir);
  return { bundle: writeCatalogueBundle(dir), dir };
}

function toolsFor(root: string | null) {
  const { bundle, dir } = catalogueBundle();
  return new Map(registerBuildTools(configFor(root), bundle, dir).map((t) => [t.definition.name, t]));
}

function text(res: CallToolResult): string {
  return (res.content[0] as { text: string }).text;
}

const BUILT = {
  "Station.json": JSON.stringify(STATION),
  "Depot.json": JSON.stringify({ ...STATION, entityName: "Depot" }),
  "enum_Status.json": JSON.stringify({ ...STATION, entityName: "Status" }),
  "view_Dashboard.json": JSON.stringify({ ...STATION, entityName: "Dashboard" }),
  "README.md": "not metadata",
};

test("registerBuildTools registers exactly the eight build-* tools", () => {
  const names = registerBuildTools(configFor(null))
    .map((t) => t.definition.name)
    .sort();
  assert.deepEqual(names, [
    "build-explain_artefacts",
    "build-explain_diagnostic",
    "build-get_detach_state",
    "build-get_domain_metadata",
    "build-get_starter",
    "build-list_domains",
    "build-preview_generation",
    "build-validate_brief",
  ]);
});

test("build-list_domains classifies every emitted file by kind and skips non-JSON", async () => {
  const res = await toolsFor(projectWith(BUILT)).get("build-list_domains")!.handler({});
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.equal(payload.present, true);
  assert.deepEqual(payload.counts, { domain: 2, enum: 1, capability: 0, view: 1 });
  assert.equal(payload.entries.some((e: { name: string }) => e.name === "README"), false);
});

// "Not built yet" has an obvious next step, so it is state rather than failure.
// An agent that reads it as a broken server stops asking.
test("a project that has not been built answers present:false, not an error", async () => {
  const res = await toolsFor(projectWith(null)).get("build-list_domains")!.handler({});
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.equal(payload.present, false);
  assert.match(payload.remedy, /mvn compile/);
});

test("build-get_domain_metadata returns the record verbatim under its envelope", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-get_domain_metadata")!.handler({ name: "Station" });
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.equal(payload.name, "Station");
  assert.equal(payload.kind, "domain");
  assert.equal(payload.schemaVersion, "0.11.0");
  assert.equal(payload.sourceDigest, "sha256:abcdef");
  assert.deepEqual(payload.metadata, STATION);
});

test("kind selects the prefixed file", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-get_domain_metadata")!.handler({ name: "Status", kind: "enum" });
  assert.ok(!res.isError, text(res));
  assert.equal(JSON.parse(text(res)).name, "Status");
});

// A miss should hand back what IS there — the agent has no other way to learn
// the names, since lsp-list_domains needs a platform LSP P2 does not have.
test("an unknown name reports the names that do exist", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-get_domain_metadata")!.handler({ name: "Missing" });
  assert.equal(res.isError, true);
  assert.match(text(res), /Known domain names: Depot, Station\./);
  assert.match(text(res), /build-list_domains/);
});

test("a path-shaped name is refused with a sentence about names", async () => {
  const tools = toolsFor(projectWith(BUILT));
  for (const bad of ["../../../etc/passwd", "com.example.Station", "Station.json"]) {
    const res = await tools.get("build-get_domain_metadata")!.handler({ name: bad });
    assert.equal(res.isError, true, bad);
    assert.match(text(res), /is not a Java simple name/, bad);
  }
});

test("an unknown kind is refused, naming the accepted values", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-get_domain_metadata")!.handler({ name: "Station", kind: "saga" });
  assert.equal(res.isError, true);
  assert.match(text(res), /'kind' must be one of: domain, enum, capability, view\./);
});

test("a metadata file that is not valid JSON says so", async () => {
  const tools = toolsFor(projectWith({ "Station.json": "{ nope" }));
  const res = await tools.get("build-get_domain_metadata")!.handler({ name: "Station" });
  assert.equal(res.isError, true);
  assert.match(text(res), /is not valid JSON/);
});

test("a JSON file that no processor wrote is rejected as such", async () => {
  const tools = toolsFor(projectWith({ "Station.json": JSON.stringify({ hello: "world" }) }));
  const res = await tools.get("build-get_domain_metadata")!.handler({ name: "Station" });
  assert.equal(res.isError, true);
  assert.match(text(res), /not written by the Exeris annotation processor/);
});

// target/ is build output and a build can be configured to symlink it, so the
// containment check has to hold for paths the bridge itself constructed.
test("a metadata file symlinked outside the project is refused", async () => {
  const outside = mkdtempSync(join(tmpdir(), "exeris-outside-"));
  roots.push(outside);
  writeFileSync(join(outside, "Station.json"), JSON.stringify(STATION));

  const root = projectWith({});
  symlinkSync(join(outside, "Station.json"), join(root, METADATA_REL, "Station.json"));

  const res = await toolsFor(root).get("build-get_domain_metadata")!.handler({ name: "Station" });
  assert.equal(res.isError, true);
  assert.match(text(res), /sandbox escape/);
});

// The directory itself is the other sandbox surface, and it is the one a real
// build is most likely to move: `target/` is output, and a build can be
// configured to put it elsewhere via a symlink. Both handlers resolve the
// directory, so both need the traversal case — the file-level test above only
// covers one of the two.
test("a metadata directory symlinked outside the project is refused by both tools", async () => {
  const outside = mkdtempSync(join(tmpdir(), "exeris-outside-dir-"));
  roots.push(outside);
  writeFileSync(join(outside, "Station.json"), JSON.stringify(STATION));

  const root = mkdtempSync(join(tmpdir(), "exeris-build-"));
  roots.push(root);
  mkdirSync(join(root, "target", "classes"), { recursive: true });
  symlinkSync(outside, join(root, METADATA_REL));

  const tools = toolsFor(root);
  for (const [name, args] of [
    ["build-list_domains", {}],
    ["build-get_domain_metadata", { name: "Station" }],
  ] as const) {
    const res = await tools.get(name)!.handler(args);
    assert.equal(res.isError, true, `${name} read through a directory symlink out of the project`);
    assert.match(text(res), /sandbox escape/, name);
  }
});

test("build-* is dark when no project root resolved", async () => {
  const tools = toolsFor(null);
  for (const name of [
    "build-list_domains",
    "build-get_domain_metadata",
    "build-get_starter",
    "build-explain_artefacts",
    "build-get_detach_state",
    "build-explain_diagnostic",
    "build-preview_generation",
  ]) {
    const res = await tools.get(name)!.handler({ name: "Station", target: "java" });
    assert.equal(res.isError, true, name);
    const payload = JSON.parse(text(res));
    assert.equal(payload.error, "family_unavailable");
    assert.equal(payload.family, "build");
  }
});

// ---------------------------------------------------------------------------
// Slice 6c — the generated tree: what is in it, and who owns it.
// ---------------------------------------------------------------------------

const PKG = "com/example/fleet";

const L1_FILES = [
  `${PKG}/handler/StationHandler.java`,
  `${PKG}/service/StationService.java`,
  `${PKG}/repository/StationRepository.java`,
  `${PKG}/repository/StationNotFoundException.java`,
  "db/migration/V2123456__create_stations.sql",
  "openapi/station-api.yaml",
  `${PKG}/handler/DepotHandler.java`,
  "com/example/Application.java",
];

function manifestBody(paths: readonly string[]): string {
  return ["# Exeris Tooling generated-output manifest - DO NOT EDIT MANUALLY", ...paths].join("\n") + "\n";
}

/** Write an output tree under `root`: its manifest plus the files it lists. */
function writeTree(root: string, treeRoot: string, paths: readonly string[]): void {
  mkdirSync(join(root, treeRoot), { recursive: true });
  writeFileSync(join(root, treeRoot, ".exeris-codegen-manifest"), manifestBody(paths));
  for (const rel of paths) {
    const abs = join(root, treeRoot, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, "// generated\n");
  }
}

/** A project that has run codegen: metadata emitted AND an L1 tree on disk. */
function generatedProject(paths: readonly string[] = L1_FILES): string {
  const root = projectWith(BUILT);
  writeTree(root, "src/main/generated/java", paths);
  return root;
}

test("build-explain_artefacts explains every emitted path", async () => {
  const res = await toolsFor(generatedProject()).get("build-explain_artefacts")!.handler({});
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.equal(payload.present, true);
  assert.equal(payload.total, L1_FILES.length);
  assert.deepEqual(payload.roots, [{ root: "src/main/generated/java", generatedFiles: L1_FILES.length }]);

  type Explained = { path: string; generator: string | null; scope: string };
  const byPath = new Map<string, Explained>(
    (payload.artefacts as Explained[]).map((a) => [a.path, a]),
  );
  assert.equal(byPath.get("db/migration/V2123456__create_stations.sql")?.generator, "KernelFlywayGenerator");
  assert.equal(byPath.get("com/example/Application.java")?.scope, "project");
  assert.deepEqual(payload.catalogue, {
    state: "available",
    catalogueFormat: 1,
    sourceArtifact: "eu.exeris:exeris-codegen-java:0.12.0",
  });
  assert.equal(byPath.get("openapi/station-api.yaml")?.generator, "KernelOpenApiGenerator");
});

// A bridge with no usable catalogue still tells the agent the files are the
// pipeline's; what it cannot do is name the generator, and it says why.
test("without a catalogue the paths are listed, unexplained, with the reason", async () => {
  const absent: BundleState = { state: "unavailable", reason: "no bundle (test)", remedy: "pack it (test)" };
  const tools = new Map(registerBuildTools(configFor(generatedProject()), absent).map((t) => [t.definition.name, t]));
  const res = await tools.get("build-explain_artefacts")!.handler({});
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.deepEqual(payload.catalogue, { state: "unavailable", reason: "no bundle (test)", remedy: "pack it (test)" });
  assert.equal(payload.total, L1_FILES.length);
  for (const a of payload.artefacts) {
    assert.equal(a.generator, null);
    assert.match(a.driver, /do not hand-edit/);
  }
});

test("a catalogue of an unknown format is refused at load, not half-read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exeris-build-bundle-"));
  roots.push(dir);
  const future = JSON.stringify({ catalogueFormat: 2, rows: [] });
  const tools = new Map(
    registerBuildTools(configFor(generatedProject()), writeCatalogueBundle(dir, future), dir).map((t) => [
      t.definition.name,
      t,
    ]),
  );
  const payload = JSON.parse(text(await tools.get("build-explain_artefacts")!.handler({})));
  assert.equal(payload.catalogue.state, "unavailable");
  assert.match(payload.catalogue.reason, /catalogueFormat 2/);
  assert.equal(payload.artefacts[0].generator, null);
});

// The tool exists because a generated CREATE TABLE was not discoverable from
// inside an agent's session, and it hand-wrote a conflicting one instead. The
// SQL has to be findable from the entity name, which is all the agent has.
test("the migration for an entity is findable by the entity name", async () => {
  const tools = toolsFor(generatedProject());
  const res = await tools.get("build-explain_artefacts")!.handler({ entity: "Station" });
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));

  const paths = payload.artefacts.map((a: { path: string }) => a.path);
  assert.ok(paths.includes("db/migration/V2123456__create_stations.sql"));
  assert.ok(!paths.includes(`${PKG}/handler/DepotHandler.java`));
  assert.equal(payload.filter, "Station");
  assert.equal(payload.total, L1_FILES.length);
});

// A filter that hid the project-wide files would answer "nothing else exists"
// to an agent that only asked to narrow.
test("filtering by entity still returns the project-wide artefacts", async () => {
  const tools = toolsFor(generatedProject());
  const res = await tools.get("build-explain_artefacts")!.handler({ entity: "Station" });
  const paths = JSON.parse(text(res)).artefacts.map((a: { path: string }) => a.path);
  assert.ok(paths.includes("com/example/Application.java"));
});

test("the generated-test root is reported alongside the main one", async () => {
  const root = generatedProject();
  writeTree(root, "src/test/generated/java", [`${PKG}/handler/StationHandlerTest.java`]);
  const res = await toolsFor(root).get("build-explain_artefacts")!.handler({});
  const payload = JSON.parse(text(res));
  assert.equal(payload.roots.length, 2);
  const test = payload.artefacts.find((a: { root: string }) => a.root === "src/test/generated/java");
  assert.equal(test.generator, "KernelHandlerTestGenerator");
});

const IT_FILES = [
  "com/example/testsupport/ApplicationUnderTest.java",
  `${PKG}/handler/StationCrudIT.java`,
  `${PKG}/handler/DepotCrudIT.java`,
];

test("the generated integration-test root is explained by its own rows", async () => {
  const root = generatedProject();
  writeTree(root, "src/test/generated-it/java", IT_FILES);
  const payload = JSON.parse(text(await toolsFor(root).get("build-explain_artefacts")!.handler({})));
  assert.deepEqual(payload.roots[1], { root: "src/test/generated-it/java", generatedFiles: IT_FILES.length });
  assert.equal(payload.total, L1_FILES.length + IT_FILES.length);
  const explained = payload.artefacts
    .filter((a: { root: string }) => a.root === "src/test/generated-it/java")
    .map((a: { catalogueId: string }) => a.catalogueId);
  assert.deepEqual(explained.sort(), ["crud-integration-test", "crud-integration-test", "integration-test-support"]);
  assert.equal(payload.missingOnDisk, undefined);

  const filtered = JSON.parse(
    text(await toolsFor(root).get("build-explain_artefacts")!.handler({ entity: "Station" })),
  );
  const paths = filtered.artefacts.map((a: { path: string }) => a.path);
  assert.ok(paths.includes(`${PKG}/handler/StationCrudIT.java`));
  assert.ok(paths.includes("com/example/testsupport/ApplicationUnderTest.java"));
  assert.ok(!paths.includes(`${PKG}/handler/DepotCrudIT.java`));
});

test("a project without an integration-test tree reports no such root", async () => {
  const tools = toolsFor(generatedProject());
  const explained = JSON.parse(text(await tools.get("build-explain_artefacts")!.handler({})));
  assert.deepEqual(explained.roots, [{ root: "src/main/generated/java", generatedFiles: L1_FILES.length }]);
  const state = JSON.parse(text(await tools.get("build-get_detach_state")!.handler({})));
  assert.deepEqual(state.roots.map((r: { root: string }) => r.root), ["src/main/generated/java"]);
  assert.ok(!state.evidence.some((e: string) => e.includes("generated-it")));
});

// Detach moves the main generated root only, so the integration tests stay the
// pipeline's even after the application sources have been taken over.
test("the integration-test tree stays pipeline-owned after a detach", async () => {
  const root = projectWith(BUILT);
  mkdirSync(join(root, "src/main/java"), { recursive: true });
  writeFileSync(join(root, "src/main/java/.exeris-codegen-manifest"), manifestBody(L1_FILES));
  writeTree(root, "src/test/generated-it/java", IT_FILES);

  const payload = JSON.parse(text(await toolsFor(root).get("build-get_detach_state")!.handler({})));
  assert.equal(payload.state, "l2_detached");
  assert.deepEqual(payload.roots, [
    { root: "src/test/generated-it/java", layer: "L1", ownedByPipeline: IT_FILES.length },
    { root: "src/main/java", layer: "L2", ownedByPipeline: 0 },
  ]);
});

test("an integration-test root symlinked outside the project is refused", async () => {
  const outside = mkdtempSync(join(tmpdir(), "exeris-outside-it-"));
  roots.push(outside);
  writeFileSync(join(outside, ".exeris-codegen-manifest"), manifestBody(IT_FILES));

  const root = generatedProject();
  mkdirSync(join(root, "src/test/generated-it"), { recursive: true });
  symlinkSync(outside, join(root, "src/test/generated-it/java"));

  const tools = toolsFor(root);
  for (const name of ["build-explain_artefacts", "build-get_detach_state"]) {
    const res = await tools.get(name)!.handler({});
    assert.equal(res.isError, true, name);
    assert.match(text(res), /sandbox escape/, name);
  }
});

test("a manifest path that is gone from disk is reported rather than implied", async () => {
  const root = projectWith(BUILT);
  mkdirSync(join(root, "src/main/generated/java"), { recursive: true });
  writeFileSync(
    join(root, "src/main/generated/java/.exeris-codegen-manifest"),
    manifestBody([`${PKG}/handler/StationHandler.java`]),
  );
  const res = await toolsFor(root).get("build-explain_artefacts")!.handler({});
  const payload = JSON.parse(text(res));
  assert.deepEqual(payload.missingOnDisk, [`src/main/generated/java/${PKG}/handler/StationHandler.java`]);
});

test("a project that has not run codegen answers present:false, not an error", async () => {
  const res = await toolsFor(projectWith(BUILT)).get("build-explain_artefacts")!.handler({});
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.equal(payload.present, false);
  assert.match(payload.remedy, /mvn exeris:generate/);
  assert.match(payload.remedy, /build-get_detach_state/);
});

test("build-explain_artefacts refuses a path-shaped entity", async () => {
  const tools = toolsFor(generatedProject());
  const res = await tools.get("build-explain_artefacts")!.handler({ entity: "../../../etc" });
  assert.equal(res.isError, true);
  assert.match(text(res), /Java simple name/);
});

test("an L1 manifest means the pipeline owns the tree", async () => {
  const res = await toolsFor(generatedProject()).get("build-get_detach_state")!.handler({});
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.equal(payload.state, "l1_generated");
  assert.deepEqual(payload.roots, [
    { root: "src/main/generated/java", layer: "L1", ownedByPipeline: L1_FILES.length },
  ]);
  assert.match(payload.guidance, /mvn exeris:detach/);
});

// Detach moves every regular file out of the generated root, and the manifest
// sits at that root — so the promoted copy under src/main/java is the evidence
// that survives the move.
test("a promoted manifest under the owned root reads as detached", async () => {
  const root = projectWith(BUILT);
  mkdirSync(join(root, "src/main/java"), { recursive: true });
  writeFileSync(join(root, "src/main/java/.exeris-codegen-manifest"), manifestBody(L1_FILES));

  const res = await toolsFor(root).get("build-get_detach_state")!.handler({});
  const payload = JSON.parse(text(res));
  assert.equal(payload.state, "l2_detached");
  assert.deepEqual(payload.roots, [{ root: "src/main/java", layer: "L2", ownedByPipeline: 0 }]);
  assert.match(payload.guidance, /safe and permanent/);
});

// Nothing in the build ever ADDS the .gitignore entry — only detach removes it.
// So its presence rules a detach out and its absence proves nothing, and the
// evidence has to say which of the two it is.
test("the .gitignore entry is reported as one-directional evidence", async () => {
  const withEntry = generatedProject();
  writeFileSync(join(withEntry, ".gitignore"), "target/\n/src/main/generated/\n");
  const present = JSON.parse(
    text(await toolsFor(withEntry).get("build-get_detach_state")!.handler({})),
  );
  assert.ok(present.evidence.some((e: string) => /has not detached/.test(e)));

  const withoutEntry = generatedProject();
  writeFileSync(join(withoutEntry, ".gitignore"), "target/\n");
  const absent = JSON.parse(
    text(await toolsFor(withoutEntry).get("build-get_detach_state")!.handler({})),
  );
  assert.ok(absent.evidence.some((e: string) => /not evidence either way/.test(e)));
});

test("no generated tree at all is its own state, with the command that makes one", async () => {
  const res = await toolsFor(projectWith(BUILT)).get("build-get_detach_state")!.handler({});
  const payload = JSON.parse(text(res));
  assert.equal(payload.state, "not_generated");
  assert.deepEqual(payload.roots, []);
  assert.match(payload.guidance, /mvn exeris:generate/);
});

test("a generated root symlinked outside the project is refused", async () => {
  const outside = mkdtempSync(join(tmpdir(), "exeris-outside-gen-"));
  roots.push(outside);
  writeFileSync(join(outside, ".exeris-codegen-manifest"), manifestBody(L1_FILES));

  const root = projectWith(BUILT);
  mkdirSync(join(root, "src/main"), { recursive: true });
  mkdirSync(join(root, "src/main/generated"), { recursive: true });
  symlinkSync(outside, join(root, "src/main/generated/java"));

  const tools = toolsFor(root);
  for (const name of ["build-explain_artefacts", "build-get_detach_state"]) {
    const res = await tools.get(name)!.handler({});
    assert.equal(res.isError, true, name);
    assert.match(text(res), /sandbox escape/, name);
  }
});

// ---------------------------------------------------------------------------
// Slice 6d — decoding what the build printed.
// ---------------------------------------------------------------------------

test("build-explain_diagnostic decodes a processor message", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-explain_diagnostic")!.handler({
    text: "[Exeris] @ExerisDomain.dataScope = DataScope.UNIVERSE is reserved and is refused here rather than half-emitted.",
  });
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.equal(payload.recognised, true);
  assert.equal(payload.matches[0].id, "processor/universe-tier-reserved");
  assert.equal(payload.matches[0].severity, "error");
  assert.equal(payload.matches[0].reference, "ADR-059");
});

test("build-explain_diagnostic decodes an EXT- identifier with note reflecting ADR-095", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-explain_diagnostic")!.handler({
    text: "[Exeris] EXT-PROC-1001: @ExerisDomain can only be applied to classes",
  });
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.equal(payload.recognised, true);
  assert.equal(payload.matches[0].id, "processor/wrong-element-kind");
  assert.equal(payload.matches[0].extId, "EXT-PROC-1001");
  assert.match(payload.note, /ADR-095/);
});

test("build-explain_diagnostic decodes an exeris-initializr identifier", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-explain_diagnostic")!.handler({
    text: "[Exeris] EXT-INIT-5002: /work/shop is not empty; nothing was written. Pass --force to write over it.",
  });
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.equal(payload.recognised, true);
  assert.equal(payload.matches[0].id, "initializr/target-not-empty");
  assert.equal(payload.matches[0].matchedBy, "identifier");
  assert.equal(payload.unrecognisedIds, undefined);
});

// A well-formed identifier with no entry is a named gap: the answer says which
// identifier, and where upstream lists what it means.
test("an unknown well-formed identifier is named back as a catalogue gap", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-explain_diagnostic")!.handler({
    text: "[ERROR] Failed to execute goal …: [Exeris] EXT-PLUG-2999: something a later release added",
  });
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.equal(payload.recognised, false);
  assert.deepEqual(payload.unrecognisedIds, ["EXT-PLUG-2999"]);
  assert.match(payload.reason, /EXT-PLUG-2999 is a well-formed exeris-tooling identifier/);
  assert.match(payload.reason, /gap in this bridge's catalogue, not a verdict/);
  assert.match(payload.reason, /docs\/diagnostics\.md in exeris-tooling/);
});

test("a paste with known and unknown identifiers answers the known and names the gap", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-explain_diagnostic")!.handler({
    text: "[Exeris] EXT-PROC-1001: @ExerisDomain can only be applied to classes\n[Exeris] EXT-PROC-1999: new",
  });
  const payload = JSON.parse(text(res));
  assert.equal(payload.recognised, true);
  assert.deepEqual(payload.matches.map((m: { id: string }) => m.id), ["processor/wrong-element-kind"]);
  assert.deepEqual(payload.unrecognisedIds, ["EXT-PROC-1999"]);
  assert.match(payload.gap, /EXT-PROC-1999/);
});

test("a paste with no identifier says it matched on text", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-explain_diagnostic")!.handler({
    text: "[Exeris] @GraphEdge is declared 2 times on field 'depot' (OWNS, SERVES)",
  });
  const payload = JSON.parse(text(res));
  assert.equal(payload.matches[0].matchedBy, "text");
  assert.match(payload.note, /carries no EXT- identifier/);
});

// The catalogue not having an entry says nothing about the diagnostic. Turning
// that into "not an Exeris problem" would send the developer looking in the
// wrong place, which is worse than admitting the gap.
test("an unmatched Exeris diagnostic is reported as a catalogue gap", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-explain_diagnostic")!.handler({
    text: "[Exeris] some diagnostic added to the processor after this catalogue was written",
  });
  assert.ok(!res.isError, text(res));
  const payload = JSON.parse(text(res));
  assert.equal(payload.recognised, false);
  assert.match(payload.reason, /gap in this bridge's catalogue, not a verdict/);
});

test("text with no Exeris marker still does not get told it is not Exeris's", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const res = await tools.get("build-explain_diagnostic")!.handler({ text: "error: cannot find symbol" });
  const payload = JSON.parse(text(res));
  assert.equal(payload.recognised, false);
  assert.match(payload.reason, /It may still be an Exeris problem/);
});

test("an empty or oversized paste is refused with a sentence about the paste", async () => {
  const tools = toolsFor(projectWith(BUILT));
  const empty = await tools.get("build-explain_diagnostic")!.handler({ text: "   " });
  assert.equal(empty.isError, true);
  assert.match(text(empty), /pasted verbatim/);

  const huge = await tools.get("build-explain_diagnostic")!.handler({ text: "x".repeat(64_001) });
  assert.equal(huge.isError, true);
  assert.match(text(huge), /rather than the whole build log/);
});

// The catalogue ships in this package, so the answer needs nothing on disk —
// but a family is available or dark as a unit, and a lit tool inside a dark
// family would make bridge-health wrong about it.
test("build-explain_diagnostic is dark with the rest of its family", async () => {
  const res = await toolsFor(null).get("build-explain_diagnostic")!.handler({ text: "[Exeris] anything" });
  assert.equal(res.isError, true);
  assert.equal(JSON.parse(text(res)).family, "build");
});

// A file the catalogue cannot place has no scope, and a filter that dropped it
// would hide a pipeline-owned file from the agent that asked to narrow.
test("the entity filter keeps files whose scope is unknown", async () => {
  const root = generatedProject([...L1_FILES, `${PKG}/mystery/Whatever.java`]);
  const res = await toolsFor(root).get("build-explain_artefacts")!.handler({ entity: "Station" });
  const payload = JSON.parse(text(res));
  const paths = payload.artefacts.map((a: { path: string }) => a.path);
  assert.ok(paths.includes(`${PKG}/mystery/Whatever.java`));
  assert.ok(!paths.includes(`${PKG}/handler/DepotHandler.java`));
  const unknown = payload.artefacts.find((a: { path: string }) => a.path.endsWith("Whatever.java"));
  assert.equal(unknown.scope, null);
  assert.deepEqual(unknown.candidates, []);
});

// ---------------------------------------------------------------------------
// tooling skew

const appParentPom = (version: string) =>
  `<project><parent><groupId>eu.exeris</groupId><artifactId>exeris-app-parent</artifactId><version>${version}</version></parent></project>`;

async function explainSkew(pom: string, tools: (root: string) => Map<string, RegisteredTool> = toolsFor) {
  const root = generatedProject();
  writeFileSync(join(root, "pom.xml"), pom);
  const res = await tools(root).get("build-explain_artefacts")!.handler({});
  assert.ok(!res.isError, text(res));
  return JSON.parse(text(res)).toolingSkew;
}

test("build-explain_artefacts reports a project on the catalogue's tooling release as aligned", async () => {
  assert.deepEqual(await explainSkew(appParentPom("0.12.0")), {
    status: "aligned",
    bundledToolingVersion: "0.12.0",
    projectToolingVersion: "0.12.0",
    source: "app-parent",
  });
});

test("build-explain_artefacts reports a project on another tooling release as skew_detected", async () => {
  const skew = await explainSkew(appParentPom("0.9.1"));
  assert.equal(skew.status, "skew_detected");
  assert.equal(skew.projectToolingVersion, "0.9.1");
  assert.equal(skew.bundledToolingVersion, "0.12.0");
  assert.match(skew.warning, /0\.9\.1/);
});

test("build-explain_artefacts reports the tooling skew as unknown when the project pins nothing", async () => {
  const skew = await explainSkew("<project/>");
  assert.equal(skew.status, "unknown");
  assert.equal(skew.bundledToolingVersion, "0.12.0");
  assert.match(skew.reason, /no tooling version is pinned/);
});

test("build-explain_artefacts reports the tooling skew as unknown when the bundle carries no catalogue", async () => {
  const absent: BundleState = { state: "unavailable", reason: "no bundle (test)", remedy: "pack it (test)" };
  const skew = await explainSkew(appParentPom("0.12.0"), (root) =>
    new Map(registerBuildTools(configFor(root), absent).map((t) => [t.definition.name, t])),
  );
  assert.equal(skew.status, "unknown");
  assert.equal(skew.bundledToolingVersion, "unknown");
  assert.equal(skew.projectToolingVersion, "0.12.0");
});
