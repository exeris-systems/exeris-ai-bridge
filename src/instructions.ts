import type { BridgeConfig } from "./config/env.js";
import { loadBundle, isSdkAvailable, type BundleState } from "./data/bundle.js";

const HOSTED_NOTE = `
This is the hosted server. It answers docs-*, sdk-* and bridge-* from content
bundled at release, and has no access to the user's machine: build-*, caps-*,
lsp-* and kernel-* need the bridge running locally (\`npx -y @exeris/ai-bridge\`).
`;

/**
 * What the client hands the model at connect time, before it has called
 * anything.
 *
 * This exists because of an observed failure, not as decoration: an agent whose
 * training is overwhelmingly Spring/JPA will design a Spring application on an
 * Exeris codebase unless something corrects it *first*. A tool cannot do that
 * — the agent has to already suspect it needs one to call it — and by then the
 * shape of the answer is usually decided.
 *
 * So this deliberately stays a ROUTE, not a cheat sheet. Everything below is
 * either a property of this server (which cannot go stale here) or a pointer at
 * the tool that answers authoritatively. Framework facts belong in the docs the
 * tools serve; copied here they would be a second, unversioned copy that drifts
 * and that nothing tests.
 */
export function buildInstructions(config: BridgeConfig, bundle: BundleState = loadBundle()): string {
  const sdkState = isSdkAvailable(bundle) ? "available" : "unavailable";
  const families = [
    `docs=${config.docs.state}`,
    `lsp=${config.lsp.state}`,
    `kernel=${config.kernel.state}`,
    `build=${config.project.state}`,
    `caps=${config.project.state}`,
    `sdk=${sdkState}`,
  ].join(" ");
  return `exeris-ai-bridge publishes the Exeris ecosystem to you as read-only tools. Every
tool is a read. Nothing here writes a file, edits a project, or changes kernel
state — when a change is decided, you make it with your own tools.

Before writing Exeris code, correct one default: Exeris is not Spring. The kernel
is Spring-free as an architectural invariant (ADR-006), and there is no Spring
application context, no dependency-injection container, and no JPA or Hibernate
anywhere in the kernel, SDK or build tooling. Applications are declared with
\`@ExerisDomain\` and the SDK annotation set, and the build generates the runtime
artefacts from that declaration — handlers, repositories, SQL migrations, clients.
Two failure modes follow, and both are common:
  - transferring a Spring/Jakarta/Hibernate idiom by analogy. It will look
    plausible and be wrong. Check it with \`docs-search\` or \`docs-get_adr\` first.
  - hand-writing something the build already generates (schema DDL is the usual
    one). Check what is generated before writing it by hand.

Tool names are \`family-tool\`:
  docs-*    ADR registry, high-level architecture, whitepaper, per-repo docs
  sdk-*     the \`@ExerisDomain\` authoring contract — annotation catalog, attribute
            contracts, scoping rules, deprecations, AST schema; use \`sdk-describe_annotation\`
            for attribute contracts, \`sdk-get_scoping_rules\` for @Field vs @Validation
            scoping rules, and \`sdk-list_deprecations\` for replacement guidance
  lsp-*     the \`@ExerisDomain\` source model — domains, fields, relations, actions,
            and in-memory mutation preview (\`lsp-preview_mutation\`)
  kernel-*  read-only introspection of a RUNNING kernel (providers, bootstrap
            DAG, subsystem detail, resolved JVM ergonomics)
  build-*   what YOUR OWN project's last build emitted — the DomainMetadata AST
            the code generators consume, plus the generated tree itself and who
            owns it. Codegen already emits the schema, handlers, services,
            repositories and OpenAPI for an entity; ask \`build-explain_artefacts\`
            before hand-writing any of them, and \`build-get_detach_state\` before
            editing a generated file, or the next build silently discards it.
            \`build-explain_diagnostic\` decodes an error the build printed, and
            \`build-get_starter\` returns the pom.xml / package.json for a NEW
            application — ask it before hand-writing either.
            \`build-preview_generation\` runs the project's pinned generator over
            the emitted metadata and returns what it would write, diffed against
            the committed tree, without writing to the project.
            \`build-validate_brief\` checks the project's discovery briefs
            (docs/briefs/<area>.brief.yaml) against the brief schema and says
            whether each is ready; it is local only and writes nothing
  caps-*    the capability composition of YOUR OWN project, from the
            cap-manifest.json produced at build time — modules, provided services, init order, stamp
  bridge-*  this server itself; never unavailable

Resolved for this session: ${families}.
${config.hosted === true ? HOSTED_NOTE : ""}
A family whose dependency did not resolve still answers: every call returns
\`{"error": "family_unavailable"}\` with a reason and a remedy. That is an answer to
relay, not a transport fault to retry. \`bridge-health\` reports the whole picture.
`;
}
