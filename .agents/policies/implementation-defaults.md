---
title: "Policy — implementation defaults"
type: reference
visibility: public
owning-repo: exeris-ai-bridge
status: active
last-verified: 2026-12-27
---

# Policy — implementation defaults

Strong defaults. Each can be overridden with explicit justification, but the default is the path of
least surprise, and an override carries its reason where the override is made.

1. **TypeScript strict mode stays on, and the lint is type-aware.** `tsconfig.json` has `strict`,
   `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`. Disabling any of these in CI or a
   per-file `@ts-ignore` requires a comment explaining why. `eslint.config.mjs` runs
   `recommendedTypeChecked` on top, for the class the compiler is not looking for — a floating
   promise, a value that has quietly become `any`, an assertion that asserts nothing. Its
   relaxations are **scoped and argued in the config, never global**: `require-await` is off only
   under `src/tools/**`, where every handler satisfies a `Promise`-returning signature MCP mandates;
   the `any` and `no-unsafe-*` family is off only in `src/**/*.test.ts`, where asserting about untyped
   wire data is the premise rather than a defect; `no-floating-promises` is off there too, because
   the `node:test` runner owns the promise `test()` returns. `no-unused-vars` is off under `src/`,
   where the compiler reports it, and the type-aware rules are off for the `.mjs` scripts. Widening one of those scopes, or adding a rule to
   them, needs the same kind of reason the existing ones carry.
2. **Stdio is the primary transport; Streamable HTTP serves the hosted families only.** Over stdio
   the MCP server is a child process of the agent. The HTTP transport is Streamable HTTP — the MCP
   specification keeps HTTP+SSE only as a deprecated fallback — served statelessly. Its
   configuration (`src/config/hosted.ts`) takes no environment and no working directory, so a
   project, a checkout or a launch command cannot reach it; keep it that way.
3. **JSON-RPC to LSP, JSON-over-stdio to the kernel adapter.** No new wire formats. The LSP server
   already speaks JSON-RPC; the kernel adapter uses newline-delimited JSON over stdio per the
   `KernelDiagnostics` contract (ADR-025 2026-06-25 amendment).
4. **`data/` is generated, never committed.** `prepack` runs `scripts/vendor-reference-data.mjs`,
   which rebuilds the bundle from released upstream artifacts, and the docs snapshot from each
   repository's default branch, and verifies every digest. Do not
   hand-edit `data/`, do not commit it, and do not add placeholder content to it — an empty
   manifest is a valid, honest state, and a missing bundle is the normal case when running from
   source.

Tool naming and registration are in [`tool-surface`](tool-surface.md); path handling is in
[`filesystem-sandbox`](filesystem-sandbox.md).
