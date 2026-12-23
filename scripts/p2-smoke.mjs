#!/usr/bin/env node
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { writeDocsEcosystemFixture } from "../dist/data/__tests__/docs-ecosystem.js";

// The P2 smoke test — the item that closes ROADMAP 0.5.0.
//
// Every other test in this repo runs against the source tree, inside an
// ecosystem checkout, with the developer's own environment. That is precisely
// the machine the zero-checkout contract is NOT about. This one builds the real
// tarball, installs it into a scratch directory that holds only an application
// project, points HOME at an empty directory, scrubs every EXERIS_* variable,
// and then speaks MCP to the installed binary over stdio.
//
// What it proves that the unit tests cannot:
//   - the PACKAGE boots — `files`, `bin`, and the prepack-generated `data/` are
//     all correct, not just the sources they were built from
//   - the server survives a machine with no ecosystem, no ~/.m2, no config
//   - `tools/list` is byte-identical between a fully dark server and one with a
//     family lit, through the real transport rather than the registry API
//   - a dark family answers `family_unavailable` on the wire
//
// Usage:  npm run smoke:p2        (builds first)
//         node scripts/p2-smoke.mjs --keep    (leaves the scratch dir behind)

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));
const KEEP = process.argv.includes("--keep");

// npm's own CLI, as an absolute path, taken from the npm that invoked this
// script. Two reasons, and neither is style: `pack` and `install` must run on
// the SAME npm that manages the project (a machine with several on PATH would
// otherwise pack with one and install with another), and resolving the binary
// through PATH would let a writable PATH entry decide what this test executes.
//
// Set by npm for anything it runs, so `npm run smoke:p2` works and a bare
// `node scripts/p2-smoke.mjs` is refused with the invocation that does.
const NPM_CLI = process.env.npm_execpath;
if (NPM_CLI === undefined || NPM_CLI.length === 0) {
  throw new Error(
    "run this through npm so it can find npm: `npm run smoke:p2` (pass flags after `--`, e.g. `npm run smoke:p2 -- --keep`)",
  );
}

/** Run an npm subcommand on the resolved CLI, never on a PATH lookup. */
function npm(args, options) {
  execFileSync(process.execPath, [NPM_CLI, ...args], options);
}

// Cold `npm install` plus a Node boot; generous, but a hang must still fail the
// job rather than sit until the CI runner's own timeout.
const REQUEST_TIMEOUT_MS = 30_000;

const scratch = mkdtempSync(join(tmpdir(), "exeris-p2-smoke-"));

async function main() {
  const tarball = pack();
  const project = writeApplicationProject();
  install(project, tarball);

  // An empty HOME is what takes the local-Maven-repository rung of the launch
  // ladder off the table. Without it the test would read the developer's real
  // ~/.m2 and pass or fail by machine — the same hermeticity trap the unit
  // tests close with EXERIS_MAVEN_REPO.
  const home = join(scratch, "home");
  mkdirSync(home);

  assertZeroCheckout(project, home);

  const dark = await interrogate(project, home, {});
  assertBootsDark(dark);

  // Same install, same clean machine, one family lit by rung 1. The only thing
  // that may differ between the two runs is the ANSWERS.
  const lit = await interrogate(project, home, { EXERIS_KERNEL_COMMAND: "/bin/cat" });
  assertSurfaceInvariant(dark, lit);
  assertLadderResolves(lit);

  await assertServesHttp(project, home, dark.tools);
}

// ---------------------------------------------------------------------------
// Building the P2 machine

/** Build the real tarball, prepack and all. */
function pack() {
  const out = join(scratch, "tarball");
  mkdirSync(out);
  const ecosystem = join(scratch, "docs-ecosystem");
  writeDocsEcosystemFixture(ecosystem);
  // Packed into an empty directory and read back, rather than parsed out of
  // npm's stdout: the prepack lifecycle script writes there too.
  // Both vendored corpora come from test fixtures, so the pack is hermetic: the
  // SDK reference data from a fixture Maven repository, and the docs registry
  // snapshot from a fixture ecosystem written into the scratch directory
  // instead of GitHub.
  npm(["pack", "--pack-destination", out], {
    cwd: PACKAGE_ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      EXERIS_MAVEN_REPO: join(PACKAGE_ROOT, "test", "fixtures", "m2"),
      EXERIS_DOCS_SNAPSHOT_SOURCE: ecosystem,
    },
  });
  const files = readdirSync(out);
  assert.equal(files.length, 1, `expected exactly one tarball in ${out}, got ${files.join(", ")}`);
  return join(out, files[0]);
}

/**
 * The application project: a Maven build with one annotated source.
 *
 * No tool reads any of this at 0.5.0 — `build:*` is 0.6.0. It is here because
 * the claim under test is about a machine, not a directory: the assertions
 * below state that a real project on disk lights no family and does not flip
 * the mode, which is only worth stating if a real project is present.
 *
 * The package.json is not scenery. `npm install` in a directory without one
 * walks UP the tree looking for a project — from a tmpdir that is usually
 * harmless, but the failure mode if it ever is not is installing the tarball
 * into someone else's node_modules.
 */
function writeApplicationProject() {
  const project = join(scratch, "project");
  const sources = join(project, "src", "main", "java", "com", "example", "billing");
  mkdirSync(sources, { recursive: true });

  writeFileSync(
    join(project, "package.json"),
    `${JSON.stringify({ name: "p2-smoke-app", version: "0.0.0", private: true }, null, 2)}\n`,
  );
  writeFileSync(
    join(project, "pom.xml"),
    [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<project xmlns="http://maven.apache.org/POM/4.0.0">`,
      `  <modelVersion>4.0.0</modelVersion>`,
      `  <groupId>com.example</groupId>`,
      `  <artifactId>billing</artifactId>`,
      `  <version>1.0.0-SNAPSHOT</version>`,
      `  <dependencies>`,
      `    <dependency>`,
      `      <groupId>eu.exeris</groupId>`,
      `      <artifactId>exeris-sdk</artifactId>`,
      `      <version>0.10.0</version>`,
      `    </dependency>`,
      `  </dependencies>`,
      `</project>`,
      ``,
    ].join("\n"),
  );
  writeFileSync(
    join(sources, "Invoice.java"),
    [
      `package com.example.billing;`,
      ``,
      `import eu.exeris.sdk.annotations.ExerisDomain;`,
      ``,
      `@ExerisDomain`,
      `public class Invoice {}`,
      ``,
    ].join("\n"),
  );
  return project;
}

/**
 * `--ignore-scripts` because this install must not execute anything: the point
 * is to observe what the tarball does when the SERVER runs, and a lifecycle
 * script firing first would be both a confound and an execution path nothing
 * here reviewed. Our own package declares no install script, so it changes
 * nothing about what is being tested.
 */
function install(project, tarball) {
  npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", tarball], {
    cwd: project,
    stdio: "inherit",
  });
}

// ---------------------------------------------------------------------------
// Assertions

/**
 * The trap this whole test can fall into.
 *
 * `defaultDocsRoot()` walks three levels up from `dist/config`, which in an
 * npm install lands on `node_modules/@exeris/exeris-docs` — absent, so docs:*
 * answers from the bundled snapshot. If a future change to that default ever
 * made it resolve, docs:* would answer from a checkout and the snapshot
 * assertions below would stop testing the snapshot. Both halves of "there is
 * no ecosystem here" are therefore asserted directly.
 */
function assertZeroCheckout(project, home) {
  const sibling = join(project, "node_modules", "@exeris", "exeris-docs");
  assert.equal(
    existsSync(sibling),
    false,
    `the install-neighbour docs default resolved (${sibling}) — this run is no longer zero-checkout, ` +
      `so every assertion below has stopped testing what it claims to test`,
  );
  assert.equal(existsSync(join(home, ".m2")), false, "the scratch HOME must not carry a Maven repository");
  assert.equal(
    existsSync(join(project, "node_modules", "@exeris", "ai-bridge", "data", "manifest.json")),
    true,
    "the installed package is missing data/manifest.json — prepack did not run, or `files` dropped data/",
  );
  assert.equal(
    existsSync(join(project, "node_modules", "@exeris", "ai-bridge", "data", "generator-catalogue.json")),
    true,
    "the installed package is missing the generator catalogue — prepack did not vendor it from exeris-codegen-java",
  );
  assert.equal(
    existsSync(join(project, "node_modules", "@exeris", "ai-bridge", "data", "app-starter.json")),
    true,
    "the installed package is missing the application starter — prepack did not vendor it from exeris-app-bom",
  );
  assert.equal(
    existsSync(join(project, "node_modules", "@exeris", "ai-bridge", "data", "docs", "manifest.json")),
    true,
    "the installed package is missing the docs registry snapshot — prepack did not build it, or `files` dropped it",
  );
}

function assertBootsDark({
  initialize,
  version,
  health,
  calls,
  docsAdr,
  docsExcluded,
  docsRepos,
  docsIndexResource,
  briefSchemaResource,
  subscribed,
  subscribeRefused,
  promptList,
  routePrompt,
  capless,
  unbuilt,
  ungenerated,
  detach,
  diagnostic,
  starter,
  previewJava,
  previewTs,
  briefs,
  sdkList,
  sdkAst,
  sdkDescribe,
  sdkDeprecations,
  sdkScopingRules,
  stderr,
}) {
  assert.equal(initialize.serverInfo.name, "exeris-ai-bridge");
  assert.equal(
    initialize.serverInfo.version,
    PKG.version,
    "the running server reports a different version than package.json — a stale build was installed",
  );

  assert.equal(version.mode, "app", "an installed package with nothing pinned must run in application-developer mode");
  assert.equal(version.modeSource, "default", "nothing pinned the mode, so it must be the default");
  assert.equal(version.version, PKG.version);

  // The bundle ships inside the tarball, so unlike every other surface it is
  // live on a bare machine, carrying reference data entries for the P2 families.
  assert.equal(version.bundle.state, "available", "the bundled reference data did not survive packaging");
  assert.equal(version.bundle.entryCount, 5); // annotation catalog, AST schema, brief schema, generator catalogue, application starter
  assert.equal(version.bundle.bridgeVersion, PKG.version);

  assert.equal(health.mode, "app");
  const byFamily = new Map(health.families.map((f) => [f.family, f]));
  assert.deepEqual(
    [...byFamily.keys()].sort((a, b) => a.localeCompare(b)),
    ["build", "caps", "docs", "kernel", "lsp", "sdk"],
  );

  // build:* and caps:* resolve from the P2 project; sdk:* is live because its
  // reference data ships in the package bundle, and docs:* because the registry
  // snapshot does. They are the four that SHOULD be live here.
  for (const family of ["build", "caps"]) {
    const report = byFamily.get(family);
    assert.equal(report.state, "available", `${family}:* did not resolve from the project the server was started in`);
  }
  const sdkReport = byFamily.get("sdk");
  assert.equal(sdkReport?.state, "available", "sdk:* reference data did not load from the package bundle");
  const docsReport = byFamily.get("docs");
  assert.equal(docsReport?.state, "available", "docs:* did not load the registry snapshot from the package");
  assert.equal(docsReport.source, "snapshot");
  assert.deepEqual(
    docsReport.snapshot.sources.map((s) => `${s.repo}@${s.commit}:${s.licence}`),
    ["exeris-docs@fixture-docs-commit:Apache-2.0", "exeris-sdk@fixture-sdk-commit:Apache-2.0"],
  );

  const dark = new Map([...byFamily].filter(([f]) => !["build", "caps", "sdk", "docs"].includes(f)));
  for (const [family, report] of dark) {
    assert.equal(report.state, "unavailable", `${family}:* resolved on a machine that has nothing to resolve it from`);
    assert.ok(report.reason?.length > 0, `${family}:* is dark without a reason`);
    assert.ok(report.remedy?.length > 0, `${family}:* is dark without a remedy`);
    // reason/remedy are agent-facing and bridge-health relays them verbatim;
    // machine paths belong on stderr. Checking against the paths this run
    // actually used catches a leak without guessing at what one looks like.
    for (const secret of [scratch, tmpdir()]) {
      assert.equal(report.reason.includes(secret), false, `${family}:* reason leaks a machine path`);
      assert.equal(report.remedy.includes(secret), false, `${family}:* remedy leaks a machine path`);
    }
  }

  // A dark family answers on the wire, rather than failing at spawn time with a
  // transport error that cannot say what to do about it.
  for (const [name, result] of calls) {
    const family = name.split("-")[0];
    assert.equal(result.isError, true, `${name} did not report an error`);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.error, "family_unavailable", `${name} failed some other way: ${result.content[0].text}`);
    assert.equal(payload.family, family);
    assert.ok(payload.remedy?.length > 0);
  }

  // docs:* over the snapshot: a record the registry links by GitHub URL reads
  // from the installed package; a record from a repository the snapshot
  // excludes names where it lives; the per-repository tools are dark.
  assert.ok(!docsAdr.isError, `docs-get_adr errored over the snapshot: ${docsAdr.content[0].text}`);
  assert.match(docsAdr.content[0].text, /^# ADR-003 Sibling by URL/);
  assert.equal(docsExcluded.isError, true);
  assert.match(docsExcluded.content[0].text, /https:\/\/github\.com\/exeris-systems\/exeris-kernel\//);
  assert.equal(docsRepos.isError, true);
  assert.equal(JSON.parse(docsRepos.content[0].text).error, "family_unavailable");

  // The registry index is also a resource, advertised as subscribable (never firing over the
  // snapshot) and read from the snapshot in the installed package.
  assert.deepEqual(initialize.capabilities.resources, { subscribe: true }, "the server must advertise resources with subscribe");
  assert.deepEqual(subscribed, {}, "subscribing to the registry index must succeed over the snapshot");
  assert.match(String(subscribeRefused?.message), /code -32602/, "subscribing to any other resource must be invalid params");
  assert.equal(docsIndexResource.contents.length, 1);
  assert.equal(docsIndexResource.contents[0].uri, "exeris://docs/adr-index");
  assert.equal(docsIndexResource.contents[0].mimeType, "text/markdown");
  assert.match(docsIndexResource.contents[0].text, /^# ADR Index \(fixture\)/);

  // Prompts are listed with no checkout, and a prompt that needs routing data says so
  // instead of inventing a source.
  assert.deepEqual(initialize.capabilities.prompts, {}, "the server must advertise prompts, and not list changes");
  assert.deepEqual(
    promptList.prompts.map((p) => p.name).sort(),
    [
      "author-domain",
      "diagnose-build-failure",
      "discover-requirements",
      "draft-adr",
      "explain-my-build",
      "migrate-sdk-version",
      "review-three-tier-violations",
      "route-this-task",
      "wall-audit",
    ],
  );
  assert.match(routePrompt.messages.map((m) => m.content.text ?? "").join("\n"), /EXERIS_DOCS_ROOT/);

  assert.ok(!capless.isError, `caps-list_capabilities errored on a cap-less project: ${capless.content[0].text}`);
  const caplessPayload = JSON.parse(capless.content[0].text);
  assert.equal(caplessPayload.present, false, "a project with no cap-manifest.json must answer present:false");
  assert.deepEqual(caplessPayload.modules, []);

  assert.ok(!unbuilt.isError, `build-list_domains errored on an unbuilt project: ${unbuilt.content[0].text}`);
  const unbuiltPayload = JSON.parse(unbuilt.content[0].text);
  assert.equal(unbuiltPayload.present, false, "an unbuilt project must answer present:false");
  assert.match(unbuiltPayload.remedy, /mvn compile/);

  assert.ok(
    !ungenerated.isError,
    `build-explain_artefacts errored on an ungenerated project: ${ungenerated.content[0].text}`,
  );
  const ungeneratedPayload = JSON.parse(ungenerated.content[0].text);
  assert.equal(ungeneratedPayload.present, false, "a project with no codegen tree must answer present:false");
  assert.match(ungeneratedPayload.remedy, /mvn exeris:generate/);

  assert.ok(!detach.isError, `build-get_detach_state errored: ${detach.content[0].text}`);
  const detachPayload = JSON.parse(detach.content[0].text);
  assert.equal(detachPayload.state, "not_generated");
  assert.deepEqual(detachPayload.roots, []);

  assert.ok(!diagnostic.isError, `build-explain_diagnostic errored: ${diagnostic.content[0].text}`);
  const diagnosticPayload = JSON.parse(diagnostic.content[0].text);
  assert.equal(diagnosticPayload.recognised, true, "the diagnostic catalogue did not survive packaging");
  assert.equal(diagnosticPayload.matches[0].id, "processor/universe-tier-reserved");

  assert.ok(!briefs.isError, `build-validate_brief errored on a project with no briefs: ${briefs.content[0].text}`);
  const briefsPayload = JSON.parse(briefs.content[0].text);
  assert.equal(briefsPayload.present, false, "a project with no docs/briefs must answer present:false");
  assert.deepEqual(briefsPayload.briefs, []);
  assert.equal(briefs.content[0].text.includes('"ready": true'), false, "a project with no briefs must never be ready");

  assert.ok(!starter.isError, `build-get_starter errored: ${starter.content[0].text}`);
  const starterPayload = JSON.parse(starter.content[0].text);
  assert.deepEqual(
    starterPayload.files.map((f) => f.path),
    ["backend/pom.xml", "frontend/package.json"],
  );
  assert.deepEqual(starterPayload.triple, { tooling: "0.11.0", kernel: "0.13.1", sdk: "0.13.3" });
  assert.equal(starterPayload.bomVersion, "0.11.0", "the application starter did not survive packaging");
  for (const [target, result] of [
    ["java", previewJava],
    ["ts", previewTs],
  ]) {
    assert.equal(result.isError, true, `build-preview_generation (${target}) ran on a project that was never built`);
    const preview = JSON.parse(result.content[0].text);
    assert.equal(preview.error, "metadata_missing", `build-preview_generation (${target}): ${result.content[0].text}`);
    assert.equal(preview.target, target);
    assert.match(preview.remedy, /mvn compile/);
    assert.ok(preview.reason?.length > 0 && preview.remedy?.length > 0, `${target} preview is unavailable without a reason or remedy`);
    for (const secret of [scratch, tmpdir()]) {
      assert.equal(result.content[0].text.includes(secret), false, `${target} preview leaks a machine path`);
    }
  }

  assert.ok(!sdkList.isError, `sdk-list_annotations errored: ${sdkList.content[0].text}`);
  const sdkListPayload = JSON.parse(sdkList.content[0].text);
  assert.ok(sdkListPayload.totalInCatalog > 0, "the catalog should contain annotations");
  assert.equal(sdkListPayload.matched, sdkListPayload.totalInCatalog);
  assert.ok(typeof sdkListPayload.sdkVersion === "string" && sdkListPayload.sdkVersion.length > 0);
  const expectedSdkArtifact = version.bundle.sourceArtifacts?.find((a) => a.includes("exeris-sdk-annotations"));
  if (expectedSdkArtifact) {
    const expectedVer = expectedSdkArtifact.split(":").pop();
    assert.equal(sdkListPayload.sdkVersion, expectedVer);
  }

  assert.ok(!sdkAst.isError, `sdk-get_ast_schema errored: ${sdkAst.content[0].text}`);
  const sdkAstPayload = JSON.parse(sdkAst.content[0].text);
  assert.equal(sdkAstPayload.definition, "DomainMetadata");

  assert.equal(briefSchemaResource.contents.length, 1);
  assert.equal(briefSchemaResource.contents[0].uri, "exeris://sdk/brief-schema");
  assert.equal(briefSchemaResource.contents[0].mimeType, "application/schema+json");
  assert.equal(
    JSON.parse(briefSchemaResource.contents[0].text).briefSchemaFormat,
    1,
    "the brief schema did not survive packaging",
  );

  assert.ok(!sdkDescribe.isError, `sdk-describe_annotation errored: ${sdkDescribe.content[0].text}`);
  const sdkDescribePayload = JSON.parse(sdkDescribe.content[0].text);
  assert.equal(sdkDescribePayload.name, "ExerisDomain");
  assert.equal(sdkDescribePayload.qualifiedName, "eu.exeris.sdk.annotation.ExerisDomain");
  assert.ok(sdkDescribePayload.attributes.length > 0);
  assert.equal(sdkDescribePayload.packageSummary?.name, "eu.exeris.sdk.annotation");

  assert.ok(!sdkDeprecations.isError, `sdk-list_deprecations errored: ${sdkDeprecations.content[0].text}`);
  const sdkDeprecationsPayload = JSON.parse(sdkDeprecations.content[0].text);
  assert.equal(sdkDeprecationsPayload.sdkVersion, sdkListPayload.sdkVersion);
  assert.ok(sdkDeprecationsPayload.totalDeprecatedAttributes > 0);
  assert.ok(
    sdkDeprecationsPayload.deprecatedAttributes.some(
      (a) => a.annotation === "ExerisDomain" && a.attribute === "tenantScoped",
    ),
  );

  assert.ok(!sdkScopingRules.isError, `sdk-get_scoping_rules errored: ${sdkScopingRules.content[0].text}`);
  const sdkScopingRulesPayload = JSON.parse(sdkScopingRules.content[0].text);
  assert.equal(sdkScopingRulesPayload.ruleCount, 6);
  assert.equal(sdkScopingRulesPayload.matchedRules, 6);
  assert.equal(sdkScopingRulesPayload.versionSkew?.status, "skew_detected");
  assert.equal(sdkScopingRulesPayload.versionSkew?.projectSdkVersion, "0.10.0");
  assert.equal(sdkScopingRulesPayload.versionSkew?.bundledSdkVersion, sdkListPayload.sdkVersion);

  // Health and list tools also report detected version skew on the P2 scratch app:
  const sdkHealth = byFamily.get("sdk");
  assert.equal(sdkHealth.versionSkew?.status, "skew_detected");
  assert.equal(sdkHealth.versionSkew?.projectSdkVersion, "0.10.0");
  assert.equal(sdkListPayload.versionSkew?.status, "skew_detected");

  assert.match(
    stderr,
    /^\[exeris-ai-bridge\] mode=app \(default\) docs=available lsp=unavailable kernel=unavailable build=available caps=available sdk=available$/m,
    `the boot summary is missing or wrong; stderr was:\n${stderr}`,
  );
}

/**
 * 1.0 freezes `tools/list` under semver and MCP clients cache it at connect
 * time, so the surface cannot vary with the environment. `server.test.ts` holds
 * this at the registry; here it is held across two real processes, which is
 * where a client would actually observe it breaking.
 */
function assertSurfaceInvariant(dark, lit) {
  assert.deepEqual(
    lit.tools,
    dark.tools,
    "tools/list changed when a family was lit — the 1.0 surface freeze is not implementable",
  );
  assert.ok(dark.tools.length >= 2, "expected a non-trivial tool surface");
  const names = dark.tools.map((t) => t.name);
  assert.deepEqual(
    names.filter((n) => n.startsWith("bridge-")).sort((a, b) => a.localeCompare(b)),
    ["bridge-health", "bridge-version"],
    "bridge:* is frozen at two tools by the ADR-025 2026-08-26 addendum",
  );
  for (const family of ["docs", "sdk", "lsp", "kernel", "build", "caps"]) {
    assert.ok(names.some((n) => n.startsWith(`${family}-`)), `${family}:* vanished from tools/list`);
  }
  assert.ok(names.includes("build-validate_brief"), "build-validate_brief vanished from tools/list");
}

/** The launch ladder resolves through a real install, not only in a unit test. */
function assertLadderResolves({ health }) {
  const kernel = health.families.find((f) => f.family === "kernel");
  assert.equal(kernel.state, "available", "EXERIS_KERNEL_COMMAND did not light kernel:*");
  assert.equal(kernel.source, "env-command");
  // Constructed, never spawned: bridge-health is a zero-spawn surface, so the
  // child must still be idle after it has been reported on.
  assert.equal(kernel.transport.state, "not-started");
}

/**
 * The installed package as a hosted server: the same tools, docs-* and sdk-*
 * answered from the bundled data, and the project in the working directory
 * out of reach even though stdio finds it from there.
 */
async function assertServesHttp(project, home, stdioTools) {
  const child = spawn(join(project, "node_modules", ".bin", "exeris-ai-bridge"), [], {
    cwd: project,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      EXERIS_AI_BRIDGE_TRANSPORT: "http",
      EXERIS_AI_BRIDGE_HTTP_PORT: "0",
      EXERIS_KERNEL_COMMAND: "/bin/cat",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    const url = await listeningUrl(child, exited);
    const request = async (method, params) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await response.text();
      const message = JSON.parse(/^data: (.+)$/m.exec(text)?.[1] ?? text);
      assert.equal(message.error, undefined, `${method} over HTTP failed: ${text}`);
      return message.result;
    };
    const call = (name, args = {}) => request("tools/call", { name, arguments: args });

    assert.deepEqual((await request("tools/list", {})).tools, stdioTools, "tools/list differs over HTTP");
    for (const [name, args] of [
      ["docs-get_adr", { number: 3 }],
      ["sdk-list_annotations", {}],
      ["bridge-health", {}],
    ]) {
      assert.notEqual((await call(name, args)).isError, true, `${name} did not answer over HTTP`);
    }
    for (const name of ["build-list_domains", "build-get_starter", "caps-list_capabilities", "kernel-list_providers", "lsp-list_domains"]) {
      const body = JSON.parse((await call(name)).content[0].text);
      assert.equal(body.error, "family_unavailable", `${name} must be local only`);
    }
  } finally {
    child.kill("SIGTERM");
  }
  assert.equal(await exited, 0, "the HTTP server did not stop cleanly on SIGTERM");
}

/** The endpoint the server names on stderr once it accepts requests. */
function listeningUrl(child, exited) {
  return new Promise((resolve, reject) => {
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      const url = /listening on (\S+)/.exec(stderr)?.[1];
      if (url !== undefined) resolve(url);
    });
    child.once("error", reject);
    void exited.then((code) => reject(new Error(`the HTTP server exited (code=${code})\nstderr:\n${stderr}`)));
  });
}

// ---------------------------------------------------------------------------
// Driving the installed server

/**
 * Boot the installed binary on a scrubbed environment and ask it everything the
 * assertions need, in one session.
 *
 * The environment is built from nothing rather than filtered from the parent:
 * a deny-list would have to be updated every time a new EXERIS_* variable is
 * added, and would fail open when someone forgot.
 */
async function interrogate(project, home, extraEnv) {
  const bin = join(project, "node_modules", ".bin", "exeris-ai-bridge");
  assert.equal(existsSync(bin), true, `the package did not install its bin: ${bin}`);

  const child = spawn(bin, [], {
    cwd: project,
    env: { PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8", ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const client = new StdioClient(child);
  try {
    const initialize = await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "p2-smoke", version: "0" },
    });
    client.notify("notifications/initialized", {});

    const { tools } = await client.request("tools/list", {});
    const version = await client.callJson("bridge-version");
    const health = await client.callJson("bridge-health");

    // One gated tool per family, to see the dark path on the wire. All of them
    // is server.test.ts's job; this is about the transport, not the coverage.
    const calls = [];
    for (const name of ["lsp-list_domains", "kernel-list_providers"]) {
      calls.push([name, await client.request("tools/call", { name, arguments: {} })]);
    }

    const docsAdr = await client.request("tools/call", { name: "docs-get_adr", arguments: { number: 3 } });
    const docsExcluded = await client.request("tools/call", { name: "docs-get_adr", arguments: { number: 7 } });
    const docsRepos = await client.request("tools/call", { name: "docs-list_repos", arguments: {} });

    // The same registry as a resource, read from the snapshot through the real transport.
    const docsIndexResource = await client.request("resources/read", { uri: "exeris://docs/adr-index" });
    // The SDK's brief schema: a static resource served from the bundle, with no project root.
    const briefSchemaResource = await client.request("resources/read", { uri: "exeris://sdk/brief-schema" });
    // A subscription is accepted over the snapshot: the content cannot change, so it never fires.
    const subscribed = await client.request("resources/subscribe", { uri: "exeris://docs/adr-index" });
    const subscribeRefused = await client.request("resources/subscribe", { uri: "exeris://docs/hla" }).catch((err) => err);
    const promptList = await client.request("prompts/list", {});
    const routePrompt = await client.request("prompts/get", {
      name: "route-this-task",
      arguments: { task: "Add a field to an entity" },
    });

    // The live counterpart: caps:* is up on this machine, and the project has
    // no cap-manifest.json, so the contract says a clean present:false answer
    // rather than an error. That distinction is the one an agent branches on —
    // "you compose no capabilities" versus "something broke" — and it is worth
    // holding on the wire, through a real install, not only in a unit test.
    const capless = await client.request("tools/call", {
      name: "caps-list_capabilities",
      arguments: {},
    });

    // The scratch project has a pom and one @ExerisDomain source, and is never
    // compiled here — so target/classes/exeris-metadata does not exist. That is
    // the "you have not built this yet" branch, and it must read as state with
    // a next step rather than as a broken family.
    const unbuilt = await client.request("tools/call", {
      name: "build-list_domains",
      arguments: {},
    });

    // Same branch one layer out: the scratch project has never run codegen
    // either, so there is no src/main/generated/java and nothing owns a tree.
    // Both tools have to answer that as state, and both remedies name the
    // command that changes it.
    const ungenerated = await client.request("tools/call", {
      name: "build-explain_artefacts",
      arguments: {},
    });
    const detach = await client.request("tools/call", {
      name: "build-get_detach_state",
      arguments: {},
    });

    // The one build:* answer that needs nothing on disk — the catalogue ships
    // in the package. It is exactly what a P2 install must not lose: a
    // developer with a build failure has a paste before they have anything
    // else, and a vendoring or packaging slip would take it out silently.
    const diagnostic = await client.request("tools/call", {
      name: "build-explain_diagnostic",
      arguments: {
        text: "[Exeris] @ExerisDomain.dataScope = DataScope.UNIVERSE is reserved and is refused here",
      },
    });

    // Bundled data only: no project root, no ecosystem root, no checkout. The
    // starter's triple is vendored from the BOM POMs at pack time.
    const starter = await client.request("tools/call", {
      name: "build-get_starter",
      arguments: { variant: "both" },
    });

    // The project was never built and no generator is pinned or installed, so the preview has nothing to run: it
    // answers each target with the structured metadata_missing reason and remedy, not a transport error and
    // not a generator of some other version.
    const previewJava = await client.request("tools/call", {
      name: "build-preview_generation",
      arguments: { target: "java" },
    });
    const previewTs = await client.request("tools/call", {
      name: "build-preview_generation",
      arguments: { target: "ts" },
    });

    // The brief tool is local to the project: with no docs/briefs it says none
    // exist, as state, and never says a brief is ready.
    const briefs = await client.request("tools/call", {
      name: "build-validate_brief",
      arguments: {},
    });

    const sdkList = await client.request("tools/call", {
      name: "sdk-list_annotations",
      arguments: {},
    });
    const sdkAst = await client.request("tools/call", {
      name: "sdk-get_ast_schema",
      arguments: { definition: "DomainMetadata" },
    });
    const sdkDescribe = await client.request("tools/call", {
      name: "sdk-describe_annotation",
      arguments: { annotation: "ExerisDomain" },
    });
    const sdkDeprecations = await client.request("tools/call", {
      name: "sdk-list_deprecations",
      arguments: { forRemovalOnly: true },
    });
    const sdkScopingRules = await client.request("tools/call", {
      name: "sdk-get_scoping_rules",
      arguments: {},
    });

    assert.equal(child.exitCode, null, "the server exited during the session");
    return {
      initialize,
      tools,
      version,
      health,
      calls,
      docsAdr,
      docsExcluded,
      docsRepos,
      docsIndexResource,
      briefSchemaResource,
      subscribed,
      subscribeRefused,
      promptList,
      routePrompt,
      capless,
      unbuilt,
      ungenerated,
      detach,
      diagnostic,
      starter,
      previewJava,
      previewTs,
      briefs,
      sdkList,
      sdkAst,
      sdkDescribe,
      sdkDeprecations,
      sdkScopingRules,
      stderr: client.stderr,
    };
  } finally {
    client.dispose();
  }
}

/**
 * A minimal MCP stdio client: newline-delimited JSON-RPC, no SDK.
 *
 * Hand-rolled on purpose. The SDK client would paper over exactly the failure
 * this test exists to catch — anything the server writes to stdout that is not
 * a message desyncs an agent, and here it throws instead.
 */
class StdioClient {
  #child;
  #pending = new Map();
  #buffer = "";
  #nextId = 1;
  #fatal = null;
  stderr = "";

  constructor(child) {
    this.#child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.#onStdout(chunk));
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    child.on("error", (err) => this.#fail(new Error(`server failed to start: ${err.message}`)));
    child.on("exit", (code, signal) =>
      this.#fail(new Error(`server exited (code=${code}, signal=${signal})\nstderr:\n${this.stderr}`)),
    );
  }

  #onStdout(chunk) {
    this.#buffer += chunk;
    let index;
    while ((index = this.#buffer.indexOf("\n")) !== -1) {
      const line = this.#buffer.slice(0, index).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(index + 1);
      if (line.length === 0) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.#fail(new Error(`server wrote non-JSON to stdout, which desyncs the MCP stream: ${line}`));
        return;
      }
      const pending = this.#pending.get(message.id);
      if (pending === undefined) continue; // a notification or a stale id
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(`${message.error.message} (code ${message.error.code})`));
      else pending.resolve(message.result);
    }
  }

  #fail(err) {
    this.#fatal ??= err;
    for (const { reject } of this.#pending.values()) reject(err);
    this.#pending.clear();
  }

  #send(payload) {
    this.#child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  notify(method, params) {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  request(method, params) {
    // Wrapped rather than re-thrown, so the failure says which call hit the
    // dead transport. Without the method name every request after the first
    // fatal rejects with the same "server exited" text and the run reads as if
    // it died on whatever happened to be last.
    if (this.#fatal !== null) {
      return Promise.reject(
        new Error(`${method} was not sent: ${this.#fatal.message}`, { cause: this.#fatal }),
      );
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.#pending.delete(id);
          reject(new Error(`${method} timed out after ${REQUEST_TIMEOUT_MS}ms\nstderr:\n${this.stderr}`));
        },
        REQUEST_TIMEOUT_MS,
      );
      const settle = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      this.#pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Call a tool that answers with a single JSON text block, and decode it. */
  async callJson(name, args = {}) {
    const result = await this.request("tools/call", { name, arguments: args });
    assert.equal(result.isError, undefined, `${name} reported an error: ${result.content?.[0]?.text}`);
    return JSON.parse(result.content[0].text);
  }

  dispose() {
    this.#child.removeAllListeners("exit");
    this.#child.kill("SIGTERM");
  }
}

// ---------------------------------------------------------------------------
// Entry point
//
// Last in the file, not first: `main` is hoisted but `StdioClient` is not, and
// a top-level await above the class declaration reaches it before it exists.

try {
  await main();
  console.log(`\n[p2-smoke] PASS — ${PKG.name}@${PKG.version} boots and answers with no ecosystem on disk`);
} finally {
  if (KEEP) console.log(`[p2-smoke] scratch kept at ${scratch}`);
  else rmSync(scratch, { recursive: true, force: true });
}
