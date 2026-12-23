import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { writeDocsEcosystemFixture } from "../../data/__tests__/docs-ecosystem.js";
import { buildDocsSnapshot, directoryReader } from "../../data/docs-snapshot-build.js";

const ENTRIES: Readonly<Record<string, unknown>> = {
  "annotation-catalog": {
    catalogFormat: 1,
    sdkVersion: "0.13.3",
    annotationCount: 1,
    packages: [{ name: "eu.exeris.sdk.annotation", purpose: "Core annotations", description: "Root package." }],
    annotations: [
      {
        name: "ExerisDomain",
        qualifiedName: "eu.exeris.sdk.annotation.ExerisDomain",
        package: "eu.exeris.sdk.annotation",
        nested: false,
        targets: ["TYPE"],
        memberValueOnly: false,
        retention: "SOURCE",
        purpose: "Marks an entity-first domain aggregate",
        attributes: [],
      },
    ],
  },
  "ast-schema": {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://exeris.eu/schema/sdk/ast/fixture.json",
    title: "Exeris SDK AST",
    schemaFormat: 1,
    sdkVersion: "0.13.3",
    astSchemaVersion: "0.13.3",
    definitionCount: 1,
    "x-exeris-reader-requirements": [{ id: "FIXTURE", statement: "A stand-in requirement" }],
    $defs: { DomainMetadata: { type: "object", description: "Root metadata record" } },
  },
};

/** Write a package `data/` directory that lights docs-* and sdk-*, and the ecosystem it was built from. */
export async function writeHostedData(work: string): Promise<{ dataRoot: string; ecosystem: string }> {
  const dataRoot = join(work, "data");
  const ecosystem = join(work, "ecosystem");
  mkdirSync(dataRoot, { recursive: true });
  writeDocsEcosystemFixture(ecosystem);
  await buildDocsSnapshot(directoryReader(ecosystem), dataRoot, new Date("2026-09-30T00:00:00Z"));

  const entries = Object.entries(ENTRIES).map(([id, value]) => {
    const text = JSON.stringify(value);
    writeFileSync(join(dataRoot, `${id}.json`), text);
    return {
      id,
      path: `${id}.json`,
      sha256: createHash("sha256").update(text).digest("hex"),
      bytes: Buffer.byteLength(text),
      sourceArtifact: "eu.exeris:fixture:0.13.3",
    };
  });
  writeFileSync(
    join(dataRoot, "manifest.json"),
    JSON.stringify({ schemaVersion: 1, generatedAt: "2026-09-30T00:00:00Z", bridgeVersion: "0.0.0", entries }),
  );
  return { dataRoot, ecosystem };
}
