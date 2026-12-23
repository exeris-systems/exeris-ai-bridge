---
title: "ADR-025: AI Agent Bridge — MCP Server for Ecosystem Introspection"
type: adr
visibility: public
owning-repo: exeris-ai-bridge
status: active
slug: adr/ADR-025
---

# ADR-025: AI Agent Bridge — MCP Server for Ecosystem Introspection

| Attribute       | Value                                                                                                                  |
|:----------------|:-----------------------------------------------------------------------------------------------------------------------|
| **Status**      | **ACCEPTED** (2026-05-15)                                                                                              |
| **Deciders**    | Arkadiusz Przychocki                                                                                                   |
| **Date**        | 2026-05-15                                                                                                             |
| **Scope**       | cross-repo                                                                                                             |
| **Owning Repo** | `exeris-ai-bridge`                                                                                                     |
| **Driven By**   | Recurrent demand for AI-agent assistance across the ecosystem; need to expose Studio/LSP, docs registry, and kernel introspection through a single, agent-native surface |
| **Compliance**  | [ADR-020](https://github.com/exeris-systems/exeris-docs/blob/main/adr/ADR-020-open-core-documentation-mirror-policy.md) (visibility), [ADR-006](https://github.com/exeris-systems/exeris-docs/blob/main/adr/ADR-006-spring-free-kernel-boundary.md) (The Wall) |

## Context and Problem Statement

The Exeris ecosystem already exposes rich semantic surfaces to humans: the LSP server in `exeris-platform`, the ADR registry and high-level architecture in `exeris-docs`, and the kernel SPI/Core/Community contracts in `exeris-kernel`. AI agents (Claude Code, Cursor, Copilot Workspace, and others) operating against this codebase today must rediscover all of this surface by reading files, grepping conventions, and re-deriving rules that are already formally stated.

This is a measurable cost: every agent session re-pays the same context-discovery overhead before doing useful work, and worse, agents routinely violate ecosystem-wide rules (The Wall, three-tier architecture, ADR numbering discipline) because those rules live in markdown that the agent loads lazily, not in a queryable interface. The kernel's `@ExerisDomain` source model and the LSP's compile-time index are both *already* structured — they are simply not addressable by agent tooling.

The Model Context Protocol (MCP) is the emerging standard for exposing tools and resources to AI agents in a vendor-neutral way. An MCP server living in the Exeris monorepo neighborhood could publish three classes of surface — Studio/LSP bridge, docs/ADR registry, kernel introspection — through a single agent-native protocol, replacing today's "grep and pray" with a queryable contract.

**This ADR answers: where does that surface live, and what is its mission scope?**

## 🏁 The Decision

**Create a new public sibling repository `exeris-ai-bridge` whose mission is to expose Exeris ecosystem surfaces (Studio/LSP, docs/ADR registry, kernel introspection) to AI agents via the Model Context Protocol, with room to host adjacent AI-integration artefacts (Claude Skills, agent SDK adapters) as they emerge.**

The repo is deliberately named *bridge*, not *mcp*: MCP is the first protocol surface, not the mission. Future integrations (e.g. agent-SDK adapters, Claude Skills bundles consumed by the ecosystem, future protocols) live in this same repo when they share the same fundamental responsibility: bridging Exeris semantic surfaces to AI agents.

### Concrete obligations

1. **Repository and layout.** `~/exeris-systems/exeris-ai-bridge/` — public, Apache 2.0, top-level sibling to `exeris-kernel`, `exeris-sdk`, `exeris-tooling`. TypeScript + Node 20+ as the implementation stack (rationale below). *(The minimum runtime is Node 22.12 — see the 2026-12-23 amendment "Node 22.12 Is the Minimum Runtime" below.)* Module layout: `src/tools/lsp/`, `src/tools/docs/`, `src/tools/kernel/` for the three initial tool families; `src/server.ts` for the MCP server entry; `src/transport/` for stdio and SSE transports. *(The HTTP transport is Streamable HTTP, not SSE — see the 2026-09-30 amendment "The Hosted Transport Is Streamable HTTP, and the Public Endpoint Serves Public Content Only" below.)*
2. **Three initial tool families.**
   - `lsp:*` — query Studio/LSP for `@ExerisDomain` types, action signatures, codegen artefacts. Talks to `exeris-platform-lsp` over JSON-RPC (LSP-native transport, no new wire format). *(The concrete method names + payload shapes are pinned by the 2026-06-24 amendment "`lsp:*` Binds to the Read-Only `exeris/*` LSP Slice" below: methods are `exeris/domains` / `exeris/domainDescribe` / `exeris/actions`, read-only.)*
   - `docs:*` — search the ADR registry, fetch ADR-NNN content, fetch HLA / whitepaper / template by name. Reads `exeris-docs/` filesystem; no network dependency. *(Without a checkout it reads a bundled registry snapshot instead — see the 2026-09-30 amendment "`docs:*` Serves a Bundled Registry Snapshot When No Checkout Is Present" below.)*
   - `kernel:*` — introspect provider registry, subsystem DAG, per-subsystem detail, JVM/runtime ergonomics. MUST NOT embed kernel; MUST query a running kernel via a *read-only diagnostic SPI* (`KernelDiagnostics`) in `exeris-kernel-spi`. Talks via a thin JSON-over-stdio adapter spawned by the agent (no Spring, no servlet, no IoC — see Wall obligation below). *(The original wording listed "capability composition (per ADR-024)" here — **superseded by the 2026-06-17 amendment "`kernel:*` Is Cap-Blind" below**. ADR-024's 2026-06-17 "Validation Stamp Lifecycle" amendment makes the open kernel cap-blind, so capability composition is NOT a `kernel:*` surface; it is a tooling/platform concern. The provider-registry / subsystem-DAG clauses stand.)*
3. **Stack: TypeScript.** Rationale: (a) `@modelcontextprotocol/sdk` is most mature in TS *(the package is `@modelcontextprotocol/server` — see the 2026-12-23 amendment "The Bridge Runs on the 2.x MCP SDK" below)*; (b) LSP bridge is naturally JSON-RPC in Node; (c) docs surface is filesystem-bound markdown — no Java needed; (d) kernel introspection crosses a process boundary by design (see The Wall obligation below), so language uniformity with the kernel is not a benefit. The kernel stays Java; the bridge stays TS; the boundary between them is JSON-over-stdio.
4. **The Wall is preserved (ADR-006).** `exeris-ai-bridge` is NOT on the kernel classpath. It is NOT a kernel provider. It is an external agent-facing tool that *queries* the kernel through a process boundary. The diagnostic SPI surface it consumes lives in `exeris-kernel-spi` and is read-only — `KernelDiagnostics` is a new SPI but it does not let the agent mutate kernel state. Provider implementations of that SPI ship in Community.
5. **Not a capability (ADR-023, ADR-024).** `exeris-ai-bridge` is not a Tier 2 `exeris-caps-*` repository. It does not declare `@Provides` / `@Requires`. It does not enter a composition. It is a developer-facing tool, structurally closer to `exeris-tooling` than to a capability.
6. **License.** Apache 2.0 — consistent with `exeris-kernel`, `exeris-sdk`, `exeris-tooling`. Agent tooling should be maximally permissive to encourage adoption by third-party agents and IDE plugins; commercial protection of the ecosystem is enforced at the capability and SKU layer per ADR-023, not at the agent-bridge layer.
7. **Cross-repo link stubs.** Per ADR-020 §2, `exeris-kernel/docs/adr/ADR-025.link.md` and `exeris-platform/docs/adr/ADR-025.link.md` are mandatory. `exeris-ai-bridge/docs/adr/` holds the authoritative copy of this file.
8. **Sub-repo map update.** `~/exeris-systems/CLAUDE.md` sub-repo map gains a row for `exeris-ai-bridge` with stack `TypeScript / Node 20+, npm` and `Has CLAUDE.md? ✅`. The routing section gains a `AI-agent integration, MCP, agent tooling → exeris-ai-bridge/` entry. *(The minimum runtime is Node 22.12 — see the 2026-12-23 amendment "Node 22.12 Is the Minimum Runtime" below.)*

## Consequences

### ✅ Positive Outcomes

- **[+] Agents pay context cost once.** Instead of every session re-deriving ADR rules, three-tier architecture, and codegen pipeline by grepping markdown, the agent calls `docs:get_adr 024` or `kernel:get_bootstrap_dag` and gets the structured answer.
- **[+] Single MCP endpoint for the ecosystem.** External agent users (customers building on Exeris, internal contributors, IDE extensions) point at one MCP server instead of integrating three separate surfaces ad hoc.
- **[+] LSP investment compounds.** The `exeris-platform-lsp` semantic index — already built for Studio — gets a second consumer (agents) without re-implementation.
- **[+] Wall stays intact.** Because the bridge is a separate repo and a separate process, there is zero risk of the AI surface accidentally importing into the kernel classpath. The boundary is enforced by language and process, not just by package convention.
- **[+] Open-core narrative gets stronger.** A public, Apache 2.0 MCP server for the kernel is a marketing artefact: prospective adopters can demo "tell Claude about my Exeris setup" before they buy commercial capabilities.

### ⚠️ Trade-offs

- **[-] Twentieth sibling repo.** Repo count grows from ~19 to 20 active siblings. The routing CLAUDE.md and HLA must add this repo; sub-repo discovery cost rises marginally for new contributors. Acceptable — naming and the new routing row mitigate.
- **[-] Cross-process kernel introspection is more work than in-process.** A `KernelDiagnostics` SPI plus a JSON-over-stdio adapter is more wiring than just adding a Java library would have been. We accept this cost because the alternative (linking the agent bridge into the kernel JVM) violates The Wall and ties agent-tooling cadence to kernel release cadence.
- **[-] New JS toolchain in the ecosystem.** `exeris-tooling/exeris-codegen-ts` already uses Node, so this is not net-new, but the agent bridge is the first repo whose *primary* artefact is published to npm. We will need npm publishing credentials in CI and an `@exeris/ai-bridge` package scope.
- **[-] Read-only diagnostic SPI is non-trivial to design.** Exposing provider registry and subsystem state without leaking implementation detail is its own contract design problem. This ADR commits to *creating* `KernelDiagnostics`, not to its full shape; that shape will be designed in a follow-up RFC inside `exeris-kernel/docs/rfc/` before any provider implementation ships.

### 📋 What is NOT in scope

- **Authoring agent-facing prompts, skills, or persona configurations.** Skill bundles (e.g. `exeris-architect-guardrails`) currently live next to the code they review (`exeris-kernel/.claude/skills/`) and SHOULD stay there. The bridge exposes *data*; agents bring their own *behavior*. *(Narrowed by the 2026-10-27 amendment "Stateless Prompt Templates, `build-validate_brief` and the Brief Schema" below: the bridge may ship stateless MCP prompt templates. Skill bundles and persona configurations stay out of scope.)*
- **Replacing Studio.** Studio (`exeris-platform`) is a human-facing IDE/UX. The bridge is an agent-facing protocol. They consume the same LSP index but serve different surfaces.
- **Embedding LLMs.** `exeris-ai-bridge` does NOT call out to any model provider. It is the *server* side of MCP — the agent (Claude, Cursor, etc.) is the client and the LLM lives there. No model API keys live in this repo.
- **A capability or SKU.** This repo is not part of the Tier 1 substrate, the Tier 2 capability ecosystem, or the Tier 3 SKU layer (per HLA §§2.2, 3, 4). It is developer-facing tooling.
- **Enterprise-private surface.** This first cut is fully public. An enterprise-private extension (e.g. exposing crash-decoder diagnostics from `exeris-enterprise-observability`) is conceivable but explicitly deferred — when needed, it ships as a separate `exeris-ai-bridge-enterprise` repo per the ADR-020 / ADR-018 split pattern, NOT as a private overlay in this public repo.

## `kernel:*` Is Cap-Blind — Capability Composition Is a Tooling/Platform Surface (2026-06-17 amendment)

The body of this ADR assigned **capability composition** introspection to the `kernel:*` tool family: obligation 2's `kernel:*` bullet ("introspect provider registry, subsystem DAG, capability composition (per ADR-024)"), the `kernel:list_capabilities` example in Consequences, and the ADR-024 cross-reference all located the composition graph behind a `KernelDiagnostics`-sourced kernel tool. ADR-024's 2026-06-17 "Validation Stamp Lifecycle" amendment makes that placement wrong; this amendment realigns the bridge to it.

### Why the kernel cannot be the source

ADR-024 (revised obligation 9) makes the open kernel **cap-blind**: "No kernel package gains a stamp check, a manifest reader, or any capability/composition type." Capability composition is a **build-time** artefact — `exeris-tooling` resolves the `@Provides`/`@Requires` DAG and emits `cap-manifest.json` + validation stamp + content binding; the `exeris-platform` composition runtime asserts it at SKU startup. By the time a kernel is running, the composition is already resolved and **erased** into providers and bootstrap subsystems; the kernel models neither caps nor compositions.

A kernel-sourced `list_capabilities` therefore cannot return real composition data — it can only re-project the kernel's own subsystems as pseudo-capabilities. (At the time of this amendment the shipped `KernelDiagnostics.listCapabilities()` does exactly that: each bootstrap subsystem becomes a `CapabilityDescriptor` whose sole `@Provides` is its own name — the same data `getBootstrapDag()` returns, wearing capability vocabulary.) That is a Tier-2 concept leaking into a Tier-1 surface and a false promise to agents; the Wall (ADR-006) and ADR-024's cap-blind kernel both forbid it.

### The Decision

1. **`kernel:*` is corrected to read-only *runtime* introspection only** — provider registry, bootstrap/subsystem DAG, per-subsystem detail, and JVM/runtime ergonomics: all genuine Tier-1 kernel state exposed by `KernelDiagnostics`. The family does **not** surface capability composition.
2. **`kernel:list_capabilities` is removed** from the tool surface and the ROADMAP. The remaining `kernel:*` tools are `kernel:list_providers`, `kernel:get_bootstrap_dag`, and `kernel:describe_subsystem` (plus runtime ergonomics if/when surfaced).
3. **The kernel-side removal of `KernelDiagnostics.listCapabilities()` / `CompositionSnapshot` / `CapabilityDescriptor` is an ADR-033 concern** owned by `exeris-kernel`. This amendment records the bridge-side correction and the dependency; the ADR-033 revision is handled in that repo.
4. **Capability-composition introspection, if the bridge ever exposes it, sources from the build-time composition artefacts** (`exeris-tooling` `cap-manifest.json` + signed composition manifest) and/or the `exeris-platform` composition runtime — **never** the kernel. It is **deferred**: no `exeris-caps-*` repository exists yet (ADR-024 targets the first cap in H1 2027). When it lands it requires its **own** ADR-025 amendment naming the family and pinning its source; it must not be bolted onto `kernel:*` and must not be created unilaterally (per this repo's tool-family discipline and CLAUDE.md).

### Cross-references for this amendment

- ADR-024 (Capability Composition Model — 2026-06-17 "Validation Stamp Lifecycle" amendment, revised obligation 9) — the cap-blind-kernel decision this amendment aligns to.
- ADR-006 (The Wall) — Tier 1 stays blind to Tier 2 abstractions.
- ADR-033 (`KernelDiagnostics` SPI, owned by `exeris-kernel`) — the SPI whose `listCapabilities()` method is removed in lockstep; tracked in that repo.

## `lsp:*` Binds to the Read-Only `exeris/*` LSP Slice (2026-06-24 amendment)

Obligation 2's `lsp:*` bullet committed the family to "query Studio/LSP … over JSON-RPC (LSP-native transport, no new wire format)" but did not pin the method names or payload shapes — at acceptance `exeris-platform-lsp` was a skeleton. The companion read-only slice has now landed (`exeris-platform`, `feat/lsp-readonly-slice`), so this amendment pins the contract the bridge consumes.

### The Decision

1. **Method namespace is `exeris/*`, not `workspace/exeris*`.** The three custom requests are `exeris/domains`, `exeris/domainDescribe` (params `{ qualifiedName }`), and `exeris/actions`. They map onto the bridge tools `lsp:list_domains`, `lsp:describe_domain`, and `lsp:list_actions` respectively. (The earlier `workspace/exeris*` working names from ROADMAP 0.3.0 are superseded.)
2. **The wire shapes are fixed and validated bridge-side.** `exeris/domains` → `DomainSummary[]` (`qualifiedName`, `simpleName`, `packageName`, `sourcePath`); `exeris/domainDescribe` → `DomainDescription` (the summary fields plus `fields[]` of `{ name, type, required }`, `actions[]` of `{ name, httpMethod, resultType, params[] }`, and `artefacts[]` — generated surfaces such as `rest` / `graphql` / `realtime` / `eventSourced` / `saga` / `events` / `internalClient`); `exeris/actions` → `ActionSummary[]` (`owningDomain`, `name`, `httpMethod`, `resultType`, `params[]`). The bridge validates each result against these shapes (`src/tools/lsp/shapes.ts`) and re-emits only the contract fields, so a version-skewed server surfaces a clear shape error instead of leaking drift to the agent. *(`DomainDescription` also carries an optional `relationships[]` — see the 2026-10-06 amendment "`exeris/domainDescribe` Carries an Optional `relationships[]` Facet" below — and an optional `sourceDigest`, the token `exeris/previewMutation` is judged against — see the 2026-10-07 amendment.)*
3. **The slice is read-only — by design and by construction.** Per the platform method-surface contract the `exeris/*` namespace also reserves a write-back method (`exeris/applyMutation`); the bridge **does not** consume it and MUST NOT. This is the `lsp:*` analogue of hard constraint 3 (no mutation of kernel state): the bridge is a read-only introspection surface across **all** families, not only `kernel:*`.

### Cross-references for this amendment

- ADR-006 (The Wall) — the bridge proxies the LSP over a process boundary; no Java interop.
- `exeris-platform/exeris-platform-lsp/` (`feat/lsp-readonly-slice`) — the companion that defines `ExerisProtocolExtensions` + `ProtocolProjections`; the authoritative source of these wire shapes.

## `kernel:*` Binds to the `KernelDiagnostics` NDJSON Contract (2026-06-25 amendment)

Obligation 2's `kernel:*` bullet committed the family to "query a running kernel via a read-only diagnostic SPI (`KernelDiagnostics`) … via a thin JSON-over-stdio adapter" but, at acceptance, the SPI and CLI were not yet shipped. They have now landed (`exeris-kernel` v0.9.0, ADR-033), so this amendment pins the contract the bridge consumes — the `kernel:*` analogue of the `lsp:*` binding amendment above.

### The Decision

1. **Transport is NDJSON over stdio to a child `exeris-kernel-diagnostics-cli`.** One JSON request line in, one response line out, in receipt order, with **no id field** — the protocol is stateless and the bridge correlates responses **FIFO** (`src/transport/kernel-adapter.ts`, framing in `src/transport/ndjson-framing.ts`). Launch spec is `EXERIS_KERNEL_COMMAND` (operator-supplied, never agent-supplied; the path-sandbox does not apply, exactly as for `EXERIS_LSP_COMMAND`).
2. **The three methods are `listProviders`, `getBootstrapDag`, and `describeSubsystem`** (params `{ name }`), mapping onto `kernel:list_providers`, `kernel:get_bootstrap_dag`, and `kernel:describe_subsystem`. The wire shapes are fixed and validated bridge-side (`src/tools/kernel/shapes.ts`, mirrored 1:1 from `eu.exeris.kernel.spi.diagnostics.*`, `schemaVersion` "1.0"): `ProvidersSnapshot` (`providers[]` of `{ providerName, spiType, priority, displayName }`, `displayName` nullable), `BootstrapDagSnapshot` (`nodes[]` of `{ name, phase, dependsOn[], running, optional }`), `SubsystemSnapshot` (`requestedName`, nullable `subsystem`). A version-skewed CLI surfaces a clear shape error, not drift. The CLI also exposes `getJvmErgonomics`; the bridge does **not** surface it yet — adding a `kernel:*` runtime-ergonomics tool is a future scoped change, not a contract gap.
3. **Read-only and cap-blind — by design and by construction.** The SPI is read-only and the bridge sends no mutating request (hard constraint 3). `listProviders` enumerates one Community provider per SPI domain; it is **not** a capability-composition surface, consistent with the 2026-06-17 "`kernel:*` Is Cap-Blind" amendment. No `kernel:list_capabilities`.

### Cross-references for this amendment

- ADR-006 (The Wall) — the bridge reaches the kernel only through a child process over NDJSON; no Java interop, no embedded kernel.
- ADR-033 / `exeris-kernel` (v0.9.0) — `KernelDiagnostics` SPI + Community provider + `exeris-kernel-diagnostics-cli`; the authoritative source of these snapshot shapes and the `schemaVersion` "1.0" stability contract.
- The 2026-06-17 "`kernel:*` Is Cap-Blind" amendment above — the cap-blind stance this binding upholds.

## Two Personas — The Bridge Serves Application Developers, Not Only Ecosystem Contributors (2026-08-16 amendment)

The body of this ADR scopes the mission as "**ecosystem** introspection": obligation 2's three families are each sourced from an ecosystem-internal artefact — `docs:*` from the ADR registry of Exeris' own decisions, `lsp:*` from the Studio index, `kernel:*` from a running kernel. That framing was right for the first four milestones and is incomplete for the next four. This amendment names the second audience the bridge was always going to need, and authorises the surfaces that serve it.

### The gap, as evidenced

The bridge has one implicit user: someone working **on** Exeris, with all sibling repositories checked out. The developer building a product **on** Exeris — the commercial adopter — is served by nothing. Three pieces of evidence, none of them a matter of taste:

1. **Configuration makes the second persona impossible, not merely inconvenient.** `loadConfig()` resolves `EXERIS_DOCS_ROOT ?? ../exeris-docs` through a fail-fast existence check and derives `ecosystemRoot = dirname(docsRoot)`, from which the default LSP and kernel-CLI launch specs are built as `mvn -f <ecosystemRoot>/…/pom.xml exec:java`. An application developer has a Maven dependency on `eu.exeris:*` and their own sources — no such tree. **The server does not boot.**
2. **The planned prompt surface was entirely single-persona.** ROADMAP 0.5.0 listed `review-three-tier-violations`, `draft-adr`, `route-this-task`, `wall-audit`. Four contributor workflows; zero entity-authoring workflows.
3. **The authoring surfaces exist upstream and are unreachable.** `exeris-sdk` publishes 49 annotations (33 root, 10 `system`, 4 `capability`, 2 `security`) whose canonical `@Field` / `@Validation` scoping is stated in two `package-info.java` files; `exeris-tooling` emits `DomainMetadata`, `cap-manifest.json`, and processor diagnostics; `MutationOp` defines nine entity-authoring operations with `SourceDigest` / `BaselineTrust` concurrency, applied idempotently by `exeris/applyMutation`. An agent helping an application developer today rediscovers all of it by grep — precisely the cost this ADR's Context section was written to eliminate, re-incurred one layer up.

### The Decision

1. **Two named personas, co-equal through 1.0.** **P1 — ecosystem contributor** (works on Exeris; has the sibling checkout; served by `docs:*` / `kernel:*` / `lsp:*`). **P2 — application developer** (builds on Exeris; has no ecosystem checkout; served by the families below). The mission sentence in The Decision above is read accordingly: the bridge exposes Exeris **semantic** surfaces to agents — ecosystem introspection is the first class of those surfaces, not the whole set.

2. **Zero-checkout is a first-class operating mode.** The bridge MUST boot and serve on a machine with no ecosystem repository present. Concretely: a missing root disables its family with a structured error rather than throwing out of config load; `ecosystemRoot` becomes optional rather than load-bearing; the P2 reference corpus (annotation catalog, AST schema, authoring guides) ships inside the npm package, generated at release time from released upstream artifacts; and the LSP and diagnostics-CLI children become launchable from published artifacts, not only from a source tree. Contributor mode remains, selected by `EXERIS_BRIDGE_MODE`.

3. **Three new tool families are authorised, with sources pinned.**
   - **`sdk:*`** — annotation catalog, attribute contracts, `@Field`/`@Validation` canonical scoping, deprecation pipeline, AST/JSON-Schema shapes. Source: **released `exeris-sdk` artifacts**, vendored into the package at release. Read-only.
   - **`build:*`** — the user's own project: emitted `DomainMetadata`, which artefacts codegen will produce, L1/L2 detach state, decoded processor diagnostics. Source: **the user's project filesystem**, under a pinned project root with the same sandbox discipline as `docs:*`. Read-only.
   - **`caps:*`** — `cap-manifest.json` (schema v2) and its `CompositionStamp`. Source: **build-time artefacts emitted by `exeris-tooling`**. Read-only, and it reads manifests only — it does **not** re-resolve the `@Requires`→`@Provides` DAG, which is tooling's job.

   **`caps:*` is the family the 2026-06-17 amendment pre-authorised.** That amendment permitted a future composition surface on two conditions: that it source from build-time artefacts and/or the platform composition runtime and **never** from the kernel, and that it arrive through "its own ADR-025 amendment naming the family and pinning its source". This clause is that amendment. `kernel:*` remains cap-blind; there is still no `kernel:list_capabilities`.

4. **The cross-family read-only invariant stands. The bridge previews; it does not write.** The 2026-06-24 amendment established that the bridge is read-only across *all* families and MUST NOT consume `exeris/applyMutation`. That holds unchanged. To make canonical edits reachable without breaching it, the bridge consumes a **new, read-only** `exeris/previewMutation`: a `MutationOp` is applied **in memory** platform-side and the resulting diff plus `MutationResult` is returned; **nothing is written to disk by anyone but the agent's own file tools.** No tool handler may write into the user's project — enforced by test, not by review. Direct write-back (`lsp:apply_mutation`) is deliberately **deferred**: it would redefine this invariant and therefore requires a further amendment, taken with usage evidence from the preview cut in hand rather than in advance.

5. **Sequencing: the P2 track lands before 1.0, ahead of hosting and observability.** 1.0 GA freezes the tool surface. Freezing a surface that serves only P1 would push the commercial adopter's families past the freeze, where a namespace never designed for them must absorb them additively — or force a 2.0. The ROADMAP renumbers accordingly (P2 track at 0.5.0–0.8.0; resources/prompts, SSE, observability, security, polish shift to 0.9.0–0.13.0).

6. **Cross-repo obligations.** Each is a companion ask in the owning repo, tracked in the ROADMAP's cross-repo table: **`exeris-platform`** — artifact-launchable LSP and `exeris/previewMutation`; **`exeris-kernel`** — artifact-launchable diagnostics CLI; **`exeris-sdk`** — `annotation-catalog.json` plus a published AST JSON Schema, generated by the reflection mechanism `AnnotationContractTest` already uses; **`exeris-tooling`** — stable diagnostic IDs in `ExerisDomainProcessor`, which emits free text today.

   > **Editorial note (2026-09-02).** This item originally pinned a milestone number to each ask. The numbers are removed rather than corrected. This document outranks `ROADMAP.md`, `README.md` and `CLAUDE.md` under the repo's documentation-precedence rule, so scheduling data held here makes every reordering an amendment to the founding decision — and when the milestones were reordered on 2026-09-02 (`build:*`/`caps:*` to 0.6.0, `sdk:*` to 0.7.0, after the `sdk:*` content source was answered upstream), the highest-precedence source was the one left contradicting everything below it. The obligations themselves are unchanged; **which** milestone consumes each is the ROADMAP's to say, and this item already delegated the tracking there.

### What this amendment does NOT change

- **The Wall (obligation 4).** Every new family is filesystem-bound or crosses the existing process boundary. No Java interop, no kernel classpath, no embedded kernel.
- **No model API calls** (§"What is NOT in scope" → "Embedding LLMs"; CLAUDE.md hard constraint 2). Unchanged.
- **Not a capability (obligation 5).** `caps:*` *reads about* capabilities; it does not make the bridge one. No `@Provides` / `@Requires`, no composition membership.
- **Cap-blind kernel.** `kernel:*` gains nothing here. Composition data comes from build-time artefacts exclusively.
- **License (obligation 6).** Apache 2.0.

### Cross-references for this amendment

- The 2026-06-17 "`kernel:*` Is Cap-Blind" amendment above — whose deferred-composition clause this amendment satisfies for `caps:*`.
- The 2026-06-24 "`lsp:*` Binds to the Read-Only `exeris/*` LSP Slice" amendment above — whose read-only invariant the preview-not-write stance upholds.
- ADR-024 (Capability Composition Model) — composition is a build-time artefact; `caps:*` reads its output and re-derives nothing.
- ADR-003 (Entity-First Development Strategy, `exeris-sdk`) — the premise the `sdk:*` and `build:*` families serve: the annotated Java class is the single source of truth, so agent assistance belongs at the annotation and codegen layer.

## `bridge:*` — The Self-Diagnostic Family, Frozen at Two Tools (2026-08-26 amendment)

Obligation 2 names three families, all of which report on **Exeris**. Nothing in this ADR authorised a family that reports on the **bridge itself**, and CLAUDE.md requires an amendment before a family exists. The 1.0 tool-surface freeze list already assumes `bridge:*` (2 tools) and the ROADMAP already schedules it; this amendment is the missing authorisation, taken as the family lands rather than after.

### Why it is needed now rather than at the milestone it was then scheduled for

The zero-checkout mode introduced by the "Two Personas" amendment above multiplies the ways a family can be dark: no checkout at all, a checkout the operator pointed at wrongly, a pinned mode that contradicts what resolved, a launch spec that resolved but whose child then died. Config resolution now computes a `reason` and a `remedy` for each of those, and before this family that work was reachable only by calling a tool and reading its failure. Shipping the diagnostic surface after the thing it diagnoses is backwards, which is why the ROADMAP pulled it forward from 0.7.0 to 0.5.0.

### The Decision

1. **`bridge:*` reports on the bridge, never on Exeris.** Its source is this server's own boot-time state: the resolved persona mode, per-family availability, and the state of the child processes the other families own. It reads no ecosystem content and no user-project content, so it does not overlap any other family's scope. **Frozen at two tools** — `bridge:version` and `bridge:health` — matching the 1.0 freeze list. A third needs a further amendment.

2. **It is the one family that is never environment-gated.** Every other family is masked by config resolution; `bridge:*` has no external dependency to resolve, which is exactly what makes it useful — it is the surface that explains the others when they fail. It is therefore deliberately excluded from the `ToolFamily` union the availability guard ranges over, so "gate `bridge:*`" is not expressible rather than merely discouraged, and a test asserts it stays live on a config where every other family is dark.

3. **Zero spawns, by construction.** Both handlers read config resolved at boot plus non-spawning `status()` accessors on the two transports. A diagnostic an agent hesitates to call is not a diagnostic, and one that perturbs what it reports is worse than none.

   **`bridge:health` therefore does NOT answer "can this child actually launch?"** An earlier plan for this family carried a `probe` flag that would spawn each child to find out. It is dropped: the family's own tools answer that question by doing the real work and already return a structured transport error when it fails, and the resulting transport state then appears in the next `bridge:health`. A probe flag would duplicate that with lower fidelity, make one tool's cost vary by orders of magnitude with a boolean, and put the diagnostic family in the business of knowing other families' methods. Adding it later remains possible; removing it after the 1.0 freeze would not be.

4. **It reports strictly less than the family tools already do.** The launch command stays off the wire: `bridge:health` reports which ladder rung produced a spec (`source`) and a path-free summary of the last transport failure, but never the command itself, which the transports do embed in the errors they throw. This holds the same line the config `reason` / `remedy` strings hold — operator paths belong on stderr.

### What this amendment does NOT change

- **Read-only.** Both tools are pure reads of in-process state. No mutation, no writes, nothing spawned.
- **The Wall (obligation 4).** `bridge:*` touches no kernel; it reads the Node-side transport handles only.
- **Not a capability (obligation 5), license (obligation 6).** Unchanged.

### Cross-references for this amendment

- The 2026-08-16 "Two Personas" amendment above — whose zero-checkout mode created the failure modes this family exists to explain.
- ROADMAP 0.5.0 (`bridge:health` + `bridge:version`) and 1.0.0 (tool surface frozen, `bridge:*` at 2 tools).
- ROADMAP 0.11.0 (`bridge:health` deepening) — latency history and richer per-family failure detail land there, on top of this cut.

## `docs:*` Serves a Bundled Registry Snapshot When No Checkout Is Present (2026-09-30 amendment)

Obligation 2 sources `docs:*` from the `exeris-docs/` filesystem, and the "Two Personas" amendment serves it to P1 only. On a machine without the checkout the family is dark, so a P2 agent cannot read the decisions that constrain the code it writes — the Wall (ADR-006), the three-tier model, the entity-first premise (ADR-003). Checking out `exeris-docs` alone does not close the gap: the registry links most records to their authoritative copy in a sibling repository, so the registry is readable only with those siblings on disk as well.

### The Decision

1. **A checkout outranks the snapshot.** When `EXERIS_DOCS_ROOT` or the install-neighbour layout resolves a docs root, `docs:*` reads it exactly as before. Only when no docs root resolves does the family serve the bundled snapshot, and `bridge:health` reports which of the two answered, with the snapshot's per-repository commits.

2. **The snapshot is the registry tier, not the documentation trees.** It holds `adr-index.md`, the record each index row links (in `exeris-docs` or a sibling repository), the HLA, the whitepaper and the decision templates. `docs-list_adrs`, `docs-get_adr`, `docs-get_hla`, `docs-get_whitepaper`, `docs-get_template` and `docs-search` answer from it, `docs-search` over the snapshot's files only. The per-repository tools (`docs-list_repos`, `docs-list_repo_docs`, `docs-get_repo_doc`) browse sibling `docs/` trees and stay checkout-only: without a checkout they return the family's structured `reason` + `remedy`. *(Extended by the 2026-10-28 amendment "The Snapshot Carries the Drift-Patterns Policy, and the Preview Does Not Rest on the Generators' Containment" below: the snapshot also holds the drift-patterns policy.)*

3. **Built at release from the default branch, never from a working tree.** `prepack` assembles the snapshot from each source repository's default branch at a recorded commit, and the manifest records repository, commit and `sha256` per file, with the same integrity check the `sdk:*` corpus carries. A working tree is on whatever branch its owner has checked out, so reading one would make the package's content depend on the release machine. Network access happens at build time only; at runtime the family still reads local files and nothing else.

4. **Visibility is enforced at build time, by the same rules as at read time.** Only `public` records from public repositories enter the snapshot. The enterprise and `exeris-business` deny-list that guards the per-repository tools applies to the snapshot's sources as well; an `enterprise-private` record answers as it does today, with no content.

5. **Redistribution requires a licence, and this is a gate on shipping.** The snapshot redistributes text the bridge does not own, inside a package whose code is Apache 2.0. A source repository is vendored only when it carries a licence that permits redistributing its documentation, and the package ships a data notice naming each source and its licence. A record whose repository does not meet that bar is left out of the snapshot and its `docs-get_adr` error names the owning repository and the record's GitHub URL, as the checkout path already does for a sibling that is absent. The registry itself (`exeris-docs`) has to meet the bar for the snapshot to exist at all.

### What this amendment does NOT change

- **The tool surface.** The nine `docs:*` tools keep their names, input schemas and output shapes; the snapshot changes where an answer comes from, not what it looks like.
- **No runtime network dependency (obligation 2).** The bridge does not fetch documentation while serving. A snapshot is as current as the release that built it, and `bridge:health` makes its age visible.
- **Read-only, the Wall (obligation 4), not a capability (obligation 5).** Unchanged.
- **The bridge's own licence (obligation 6).** Apache 2.0 covers the code. Bundled documentation carries its source's licence, stated in the data notice.

### Cross-references for this amendment

- The 2026-08-16 "Two Personas" amendment above — whose zero-checkout mode left `docs:*` dark, and whose bundled `sdk:*` corpus is the mechanism this snapshot reuses.
- ADR-020 (Open-Core Documentation Mirror Policy) — the `public` / `enterprise-private` taxonomy the build-time filter applies.
- ROADMAP 0.9.0 — the milestone that builds the snapshot, and whose resources and prompts read the same content.

## The Hosted Transport Is Streamable HTTP, and the Public Endpoint Serves Public Content Only (2026-09-30 amendment)

Obligation 1 names "stdio and SSE transports". The MCP specification has since replaced its HTTP+SSE transport with Streamable HTTP, keeping HTTP+SSE only as a deprecated fallback for older clients, and its authorization model for HTTP is OAuth 2.1 with the server publishing OAuth 2.0 Protected Resource Metadata. A hosted deployment also changes the auth posture: until now every transport trusted the process that spawned it.

### The Decision

1. **The HTTP transport is Streamable HTTP.** It sits beside stdio and serves the same tool surface. HTTP+SSE is not implemented unless a client that needs it turns up.

2. **The hosted families are `docs:*`, `sdk:*` and `bridge:*`.** `build:*` and `caps:*` read the user's project and `kernel:*` and `lsp:*` spawn processes on the user's machine; a hosted server has neither, so over HTTP those families are unavailable by construction — no project root, no ecosystem root, no launch spec — and report the structured `family_unavailable` error the zero-checkout mode already produces. `tools/list` stays invariant. `docs:*` answers from the registry snapshot of the amendment above.

3. **The public endpoint is unauthenticated and rate-limited.** Every hosted family reads only public content — the snapshot admits `public` records from public repositories, and the `sdk:*` corpus is vendored from released artefacts — so authentication would protect nothing that is not already public. MCP makes authorization optional; the endpoint bounds its cost with a per-client rate limit and a request-size cap instead.

4. **A deployment that serves non-public content authenticates per the MCP authorization specification** — an OAuth 2.1 resource server publishing Protected Resource Metadata and validating that each token was issued for it. A static bearer allowlist is not used: it is a token no spec-conforming client knows how to obtain. No such deployment is scheduled.

### What this amendment does NOT change

- **stdio stays the primary transport** and keeps trusting its spawning process; the project-bound and process-spawning families remain local-only.
- **The tool surface, read-only, the Wall (obligation 4), not a capability (obligation 5), licence (obligation 6).** Unchanged.

### Cross-references for this amendment

- The 2026-09-30 registry-snapshot amendment above — the content the hosted `docs:*` serves.
- The 2026-08-16 "Two Personas" amendment above — whose `family_unavailable` contract the hosted families reuse.
- ROADMAP 0.10.0 — the milestone that builds the transport and the endpoint.

## `build:*` Serves the Application Starter and Previews Generation, Writing Only Into Its Own Temporary Directory (2026-10-04 amendment)

`build:*` reads what the pipeline already emitted into the user's project. Two questions an application developer asks before that state exists are left unanswered: how to start a project at all, and what the generator will emit for the metadata the project has now. `exeris-tooling` 0.9.0 answers the first upstream with three opt-in POM modules — `exeris-app-bom`, `exeris-app-parent`, `exeris-app-starter` — for a backend, a frontend, or both (ADR-091 and its Amendment 1). Today an agent writes that build by hand and guesses at the generator's output, which is the failure `build-explain_artefacts` was introduced to prevent, moved one step earlier.

### The Decision

1. **`build-get_starter` returns the build files for a new application, and writes none.** It takes the variant — backend, frontend, or backend and frontend — and returns the files ADR-091 says a consumer writes: a `pom.xml` parented on `exeris-app-parent` with `exeris-app-starter` as a dependency, the `package.json` entries for the `@exeris/codegen-ts` side, or both, together with what the application still supplies itself (the JDBC driver). The version is the `exeris-app-bom` the bridge vendored at release, which names a tested tooling, kernel and SDK triple. The tool reads bundled data only; it needs no project root, and the agent writes the files with its own tools.

2. **`build-preview_generation` runs the real generator, never a model of it.** It hands the project's emitted metadata (`target/classes/exeris-metadata`) to the released generator as a child process, directs its output into a directory the bridge creates for that call, and returns the files it produced, a unified diff of each against the project's L1 tree (`src/main/generated/java`, or the TypeScript output root), and the diagnostics the run printed. The rule that `build:*` never predicts what the pipeline would emit stands: a prediction would be a second implementation of the generators' internal guards, and running the generator itself is the opposite of that.

3. **The only directory the bridge writes is its own.** The preview's output directory is created under the operating system's temporary directory, is never inside the project root or the ecosystem root, and is removed when the call returns, whether the run succeeded or not. No tool handler writes into the user's project; the 2026-06-24 statement that the bridge is read-only across all families keeps its meaning for every path the user owns.

4. **The generator is the version the project uses, resolved locally.** The Java generator is resolved from the local Maven repository at the version the project pins, the TypeScript generator from the project's installed `@exeris/codegen-ts`. The bridge does not download either at runtime. When none resolves, the tool returns a structured `reason` and `remedy`, as an unavailable family does, rather than falling back to a generator of a different version, whose output would answer for a contract the project does not use.

5. **The preview is bounded.** Each run has a wall-clock timeout and a cap on the size of the output it returns; a run that exceeds either is stopped, its directory removed, and the limit named in the error.

### Risks and assumptions

- **Assumes:** the generator writes only under the output directory it is given. `CodegenMain` (`--output-dir`) and `exeris-gen generate` (`--output`) both write their files, and the manifest of what a run emitted, under that root. Point 3 rests on this as much as on the bridge's own code. *(Replaced by the 2026-10-28 amendment "The Snapshot Carries the Drift-Patterns Policy, and the Preview Does Not Rest on the Generators' Containment" below: the generators confine their writes only for well-formed metadata, and point 3 rests on the bridge's own validation.)*
- **Assumes:** `exeris-tooling` 0.9.0 publishes `exeris-app-bom`, `exeris-app-parent` and `exeris-app-starter` to Maven Central (ADR-091), so the version `build-get_starter` pins resolves for an application developer. A launchable Java generator is not assumed: until `exeris-tooling` publishes one, `build-preview_generation` covers the TypeScript generator and reports the Java side unavailable with that reason. *(Replaced by the 2026-10-28 amendment "The Snapshot Carries the Drift-Patterns Policy, and the Preview Does Not Rest on the Generators' Containment" below: `exeris-codegen-cli` 0.10.0 is the launchable Java generator.)*
- **Reversed by:** a generator run observed writing outside the directory it was given. Points 2 and 3 then no longer hold together, and the preview is withdrawn until the generator can be confined. Also reversed, in favour of a narrower shape, by `exeris-tooling` publishing a mode that returns the generated files without writing them: the bridge then consumes that and creates no directory at all.
- **Risk:** a generator of a different version than the project pins answers for the wrong contract; point 4 refuses rather than falls back, and the agent sees it first, as a structured `reason`.

### What this amendment does NOT change

- **No family is added.** Both tools belong to `build:*`, whose subject is the pipeline seen from the application's side. Like the rest of `build:*`, they are local only: over the hosted transport they report `family_unavailable`.
- **The Wall (obligation 4).** The Java generator runs as a separate process, exactly as the `kernel:*` and `lsp:*` children do; nothing Java is linked into the bridge.
- **Preview, never write.** Applying generated output to the project stays the agent's or the build's step (`mvn exeris:generate`, `exeris-gen generate`). A tool that writes into the project still needs a further amendment.
- **Not a capability (obligation 5), licence (obligation 6).** Unchanged.

### Cross-references for this amendment

- ADR-091 (`exeris-tooling`, Publish an Opt-In Application Starter, and its Amendment 1) — the modules `build-get_starter` returns a build on, and the three variants.
- ADR-078 (`exeris-tooling`) — the generators emit no build file; the starter is data the bridge serves, not something the generators produce.
- The 2026-06-24 amendment above — read-only across all families, which point 3 keeps for every user-owned path.
- The 2026-08-16 "Two Personas" amendment above — which authorised `build:*` for the application developer.
- ROADMAP 0.9.0 — the milestone that ships both tools.

## `exeris/domainDescribe` Carries an Optional `relationships[]` Facet (2026-10-06 amendment)

Item 2 of the 2026-06-24 amendment pins the shape of `DomainDescription`. The Studio frontend renders a domain's associations, and an agent describing a domain needs them for the same reason. `DomainMetadata.relationships` is populated by the SDK source-model reader: the `@Relationship` annotation is extracted and consumed by the repository, Flyway and application generators. The facet is real data, not a reserved placeholder, so `exeris-platform-lsp` projects it, and this amendment pins the shape it projects.

### The Decision

1. **`DomainDescription` gains one optional component, `relationships`:** an array of `{ name, targetEntity, type }`. Nothing else in the read trio changes.
2. **Absent and empty are different answers.** The component is *omitted* when the source model does not carry the facet, and is `[]` when the domain declares no associations. The bridge MUST preserve the difference: absent is re-emitted as absent (or `null`) and never normalised to `[]`. Turning "not carried" into "declares none" is the one error this facet can make, and it would be made in the agent's context.
3. **The vocabulary is the SDK's, not the platform's.** The field names are the components of `eu.exeris.sdk.sourcemodel.ast.RelationshipMetadata`. `type` is that record's `RelationType` in the SDK's Jackson serialized form: `ONE_TO_ONE`, `ONE_TO_MANY`, `MANY_TO_ONE` or `MANY_TO_MANY`. `type` may itself be omitted when the model carries none. A new SDK constant reaches the wire unchanged, so the bridge validates `type` as a string, not as a closed enum.
4. **`targetEntity` is not a domain identity.** It is the target type exactly as the SDK reader extracts it: the declared type name with any collection element unwrapped, usually a simple name (`OrderItem`). The server does not resolve it against the workspace. A consumer that needs a `qualifiedName` matches it against `exeris/domains` itself.
5. **An additive component is invisible until the bridge adopts it.** `src/tools/lsp/shapes.ts` re-emits only the contract fields, so a bridge that predates this amendment drops `relationships` and keeps working. Exposing it to agents through `lsp-describe_domain` is the bridge's adoption step, with tests for absent, `[]`, and an entry with and without `type`; the ROADMAP schedules it.

### Risks and assumptions

- **Assumes:** the SDK keeps `RelationshipMetadata`'s component names and `RelationType`'s serialized form stable within its 0.x line, and changes them only by its own versioned decision. Point 3 binds the wire to that vocabulary rather than restating it, so an SDK rename reaches the wire without a platform change.
- **Cost:** until the bridge adopts the facet, it is invisible to agents. `lsp-describe_domain` answers without `relationships`, and an agent reasoning about a domain's associations gets nothing to reason from. It does not get a wrong answer.
- **Risk:** a consumer that normalises an absent facet to `[]` turns "not carried" into "declares none", a positive claim the server never made (point 2). The adoption tests exist to catch this before an agent sees it.
- **Reversed by:** an SDK change that removes `relationships` from `DomainMetadata`, or that stops the reader from populating it. The component is then withdrawn by a further amendment, not left on the wire as an always-absent field.

### What this amendment does NOT change

- `exeris/domains`, `exeris/actions` and the other `DomainDescription` components stand as pinned.
- The read-only invariant stands: the bridge does not consume `exeris/applyMutation`.
- A component renamed or removed is still a breaking change that needs its own amendment, landed together with the validator change, before the platform ships it.

### Cross-references for this amendment

- The 2026-06-24 amendment above, whose item 2 this extends.
- `exeris-platform/exeris-platform-lsp`: `ExerisProtocolExtensions.DomainDescription` and `RelationshipDescription`, projected by `ProtocolProjections`. The wire JSON is pinned by `ProtocolProjectionsTest`, which serializes through LSP4J's own message handler, and by `TransportParityIT`, which checks that the JSON is identical over stdio and WebSocket.
- `exeris-sdk` `RelationshipMetadata` and `RelationType`, the source of the names and the cardinality vocabulary.

## `exeris/previewMutation` Reaches the Canonical Writer Without Writing, and `exeris/domainDescribe` Carries the `sourceDigest` It Is Judged Against (2026-10-07 amendment)

Item 3 of the 2026-06-24 amendment keeps the bridge off `exeris/applyMutation`. That leaves an agent that adds a field guessing at annotation style, while the SDK writer that decides what the source looks like serves Studio only. ROADMAP 0.8.0 asks the platform for a read-only route to that writer; `exeris-platform` 0.5.0 ships it, and this amendment pins its shape and the token that goes with it.

### The Decision

1. **`exeris/previewMutation` joins the slice as its fourth method.** Its request is the `exeris/applyMutation` request, unchanged: `{ qualifiedName, op, baselineJson?, concurrencyToken? }`, with `op` one of the nine SDK `MutationOp` variants in their Jackson shape. Its result is `MutationPreview`: `{ result, sourcePath?, diff }`. `result` is the SDK `MutationResult` the apply would return, on its `outcome` discriminator. `sourcePath` is the `file:` URI of the source, omitted when the request was rejected before a source was resolved. `diff` is a unified diff whose paths are relative to the workspace root, and is empty when no bytes would change — for every non-`SUCCESS` verdict, and for an op already applied.
2. **It writes nothing, by construction.** The server computes the preview through the same step as the apply, against one read of the source, and skips the write and the index invalidation. A preview answers exactly what an apply of the same request against the same bytes would write; the platform's tests pin that the applied bytes reproduce the preview's diff. The bridge stays read-only: it hands the diff to the agent, which writes with its own tools.
3. **`DomainDescription` gains one optional component, `sourceDigest`:** a string, the SDK `SourceDigest` of the source as the server indexed it, omitted when the server has none. It is the `concurrencyToken` a preview or an apply is judged against. A request that carries it and no `baselineJson` is judged against the source the token names (ADR-042's 2026-10-07 amendment), so a caller with no codegen output still gets a verdict; a request whose token no longer matches is `NO_BASELINE` / `STALE_DIGEST`.
4. **The bridge MUST NOT consume `exeris/applyMutation`.** Item 3 of the 2026-06-24 amendment stands unchanged; a preview is the whole of the bridge's write-adjacent surface.

### Risks and assumptions

- **Assumes:** the SDK keeps `SourceDigest`, the `MutationOp` variants and the `MutationResult` outcomes stable within its 0.x line; they freeze at the SDK's 1.0.0 (ADR-042 obligation 3).
- **Cost:** a preview is a full parse and write computation on the server per call. The writer changes one member at a time, so the diff is local and cheap; nothing is cached.
- **Risk:** the agent writes the diff after the source has moved. The diff then fails to apply, or the next preview with the old token is `STALE_DIGEST`; neither silently overwrites. An agent re-reads `exeris/domainDescribe` and previews again.
- **Reversed by:** the bridge gaining a write path of its own, which needs its own amendment replacing item 4.

### What this amendment does NOT change

- `exeris/domains`, `exeris/actions` and the other `DomainDescription` components stand as pinned.
- The bridge's adoption is its own step: `lsp-preview_mutation` and passing `sourceDigest` through `lsp-describe_domain` are ROADMAP 0.8.0 work, with the shape validator extended first.

### Cross-references for this amendment

- The 2026-06-24 amendment above, whose item 2 this extends and whose item 3 it keeps.
- ADR-042 (`exeris-sdk`): the `MutationOp` / `MutationResult` vocabulary, `SourceDigest` as the concurrency token, and its 2026-10-07 amendment on the token-named baseline.
- `exeris-platform/exeris-platform-lsp`: `ExerisProtocolExtensions.previewMutation` and `MutationPreview`, backed by `MutationApplyService.preview`; `ApplyMutationTest` pins the preview cases, `UnifiedDiffTest` the diff format, and `TransportParityIT` that stdio and WebSocket return the same preview.

## Stateless Prompt Templates, `build-validate_brief` and the Brief Schema (2026-10-27 amendment)

"What is NOT in scope" excludes authoring agent-facing prompts, and says the bridge exposes data while agents bring their own behaviour. Yet ROADMAP 0.9.0 lists four P1 and four P2 prompts and 0.11.0 lists `bridge-troubleshoot`, and none of them has been reconciled with that sentence. RFC-2026-10-24 (pre-construction discovery, `exeris-docs`, accepted 2026-10-27) adds a fifth P2 workflow, `discover-requirements`, together with a tool and a resource that the prompt relies on. That RFC chose a stateless prompt over leaving every client to improvise its own procedure, because a discovery step that varies by client is no shared step at all. This amendment admits that, and draws the line at execution, not at knowledge.

### The Decision

1. **The bridge may ship stateless MCP prompt templates that encode canonical workflows over Exeris contracts**, such as requirements discovery and entity authoring, provided the bridge itself holds no session state, conducts no multi-turn loop and invokes no model. The client renders a prompt; the bridge only returns its template and the arguments it was given. A prompt carries knowledge about how to do a workflow, and is described as that, not as pure data. The same terms admit every prompt in ROADMAP 0.9.0 and 0.11.0.
2. **Prompts are listed on every transport, as tools are.** `prompts/list` does not depend on the transport, because the surface frozen at 1.0 does not. A step of a prompt that calls a tool of a family the transport does not serve meets that family's `family_unavailable` result. The prompt states which of its steps need a local server.
3. **`build-validate_brief` joins `build:*`.** It reads a brief from `docs/briefs/` under the project root and checks it against the brief schema of the SDK version the project pins (RFC-2026-10-24, §Testing, "The tool's contract"). Because it reads the user's project, it belongs to `build:*` and is local only under the 2026-09-30 amendment, so a brief, which carries a customer's product intent, never reaches the hosted endpoint. It reads no `cap-manifest.json`, which is a `caps:*` source. It writes nothing.
4. **The brief schema is an `sdk:*` resource.** It is vendored at release from the `exeris-sdk` artefact that emits it (ADR-106), pinned to its schema-format integer, served beside the annotation catalog and the AST schema, and available on the hosted endpoint, since it carries no user data.

### Risks and assumptions

- **Risk:** a prompt grows into an agent. The execution line in point 1 (no state, no loop, no model) is what stops it, and it applies to every later prompt, not only the ones this amendment was written for. A prompt that needs any of the three is out of scope until a further amendment.
- **Assumes:** `exeris-sdk` releases the brief records and `brief-schema.json` (ADR-106). `build-validate_brief` and the schema resource ship only against a released artefact that carries them; until then neither is registered.
- **Reversed by:** a client population that ignores server prompts. Point 2 then buys nothing, and the procedure moves to the data the tools return.

### What this amendment does NOT change

- **Skill bundles and persona configurations stay out of scope.** They live next to the code they review, as "What is NOT in scope" says.
- **No model API, read-only across all families, preview never write.** A prompt invokes nothing; `build-validate_brief` writes nothing.
- **No family is added.** Prompts belong to no tool family, and `build-validate_brief` and the schema resource join existing families.
- **The hosted family split** (2026-09-30 amendment) stands as written.

### Cross-references for this amendment

- RFC-2026-10-24 (`exeris-docs`, pre-construction discovery): the brief, its readiness gate, the tool's contract and the rollout order.
- ADR-106 (`exeris-sdk`, reserved): the brief contract.
- ADR-003 (`exeris-sdk`, Entity-First): why the brief references the source model and never re-encodes it.
- The 2026-08-16 "Two Personas" amendment above: the P2 track the discovery step belongs to.
- The 2026-09-30 amendments above: the hosted family split that makes `build-validate_brief` local only.

## The Snapshot Carries the Drift-Patterns Policy, and the Preview Does Not Rest on the Generators' Containment (2026-10-28 amendment)

Two statements of fact in earlier amendments no longer match what ships. The 2026-09-30 snapshot amendment lists the files the registry snapshot holds, and the `review-three-tier-violations` prompt, admitted by the 2026-10-27 amendment, embeds a file that list does not name. The 2026-10-04 amendment rests its third point on the generators writing only under the directory they are given, and assumes no launchable Java generator. Neither generator contains its writes for a metadata name carrying a path segment (exeris-tooling#430), and `exeris-tooling` 0.10.0 publishes a launchable Java generator. This amendment restates those facts. It decides nothing new.

### The Decision

1. **The registry snapshot also holds `exeris-docs/.agents/policies/drift-patterns.md`.** It extends the content list in point 2 of the 2026-09-30 snapshot amendment. The `review-three-tier-violations` prompt embeds the file, and it is never a listed resource. It is vendored, checked against its digest and filtered for visibility exactly as the rest of the snapshot is.

2. **The generators confine their writes only for well-formed metadata, so point 3 of the 2026-10-04 amendment rests on the bridge, not on them.** This replaces that amendment's first "Assumes". `CodegenMain` (`--output-dir`) and `exeris-gen generate` (`--output`) write under the root they are given unless a metadata name carries a path segment, and then the file lands outside it (exeris-tooling#430). The bridge therefore validates the metadata corpus before either generator starts, and refuses a corpus whose names could not be a Java identifier or a package. It also runs the TypeScript child under Node's permission model, with writes allowed only to the scratch directory. The Java child has no runtime confinement, so for it the corpus validation is the guard.

3. **`exeris-codegen-cli` 0.10.0 is the launchable Java generator.** This replaces the sentence in that amendment's second "Assumes" which says a launchable Java generator is not assumed. It is a shaded jar run as `java -jar` with `--metadata-dir` and `--output-dir` (ADR-097) on JDK 25 or newer. `build-preview_generation` launches the jar at the version the project pins, from the local Maven repository. When that jar is absent or no JDK 25 runs, the tool reports the Java side unavailable with that reason and its remedy.

### What this amendment does NOT change

- **The decisions of the 2026-09-30 and 2026-10-04 amendments.** The snapshot is still the registry tier, built at release from default branches. The preview still writes only into its own temporary directory and resolves the project's own generator version.
- **The "Reversed by" of the 2026-10-04 amendment.** A generator run observed writing outside its directory despite the bridge's validation still withdraws the preview.
- **The tool surface.** No tool, input schema or output shape changes.

### Cross-references for this amendment

- The 2026-09-30 snapshot amendment and the 2026-10-04 `build:*` amendment above, whose statements points 1 to 3 restate.
- The 2026-10-27 amendment above, which admits the prompt that embeds the drift-patterns policy.
- exeris-tooling#430: neither generator contains its writes for a metadata name carrying a path segment.
- ADR-097 (`exeris-tooling`): the `exeris-codegen-cli` entry point, arguments and exit codes.

## Node 22.12 Is the Minimum Runtime (2026-12-23 amendment)

The obligations above name "Node 20+" as the implementation stack. Node 20 is past its end of life, and `@exeris/codegen-ts` 0.12.0, which `build-preview_generation` runs under the bridge's own Node binary, requires Node 22.12 or newer. A bridge on Node 20 is on an unsupported runtime, and runs that generator outside the range it declares.

### The Decision

1. **The minimum runtime is Node 22.12.** The package declares `engines.node` as `>=22.12.0`, and the MCPB manifest takes its runtime requirement from that field. It replaces "Node 20+" in obligations 1 and 8.
2. **Continuous integration covers the Node 22 and 24 lines, and the zero-checkout smoke test runs on 22.12.0.**
3. **The preview keeps both spellings of the permission flag.** `--permission` is stable from Node 22.13 and 23.5; on 22.12 the TypeScript child runs under `--experimental-permission`, with the same grants.

### What this amendment does NOT change

- **The implementation stack.** TypeScript on Node, as a process separate from the Java kernel.
- **The tool surface.** No tool, input schema or output shape changes.
- **The preview's containment.** The corpus validation and the permission grants of the 2026-10-28 amendment stand.

### Cross-references for this amendment

- Obligations 1 and 8 above, whose runtime floor this replaces.
- The 2026-10-28 amendment above, which puts the TypeScript child under Node's permission model.
- `exeris-codegen-ts/package.json` at `exeris-tooling` v0.12.0: `engines.node` is `>=22.12.0`.

## The Bridge Runs on the 2.x MCP SDK (2026-12-23 amendment)

Obligation 3 names `@modelcontextprotocol/sdk`. That package is the 1.x maintenance line of the TypeScript SDK; the stable line is 2.x, split into packages, and the server half is `@modelcontextprotocol/server`. The Streamable HTTP transport of the 2026-09-30 amendment is built on the stable line, so stdio moves to it as well.

### The Decision

1. **The bridge depends on `@modelcontextprotocol/server` 2.x** and no longer on the 1.x package.
2. **Well-formed requests over stdio are answered as before.** Where the 2.x line would change an answer or drop one, the bridge keeps the earlier behaviour: an absent resource answers `-32002`, an error message names its code, and a call still running when the input ends is answered.
3. **Two answers follow the 2.x SDK, and both changes are accepted.** Request parameters that fail the protocol schema answer `-32602` (invalid params) instead of `-32603` (internal error), and a `tools/call` carrying `params.task` runs the tool instead of being refused with `-32603`. `accepted-api-changes.json` records both.

### Risks and assumptions

- **Assumes:** the 2.x line keeps the low-level `Server`, which registers tools under raw JSON Schemas and is marked deprecated in favour of `McpServer`. Point 2 rests on it.
- **Risk:** a minor release of the 2.x SDK changes another stdio answer. The lockfile pins the version, and the tests assert the not-found code and the end-of-input behaviour on the wire, so an update that changes either fails before release.
- **Reversed by:** a 2.x release that removes the low-level `Server` without a replacement that accepts raw JSON Schemas, or a client in use shown to depend on the `-32603` answers. The first reopens point 1; the second restores the earlier answers under point 2.

### What this amendment does NOT change

- **The tool surface.** No tool name, input schema or output shape changes.
- **The served protocol revisions over stdio.** They stay at 2025-11-25 and earlier.
- **No model API (hard constraint 2).** The package is the server side of MCP.

### Cross-references for this amendment

- Obligation 3 above, whose package name this replaces.
- The 2026-09-30 amendment "The Hosted Transport Is Streamable HTTP" above, which the 2.x line serves.

## Cross-references

- ADR-006 (Spring-Free Kernel Boundary) — the bridge MUST NOT bring Spring into the kernel; the boundary is by-design satisfied because the bridge is a separate process in a separate language.
- ADR-018 (Observability Tooling Repo Split) — precedent for the cross-repo `.link.md` stub pattern this ADR uses.
- ADR-020 (Open-Core Documentation Boundary & Cross-Repo Mirror Policy) — visibility model; this ADR is `public`.
- ADR-023 (Capability Licensing Taxonomy) — the bridge is NOT a capability; this ADR confirms that explicitly.
- ADR-024 (Capability Composition Model, incl. the 2026-06-17 "Validation Stamp Lifecycle" amendment) — the open kernel is **cap-blind**: capability composition is emitted by `exeris-tooling` (build-time `cap-manifest.json` + validation stamp + content binding) and asserted by the `exeris-platform` composition runtime, never by the kernel. The bridge therefore does **not** surface capability composition through `kernel:*`; see the 2026-06-17 amendment below.
- [Model Context Protocol specification](https://modelcontextprotocol.io/specification) — the wire protocol this repo implements.
- `exeris-platform/exeris-platform-lsp/` — the LSP server this bridge proxies for the `lsp:*` tool family.

## Engineering Protocol

Once accepted:

1. **`exeris-ai-bridge/` scaffold lands** (this ADR is the lock-in event). Initial commit includes `package.json`, `tsconfig.json`, MCP server entry, the three tool family placeholders, README, LICENSE (Apache 2.0), and per-repo CLAUDE.md. Tool implementations follow in subsequent PRs.
2. **`KernelDiagnostics` SPI RFC lands in `exeris-kernel/docs/rfc/`** before any `kernel:*` tool is wired to a real kernel. The RFC must show the read-only surface, the stability contract, and the JSON-over-stdio adapter shape.
3. **`exeris-kernel/docs/adr/ADR-025.link.md` and `exeris-platform/docs/adr/ADR-025.link.md` stubs land** alongside or before this ADR moves from PROPOSED to ACCEPTED.
4. **`~/exeris-systems/CLAUDE.md` sub-repo map updated** alongside or before this ADR moves from PROPOSED to ACCEPTED.
5. **Accepted on the day of authoring (2026-05-15)** — single-author decision; the registry's "don't ship in PROPOSED for long" discipline collapses to same-day accept here. The `KernelDiagnostics` RFC remains a follow-up (item 2 above) and gates the `kernel:*` tool family only; the `docs:*` and `lsp:*` families ship independently.
