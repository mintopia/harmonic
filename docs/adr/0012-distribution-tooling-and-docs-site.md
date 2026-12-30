# Decision: Distribution, tooling, and the docs site

Status: accepted
Date: 2026-08-28
Reconciled: 2026-10-02. CI includes lint; release, service and upgrade mechanics are detailed in ADR-0013/0034/0041–0043.

Part of the 2026-08-28 ADR reset (see README.md).

## Distribution is an npm package

Harmonic is published to the npm registry as **`@mintopia/harmonic`** and
installed/run via `npx @mintopia/harmonic` (the `bin` entry). This supersedes
the pre-reset npx-from-GitHub decision by owner confirmation — the
`package.json` change (scoped name, version, no `private: true`) was the
deliberate move to a real package. Consequences of being a package:

- Versions are semver; a release is a published version, and pinning is by
  version, not commitish.
- The `prepare` script still builds `dist/` (server via tsc, web UI via
  vite) so a git install and a local `npm install` remain runnable; build
  artifacts stay uncommitted.
- A release process (versioning, provenance, CI publish) is the standing
  obligation this choice accepts; its mechanics live in the repo's release
  tooling, not this ADR.

A packaged (or source) instance can also be **installed as an OS service** —
`harmonic install`/`uninstall`, Linux only, with a systemd or SysV init.d
backend auto-detected per host. That surface is ADR-0034; the self-restart
primitive it builds on is ADR-0030.

## Linting is oxlint

oxlint (the oxc linter) is the linter: Rust-based, own parser, no TypeScript-
compiler dependency, so it runs natively on TS 7 (typescript-eslint refuses
TS 7, and a side-by-side TS 6 toolchain purely for linting is brittle).

- Ruleset: the `correctness` category as error across the `typescript`,
  `react`, and `oxc` plugins, plus `react-hooks/rules-of-hooks` and
  `react-hooks/exhaustive-deps` as error. Non-type-checked — no type-info
  rules; `tsc` (strict) still carries type safety.
- Two deliberate disables: `react/react-in-jsx-scope` (React 19 automatic
  JSX runtime) and `react/set-state-in-effect` (too opinionated; revisit).
- Existing `// eslint-disable` directives are honoured; `no-unused-vars`
  uses `ignoreRestSiblings` + `^_`; per-file env overrides (node for
  src/scripts/tests, browser for web, vitest for tests).
- `npm run lint` / `lint:fix`; CI runs lint, typecheck and the full
  test suite on the supported Node matrix. The suite is sharded; coverage is
  measured on Node 22 only and its floor is checked on the merged shards. Type safety remains a
  separate TypeScript check.

## The docs site is Astro Starlight on GitHub Pages

User-facing documentation is a standalone static site under `website/`,
published to GitHub Pages by its own workflow on push to `main` — docs deploy
on their own cadence, decoupled from app releases. Content draws from the
repo's markdown (`README.md`, `GLOSSARY.md`, `PRODUCT.md`, `docs/**`, these
ADRs). The API reference is generated from the in-process `app.swagger()`
export (`npm run docs:openapi` writes the committed `website/src/openapi.json`
snapshot, regenerated in the Pages workflow), so it can never drift from the
zod route schemas (ADR-0011). Theming is deliberately light. If the reference
or brand needs outgrow Starlight's plugins, supersede this rather than
bolting a second generator alongside.

The repository ADR index lists the current decision set and its amendment
relationships. The original 12-document reset has grown; the index must not
freeze that historical count. Pre-reset ADR numbers refer to the archive
tag, not to same-numbered current decisions. The docs-site build and
OpenAPI generation remain separate from editing these repository ADRs.

## Absorbed at the reset

Pre-reset 0013 and 0039 in full; 0003 superseded (npm package, owner
decision). See README.md for the mapping.
