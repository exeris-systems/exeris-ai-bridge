---
title: "Configuring exeris-ai-bridge"
type: reference
visibility: public
owning-repo: exeris-ai-bridge
status: active
last-verified: 2026-12-27
---

# Configuration reference

How `@exeris/ai-bridge` resolves its configuration. The short table is in the
[README](../README.md#configuration); this page states what each setting does and why.

## Resolution never fails

**Every `EXERIS_*` variable is optional, and none of them can stop the server from booting**, except an `EXERIS_AI_BRIDGE_*` one holding a value the server cannot honour ([HTTP transport](#http-transport)). Config resolution never fails: a dependency that does not resolve disables its own family and leaves the rest running. The tool surface does not change — `tools/list` always advertises all 34 tools, because 1.0 freezes it under semver and clients cache it — but a call into a disabled family returns a structured `family_unavailable` result naming the reason and the remedy instead of a transport error. A one-line boot summary (`mode=… docs=… lsp=… kernel=… build=… caps=… sdk=…`) goes to stderr, which MCP clients surface in their logs.

When something is dark, **`bridge-health` is the tool to call**. It reports the resolved mode and every family's state with its reason and remedy, and — for the two families backed by a child process — that process's current state, *without starting it*. A family reports more than its state where there is more to know:

- `docs` reports whether a checkout or the bundled snapshot answers, with the snapshot's per-repository commits and licences, and its `subscriptions` state (below);
- `lsp` reports its `watch` state (see `lsp-*` below);
- `sdk` carries `versionSkew`;
- `build` carries `toolingSkew`: `aligned`, `skew_detected` or `unknown` for the project's pinned tooling release (its `exeris-app-parent` or `exeris-codegen-maven-plugin` version, else the installed `@exeris/codegen-ts`) against the release the bundled generator catalogue was vendored from; `build-explain_artefacts` reports the same value, and `build-preview_generation` reports it for the generator it ran.

`bridge-version` identifies the build the answer came from. It and `bridge-health` are read-only, cost nothing, and are never themselves gated: a diagnostic that goes dark along with what it diagnoses would be worthless. Deliberately absent is a "probe" that spawns the children to check they launch — the families' own tools answer that by doing the real work, and the outcome then shows up in the next `bridge-health`.

## Tool names

**Tool names use `family-tool`, not `family:tool`.** The families are still namespaced — `docs:*`, `lsp:*`, `kernel:*`, `sdk:*`, `build:*`, `caps:*`, `bridge:*` name the *family* throughout this repo and in ADR-025 — but the name that goes on the wire separates the two halves with a hyphen, because MCP clients do not reliably resolve a `:` in a tool name. Nothing else about the surface changed: the prefix still identifies the family, and `bridge-health` still reports per-family state under its family key.

## Instructions sent at connect time

**The server also ships `instructions`.** MCP delivers them in the `initialize` response, so the client can put them in front of the model *before* it calls anything — which is the only point at which a wrong architectural assumption is still cheap. They stay a route rather than a cheat sheet: what this server is, that every tool is a read, which family answers which question, the state each family resolved to in this session, and one correction that an agent trained mostly on Spring needs first — Exeris has no Spring context, no DI container, and no JPA or Hibernate anywhere in the kernel, SDK or build tooling. Framework facts themselves stay in the documents the tools serve; copied into the instructions they would be a second, unversioned copy that drifts.

## Project root

`EXERIS_PROJECT_ROOT` points at **the developer's own project** — the tree `build-*` and `caps-*` report on, and where `sdk-*` reads the SDK version your project pins. It is optional: with nothing set, the bridge walks up from its working directory, at most twelve directories, to the nearest `pom.xml`, which is the right answer when an agent starts the server inside the project it is working on, and lands on the owning module rather than the aggregator in a multi-module build. Set it explicitly when the agent's working directory is somewhere else. An explicit root is taken as given and is **not** required to contain a `pom.xml` — naming it is how you escape our guessing. Reads are sandboxed to this root exactly as `docs-*` reads are sandboxed to the docs root, including for paths the bridge builds itself. A root that does not resolve to a directory takes `build-*` and `caps-*` dark, except `build-get_starter`, which needs no project.

## Briefs

`build-validate_brief` checks the discovery briefs of **the developer's own project**: `docs/briefs/<area>.brief.yaml` under the project root, never anywhere else. It is local only by family, reads nothing but the briefs, the project's `pom.xml` (and the application BOM POMs it inherits from, in the local Maven repository), the brief schema and, when present, `target/classes/exeris-metadata`, and writes nothing. Its bounds, each named in the answer that hits it:

- `area` is a name matching `^[a-z0-9][a-z0-9-]*$`, at most 64 characters, resolved inside `docs/briefs`; a path, an uppercase name or a symlink that leaves `docs/briefs` is refused. Without it every `*.brief.yaml` directly in that directory is validated, at most 50 per call; files whose stem is not such a name are listed under `ignored`.
- A brief larger than 256 KiB is not read. It is parsed as one YAML 1.2 core-schema document: no custom tags, unique keys, at most 10 alias expansions; a second document, a non-mapping root or an empty file is an error, not a brief.
- The schema is the one inside the `eu.exeris:exeris-sdk-source-model` jar the project pins, in the local Maven repository (the version `sdk-*` reads from `pom.xml`; never downloaded), else the schema bundled in the package; `skew.schemaSource` says which, and `skew` also carries the `sdk-*` status, the project and bundled SDK versions and the brief's own `briefSchema`. A schema declaring a `briefSchemaFormat` this build does not read is refused from either source. A project pinned below SDK 0.13.0 has no brief contract and gets a reason and no verdict.
- The schema is read from the jar in this process, as a stored or deflated entry capped at 1 MiB; no process is started. Skew compares the SDK release of the schema actually used (`skew.schemaSdkVersion`) with the project's pin, and a brief is held to that release: a `briefSchema` newer than it is reported as skew (`valid` and `ready` false) and not validated.
- The answer has one shape whether or not briefs exist: `present` (a brief file was read), `briefs`, `referenceSource` (`present`, `absent`, `unusable` or `not_read`), `ignored` (at most 20 names) with `ignoredTruncated`, and `notice` (text when no brief exists, else null). A rejected `area`, more than 50 briefs or a `docs/briefs` that leaves the project answers with `isError` and a plain sentence. Schema failures of the whole call are `isError` results with an `error` code, a `reason`, a `remedy` and `skew`: `brief_contract_unsupported`, `brief_schema_format_unsupported`, `brief_schema_unavailable` and `brief_schema_unusable`. Both the shape and these codes are frozen with the tool surface. Emitted metadata is read up to 2000 files, 1 MiB each and 16 MiB in all; a directory that resolves outside the project is `unusable`.
- Validity is the schema's constraints plus its `x-exeris-reader-requirements`, which this build implements by id: `UNKNOWN_PROPERTIES_ARE_ERRORS` (the schema's closed objects), `QUESTION_IDS_ARE_UNIQUE` (a repeated `openQuestions[].id` is reported at the later question) and `WORKFLOW_ACTORS_ARE_DECLARED` (each `workflows[].actors[]` entry names a declared actor). Both of the last two apply to every format-1 schema, whether or not it lists them. A schema listing an id this build does not know is refused as `brief_schema_unusable`, because skipping a stated rule would call an invalid brief valid.
- `valid` is validity as above; `ready` is valid with no blocking question still `open`. `assumed` lists every question decided on credit with its owner. A `fulfilledBy` reference resolves against the emitted `DomainMetadata` (an entity by qualified class name, an action, rule or saga as `<entity>#<member>`); `unresolved` does not change readiness, and without metadata, or with metadata that cannot be read in full, every reference is `unchecked`. `cap-manifest.json` is never read.

## Mode

`EXERIS_BRIDGE_MODE` (optional, `app` | `contributor`, default `app`) says which persona the bridge serves. **The default is the application developer, and contributor mode is chosen, never inferred**: a checkout next to the install does not switch it, because an application developer may well clone `exeris-docs` to read it. The mode changes two things: which launch rung wins (below), and how a missing root or launch spec is worded. It is otherwise **descriptive, not a mask**: pinning `app` does not hide `docs-*` when the docs checkout is present, because availability has exactly one source of truth (did the dependency resolve). What pinning `contributor` does buy you is a louder failure — a missing docs root or launch spec is then reported as a misconfiguration rather than as the ordinary application-developer state. A value other than `app` or `contributor` is ignored with a warning on stderr.

## Docs root and the registry snapshot

`EXERIS_DOCS_ROOT` points at the `exeris-docs` checkout the `docs-*` tools read from. It is **optional when the bridge is cloned as a sibling of `exeris-docs`** under `~/exeris-systems/` (the default resolves `../exeris-docs` relative to the install) — set it explicitly for npm-installed or relocated deployments. Reads are sandboxed to the parent directory of the docs root, so that a registry record linking into a sibling repository resolves; the server refuses to read anything outside it, and the per-repository tools refuse the enterprise-tier repositories and `exeris-business`. With no checkout to resolve, `docs-*` answers from the **registry snapshot bundled in the published package**: `adr-index.md`, every public record it links from a repository whose licence permits redistribution, the HLA, the whitepaper, the templates, and the `drift-patterns.md` policy that the `review-three-tier-violations` prompt embeds (it is not a listed resource). The files are read from each repository's default branch when the package was packed, and their digests are verified at boot (`data/docs/NOTICE.md` lists the commits and licences). `bridge-health` reports which source answered. The per-repository tools (`docs-list_repos`, `docs-list_repo_docs`, `docs-get_repo_doc`) need a checkout, and a record from a repository the snapshot leaves out answers with its GitHub URL. An `EXERIS_DOCS_ROOT` that is set but does not resolve takes `docs-*` dark rather than falling back to the snapshot.

### Subscribing to the registry index

Over stdio the server advertises `resources.subscribe`. Only `exeris://docs/adr-index` is subscribable; any
other URI, including `exeris://sdk/brief-schema`, is rejected as invalid params (`-32602`) with a message naming the one subscribable URI,
and unsubscribing from a URI that was never subscribed succeeds.

What a subscription does depends on which source answers `docs-*`:

| Source | Behaviour |
| --- | --- |
| `exeris-docs` checkout | The first subscription starts a watcher on the checkout's own directory, for `adr-index.md` only (no recursion into the tree). Each debounced burst of changes, including a replacement by rename as editors and `git checkout` write, sends one `notifications/resources/updated` with `{ uri }`. The last unsubscribe, and closing the server, stop the watcher. If the watcher cannot be started or later fails, the subscriber is notified once to read again, `bridge-health` reports the state, and the next subscribe starts a new watcher. A docs root that is a filesystem root or the home directory is refused, which reports `degraded`. |
| Bundled snapshot, or docs unavailable | The subscription is accepted and never fires: the content is immutable for the process. No watcher is started. |

Subscription state belongs to one server instance, so one session's subscription never notifies
another. While `docs` is available, `bridge-health` reports it on the `docs` family as
`subscriptions`: `off` (no subscriber), `watching`, `degraded (reason)`, or `static` when the
snapshot answers. An unavailable `docs` family carries no `subscriptions` field; it reports its
reason and remedy instead.

## HTTP transport

`EXERIS_AI_BRIDGE_TRANSPORT` is `stdio` (the default) or `http`. With `http` the server speaks MCP
over Streamable HTTP at `/mcp` and reads nothing from stdin. The older HTTP+SSE transport is not
offered. These variables are read only then; a value that is malformed or out of range, like an
unknown transport, stops the start with an error naming the variable, because a listener with other
limits than the ones asked for is worse than none.

| Variable | Default | Purpose |
| --- | --- | --- |
| `EXERIS_AI_BRIDGE_HTTP_HOST` | `127.0.0.1` | Address to listen on; `0.0.0.0` in a container |
| `EXERIS_AI_BRIDGE_HTTP_PORT` | `8080` | Port to listen on; `0` picks a free one, named on stderr |
| `EXERIS_AI_BRIDGE_HTTP_ALLOWED_HOSTS` | `localhost,127.0.0.1,[::1]` | Host names accepted in `Host` and in `Origin`, comma-separated, without scheme, port or wildcard. Setting it replaces the default |
| `EXERIS_AI_BRIDGE_HTTP_TRUST_PROXY` | `false` | `true` when every request arrives through a reverse proxy that appends the client to `X-Forwarded-For` |
| `EXERIS_AI_BRIDGE_HTTP_RATE_LIMIT` | `120` | Requests per minute and client, 1 to 1,000,000 |
| `EXERIS_AI_BRIDGE_HTTP_MAX_BODY_BYTES` | `524288` | Largest request body, 1024 to 4,194,304 |
| `EXERIS_AI_BRIDGE_HTTP_MAX_CONCURRENT` | `64` | JSON-RPC requests served at once, 1 to 1024; one client gets at most a quarter |

**What it serves.** The configuration of the HTTP server is built without looking at the environment
or the working directory, so no other variable on this page has any effect on it. `docs-*` answers
from the bundled snapshot, never from a checkout, and `sdk-*` from the bundled reference data.
`build-*` (`build-get_starter` included), `caps-*`, `kernel-*` and `lsp-*` answer
`family_unavailable` with the remedy of running the bridge locally. `tools/list` is the same as over
stdio. Answers do not describe the machine: `bridge-version` withholds the Node version, and an
unexpected internal error is answered without its message.

**Protocol.** Serving is stateless: every request is answered by its own MCP server and there is no
session, so `GET` and `DELETE` on `/mcp` answer 405. Protocol revision 2026-07-28 is served beside
the revisions up to 2025-11-25, which are the ones stdio serves. Absent content is `-32602` on the
former and `-32002` on the latter, as each revision defines. `resources.subscribe` is not advertised and `resources/subscribe` is
an unknown method: there is no session to notify, and the content cannot change while the server runs.

**Limits.** A client is the address of its connection, or its /64 network for IPv6; a host that
holds a larger IPv6 block counts as one client per /64 of it. With
`EXERIS_AI_BRIDGE_HTTP_TRUST_PROXY` it is the last entry of `X-Forwarded-For`, the one the proxy
added; earlier entries are what the client claims and are ignored. Leave the setting off when the
port can be reached without the proxy, and note that behind a proxy with it off, all clients share one
allowance. A client over its rate gets 429 with `Retry-After`; a JSON-RPC batch counts as many
requests as it holds, both in the rate and among the requests served at once, so a batch larger than
one client's share, or than its rate per minute, gets 400. The table of clients holds at most 10,000 entries. The server holds at
most 1024 connections, 128 of them from one client unless a proxy is trusted. A body over the cap
gets 413 and its connection is cut a second later if it is still sending. More requests at once than
allowed get 503, or 429 when it is one client's share that is used up. Headers must arrive within 10 seconds, the whole
request within 30, and the response must be complete within 60 seconds of the headers.

**Host and Origin.** A request whose `Host`, or whose `Origin` when it has one, is not an allowed host
name gets 403, which protects a server on loopback from pages that rebind their DNS name to it. No
CORS headers are sent, so a browser page on another origin cannot read the answers either way.

**Running it.** `GET /healthz` answers 200 and `ok` for any `Host`, outside the rate limit, and says
nothing about the server. `SIGTERM` and `SIGINT` stop accepting connections, give requests in progress five
seconds, and exit with 0. The log is stderr: the boot summary, the address, the shutdown, a bundled
document that could not be read, and that a request failed inside the server. It never contains a
request body, header or address. TLS is the proxy's job; the container image and a Compose example
with a proxy are described in [CONTRIBUTING](../CONTRIBUTING.md#container-image-and-deployment).

## Resources and prompts

Neither has a variable of its own. The `exeris://docs/*` resources and the nine prompt templates are fixed lists, identical in every mode and environment for the reason `tools/list` is; what varies is whether a read or a render finds its content. `exeris://sdk/brief-schema` is the one resource that depends on the bundle: it is listed only when the bundle carries the brief schema, and it needs no project and no ecosystem root. Reading it with the entry missing, corrupt or of a `briefSchemaFormat` this build does not read answers with an internal error whose data names the `sdk` family, the reason and the remedy.

- **Resources** read the registry tier of `docs-*` — the same functions, the same checkout-or-snapshot resolution, the same sandbox and public-scope policy — so `EXERIS_DOCS_ROOT` decides what they return. With `docs` unavailable, a read answers with an internal error whose data is the `family_unavailable` reason and remedy.
- **Prompts** embed that content as resource messages and the bundled SDK data as text. Where context cannot be embedded, the prompt says which resource to read or tool to call instead. `route-this-task` embeds the ecosystem's top-level `CLAUDE.md`, which only a checkout has: over the snapshot, or with `docs` unavailable, it answers that routing needs a checkout. `discover-requirements` embeds nothing: it points at the `exeris://sdk/brief-schema` resource as the contract and ends in `build-validate_brief`, which needs a local server with a project root; the prompt tells the agent to write the brief itself, because the bridge writes nothing. `author-domain` names the same tool before it authors.

## Launching the Java children

Both child-process families resolve their launch spec through a **ladder**, first hit wins, nothing on it touches the network:

| rung | how | `source` in `bridge-health` |
| --- | --- | --- |
| 1 | `EXERIS_LSP_COMMAND` / `EXERIS_KERNEL_COMMAND` — a full command line | `env-command` |
| 2 | `EXERIS_LSP_JAR` / `EXERIS_KERNEL_JAR` — a jar you already have | `env-jar` |
| 3 | a published jar in your local Maven repository, by coordinate | `m2` |
| 4 | `mvn exec:java` against the sibling module, if its pom is there | `source-tree` |

Rungs 3 and 4 **swap order by mode**: in contributor mode the source tree wins, because someone with the checkout is working *on* that tree and a released jar would quietly answer for code they are not editing; in app mode the published jar wins. That is preference, not gating — whichever is second still fires when the first cannot.

Rung 3 finds the local repository at `EXERIS_MAVEN_REPO`, then `<localRepository>` in `~/.m2/settings.xml`, then `~/.m2/repository`; an `EXERIS_MAVEN_REPO` that is set but is not a directory switches the rung off, with a warning on stderr. The version is the newest **release** of the anchor artifact present there (`exeris-kernel-core` for the kernel CLI) — not the version your project's dependency graph resolves, which would require a Maven invocation on the boot path. `EXERIS_KERNEL_VERSION` pins it when those differ. Jar launches use `$JAVA_HOME/bin/java` when `JAVA_HOME` is set, else `java`; rung 1 is the escape hatch when you need something else. `lsp-*` has no rung 3 yet: the main `exeris-platform-lsp` jar carries no `Main-Class`, and the ladder does not probe for the runnable `-standalone` one; `EXERIS_LSP_JAR` can name it. `EXERIS_LSP_VERSION` is reserved for that rung and has no effect.

### `lsp-*`

`EXERIS_LSP_COMMAND` (optional) is how the `lsp-*` family launches its `exeris-platform-lsp` child — a whitespace-separated command + args (no shell quoting; the process is exec'd directly). The source-tree rung runs `mvn -q -f <ecosystemRoot>/exeris-platform/exeris-platform-lsp/pom.xml exec:java` (`-q` keeps Maven's own logging off the JSON-RPC stdout). The child is spawned lazily on the first `lsp-*` call and cached; its stderr is inherited into the bridge's logs. `lsp-*` calls return validated data against a running server; a server build predating the `exeris/*` slice yields an error result that says to update the LSP server. The integration test confirms the default `exec:java` launch keeps protocol frames clean on stdout (the JVM logs to stderr), so no `exec:exec` workaround is needed.

`EXERIS_LSP_WORKSPACE` (optional) is the workspace root the LSP server indexes for `@ExerisDomain` sources, sent as `rootUri` in the `initialize` handshake. It defaults to the bridge's working directory (the project it was spawned in); a value that is not an existing directory is warned about on stderr. With no resolvable workspace the server returns an empty index, so `lsp-*` tools answer `[]`. Set it explicitly: the working directory an MCP host gives a server is often `/` or the home directory, which is neither a project nor safe to watch.

The bridge also watches the workspace root, so that the server notices writes by other processes (a checkout, an IDE, another language server). It advertises dynamic registration of `workspace/didChangeWatchedFiles`; when the server registers its file watchers, the bridge starts one watcher on the root and forwards the debounced events that match the registered patterns. Events are resolved against the real root and dropped when they leave it, and symlinked directories are never followed. The watcher skips `.git` and `node_modules` wherever they sit, `target` and `build` beside a `pom.xml` or Gradle build file (except `target/generated-sources` and `build/generated`), and `dist` beside a `package.json`; those directories are simply not watched and the watch stays `watching`. `bridge-health` reports the state on the `lsp` family as `watch`: `off` until the server has registered watchers, `watching`, or `degraded (reason)`. The watch is `degraded` only when the root is a filesystem root or the home directory (which it refuses to watch), when it holds more than 10 000 directories (on Linux, where each directory has its own OS watch), or when the watcher fails; the bridge then tells the server to rescan before every `lsp-*` request, so answers stay current at the cost of a rescan per call.

### `kernel-*`

`EXERIS_KERNEL_COMMAND` (optional) is how the `kernel-*` family launches its `exeris-kernel-diagnostics-cli` child — a whitespace-separated command + args (no shell quoting; exec'd directly), spawned lazily on the first `kernel-*` call and cached. The source-tree rung runs `mvn -q -f <ecosystemRoot>/exeris-kernel/exeris-kernel-diagnostics-cli/pom.xml exec:java -Dexec.mainClass=eu.exeris.kernel.diagnostics.cli.DiagnosticsCli` (`-q` keeps Maven's logging off the NDJSON stdout; the CLI logs to stderr, which is inherited into the bridge's logs). The CLI boots the kernel in **read-only inspect mode** and speaks newline-delimited JSON; the bridge correlates responses FIFO and validates each snapshot against its `KernelDiagnostics` wire shape. A pre-built shaded jar is the faster override, and **from kernel 0.11.0 it needs no special flags**: `EXERIS_KERNEL_COMMAND="java -jar /abs/…/exeris-kernel-diagnostics-cli-<ver>.jar"`. The kernel went preview-clean at 0.11.0 (ADR-066: "the DISTRIBUTED artifact is preview-clean" — at that release preview was bound to test-compile and surefire only), and the published jars put the boundary exactly there: `0.10.2` has 12 preview-stamped classes out of 799, `0.11.0` has 0 out of 897. On an **older** jar you need `java --enable-preview -jar …` and the JDK it was built on; the JVM says so itself (`UnsupportedClassVersionError: Preview features are not enabled … Try running with '--enable-preview'`) and the bridge passes that message through. The same jar is published, so the path may equally be a local Maven repo coordinate — which is what the ladder's `m2` rung resolves for you.

> In zero-checkout mode the ladder's `m2` rung launches the shaded jar `eu.exeris:exeris-kernel-diagnostics-cli` (this release targets 0.13.2) as plain `java -jar` — the published jar is preview-clean, so no `--enable-preview` — and an explicit `EXERIS_KERNEL_COMMAND` replaces it. If no launch spec resolves, `kernel-*` calls return a structured `family_unavailable` result; if the CLI is found but fails to start, the call returns an error result naming the failure rather than crashing, and the next `bridge-health` shows the transport state.

## Bundled reference data

The published package carries a small read-only corpus so an application developer with **no ecosystem checkout and no network** still gets grounded answers. It is generated at pack time by `scripts/vendor-reference-data.mjs`, and `data/` is deliberately **not committed** — which means a bridge run from a source checkout has no bundle until `npm run vendor:data` generates one, and reports that plainly rather than pretending.

`bridge-version` reports which state you are in:

```jsonc
"bundle": { "state": "unavailable", "reason": "No bundled reference data is present…", "remedy": "…run npm run vendor:data…" }
"bundle": { "state": "available", "generatedAt": "…", "bridgeVersion": "0.10.0", "entryCount": 5, "sourceArtifacts": ["eu.exeris:exeris-app-bom:0.12.0", "eu.exeris:exeris-codegen-java:0.12.0", "eu.exeris:exeris-sdk-annotations:0.13.3", "eu.exeris:exeris-sdk-source-model:0.13.3"] }
```

The bundle ships with the **annotation catalog, AST schema and brief schema** (from the released `exeris-sdk` jars; the brief schema is pinned by the `briefSchemaFormat` it declares, and `exeris://sdk/brief-schema` serves it), the **generator catalogue** (from the released `exeris-codegen-java` jar) and the **application starter** (the tested tooling + kernel + SDK triple, from the released `exeris-app-bom`, `exeris-app-parent` and `exeris-app-starter` POMs at `EXERIS_TOOLING_VERSION`; `build-get_starter` reads it), all generated at prepack time, from the local Maven repository: the SDK jars at `EXERIS_SDK_VERSION` and the tooling artefacts at `EXERIS_TOOLING_VERSION`. Every entry carries a SHA-256 that is verified on each read (a truncated file parses fine and is quietly wrong) and a `sourceArtifact` coordinate, so an answer can say which upstream release it reflects.

`prepack` runs the script with `--strict`, so a published package always carries all five entries and the registry snapshot: a missing SDK jar, generator-catalogue jar, application-starter POM or snapshot source fails the pack. `npm run vendor:data` is not strict: it writes what it finds, warns about what it cannot, and writes an empty bundle when no local Maven repository holds the SDK jars. A generator-catalogue, brief-schema or starter format this build does not read fails the run in either mode, and so does an application BOM POM present without its parent and starter POMs. The registry snapshot under `data/docs/` is read from GitHub at pack time, or from a directory named by `EXERIS_DOCS_SNAPSHOT_SOURCE`; `GITHUB_TOKEN`, when set, only raises the API rate limit.
