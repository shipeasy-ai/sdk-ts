# CLAUDE.md — `@shipeasy/sdk` (TypeScript)

Guidance for AI agents (and humans) working in this repository.

## What this is

`@shipeasy/sdk` — the TypeScript SDK for [Shipeasy](https://shipeasy.ai): feature
flags, dynamic configs, kill switches, A/B experiments, metric tracking, `see()`
error reporting, and SSR/i18n helpers. Dual build (tsup): the **server** entry
(`@shipeasy/sdk/server`, server key) and the **browser** entry
(`@shipeasy/sdk/client`, public client key) — never interchange the keys. Source
under `src/`, tests under `src/__tests__/` (run with `vitest`).

## Repo layout — this is a pnpm workspace

The repo root is `@shipeasy/sdk` itself; the devtools overlays are separate
packages under `packages/`:

| Path | Package | Ships as |
| --- | --- | --- |
| `.` (root) | `@shipeasy/sdk` | npm — peers: `next`, `@openfeature/*`, nothing else |
| `packages/devtools-core` | `@shipeasy/devtools-core` | npm — headless core (peer: `zod`) |
| `packages/react-native-devtools` | `@shipeasy/react-native-devtools` | npm — RN/Expo overlay (react/expo peers) |
| `packages/browser-devtools` | `@shipeasy/browser-devtools` | **private** — bundled to the hosted `se-devtools.js` |

**The point of the split is `@shipeasy/sdk`'s peer list. Do not add a react /
react-native / expo / zod / react-hook-form peer to the root package** — an app
installing the SDK to read a flag must never resolve a UI toolchain (that is what
caused the `zod@3` `ERESOLVE` wall pre-8.0.0). New overlay dependencies belong on
the overlay package that uses them.

The overlays reach the SDK only through `@shipeasy/sdk/devtools-contract`
(`src/devtools-contract/`) — a zero-dependency seam holding the `globalThis`
bridge, the capability payload, the override-cookie format, the i18n markers and
the `see()` builders. **Nothing in that directory may import a third-party module
or the client Engine**: overlays take `@shipeasy/sdk` as a *peer* so there is one
Engine and one bridge key, and a runtime import of `../client` there would inline
a second Engine into every overlay bundle.

Run scripts across every package with `pnpm -r --include-workspace-root run
<script>` (plain `pnpm -r` silently skips the root — i.e. the SDK itself). The
browser overlay's served artifact is built by the shipeasy monorepo's
`packages/devtools` harness, which bundles `packages/browser-devtools/src/auto.ts`
from source and aliases the `@shipeasy/*` specifiers — keep those aliases in sync
when you add a deep import.

## Modules — each feature is its own entry

`src/{server,client}/` is a core (`core.ts`, public as `…/core` via
`entry-core.ts`) plus one file per module: `flags`, `experiments`, `events`,
`errors`, `i18n`, and client-only `bug-reports`. Shared internals are `rules.ts`
(server: the `/sdk/flags` blob + gate evaluator) and `release.ts` (client: the
`/sdk/evaluate` result), registered through a module's `requires`. Each module
is a `ServerModule` / `ClientModule` descriptor (`name`, `requires`,
`create(engine)`); the Engine delegates reads to the registered state and a
missing module warns once and returns the default (`warnMissingModule`), while
`override*` test helpers throw (`requireModule`).

Rules:

- **Core never imports a module file at runtime** (`import type` is fine). A module may import core and the shared
  internal it `requires`, never another module. `module-isolation.test.ts`
  bundles core + each module from `dist/` and fails when another module's code
  leaks in — add a signature there for any new module.
- `index.ts` per side is the full barrel: it sets `Engine.defaultModules` to all
  modules and re-exports everything. Keep it the back-compat entry.
- tsup builds every entry with `splitting: true`, so module entries share one
  core chunk (one singleton). A new entry needs `tsup.config.ts`, `exports`,
  `typesVersions`, and `sideEffects` (if it registers anything on import).

## The documented public surface (this is a contract)

Users are taught exactly **two** things, and the docs must never drift from them:

1. **`configure()`** — and its siblings `configureForTesting()` /
   `configureForOffline()` — for setup.
2. **`new Client(user)`** — the cheap, user-bound handle for *all* reads
   (`getFlag` / `getFlagDetail` / `getConfig` / `getKillswitch` / `track`, plus
   universe assignment via `universe(name).assign()`).

Plus the package-level helpers that let users avoid the heavyweight object:
`overrideFlag` / `overrideConfig` / `overrideExperiment` / `clearOverrides`,
`onChange`, the SSR helpers (`shipeasy()` / `getBootstrapData` / `getBootstrapTags` /
`getDevtoolsData` / `getDevtoolsTag`),
the global-form `ShipeasyProvider` (OpenFeature), and the `see()` family.

**The `Engine` class is an internal detail. Do NOT document it.** It stays public
for advanced/back-compat use, but no page, snippet, skill, or the README should
tell a user to construct or call an `Engine`. New user-facing capability that
today only exists on the `Engine` should get a `configure`-style or package-level
affordance, then be documented through that.

## HARD RULE: change the SDK → update the docs in the SAME change

`docs/` is the published, user-facing source of truth (rendered at
<https://shipeasy-ai.github.io/sdk-ts/> and ingested by the Shipeasy CLI/MCP `docs`
tooling and the central docs portal). If you change the SDK's **public API or
behaviour**, you MUST update the docs in the same commit:

- New/changed/removed public function, method, argument, default, or return shape
  → update the relevant `docs/pages/*.md`, the matching `docs/snippets/**`, and
  `docs/skill/SKILL.md`.
- New page / snippet / placeholder → also update `docs/manifest.json`.
- See [`docs/CLAUDE.md`](docs/CLAUDE.md) for the docs structure and conventions.

**`README.md` is generated — do not hand-edit it.** It is assembled from the docs
by `scripts/gen-readme.mjs` (install + quickstart pulled from the pages, a docs
table, and the testing section). After editing `docs/`, run:

```bash
pnpm run gen:readme
```

CI (`.github/workflows/test.yml`) re-runs it and fails if `README.md` is out of
date, so commit the regenerated file. A code change that lands without its doc
update is incomplete — when in doubt, grep `docs/` for the symbol you touched.

## Versioning & release

- Bump `version` in `package.json` and add a `CHANGELOG.md` entry.
- **A version bump pushed to `main` IS the release.** `.github/workflows/publish.yml`
  runs on every push to `main`, publishes any package whose `package.json`
  version is not on npm yet (OIDC Trusted Publishing, with provenance), then cuts
  the `v<sdk version>` tag + GitHub release from the CHANGELOG section. So bump
  the version only in the commit you mean to ship. Never `npm publish` from a
  local checkout.

## Checks before you commit

- `pnpm run type-check`, `pnpm run build`, `pnpm run test` (vitest; the suite is
  hermetic — no network). CI runs them on Node 22/24 via `test.yml`; the
  generated README shows the Tests badge.
- New public behaviour ships with a test.
- Docs updated per the hard rule above; `docs/manifest.json` stays valid JSON and
  every path it lists exists.
- `pnpm run gen:readme` and commit the result (CI checks it's in sync).
