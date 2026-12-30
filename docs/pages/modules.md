# Modules — load only what you use

The SDK is one small core plus six modules. Import the core entry and the
modules you use, list them in the one configure call, and nothing else reaches
your bundle or the network — no flag evaluator in an errors-only app, no
`/sdk/evaluate` round-trip when you only report errors, no i18n loader unless
you translate.

```ts
// Server — SERVER key
import { configure, Client } from "@shipeasy/sdk/server/core";
import { flagsModule } from "@shipeasy/sdk/server/flags";
import { errorsModule, see } from "@shipeasy/sdk/server/errors";

configure({
  apiKey: process.env.SHIPEASY_SERVER_KEY!,
  modules: [flagsModule, errorsModule],
});
```

```ts
// Browser — public CLIENT key
import { configure, Client } from "@shipeasy/sdk/client/core";
import { flagsModule } from "@shipeasy/sdk/client/flags";
import { eventsModule } from "@shipeasy/sdk/client/events";

configure({
  clientKey: import.meta.env.VITE_SHIPEASY_CLIENT_KEY,
  modules: [flagsModule, eventsModule],
});
```

Reads do not change: `new Client(user)` and the package-level helpers work
exactly as on the full entries. `shipeasy({ serverKey, modules })` and
`shipeasy({ clientKey, modules })` take the same list.

## The six modules

| Module | Entry (`server` / `client`) | Export | Covers | Network |
| --- | --- | --- | --- | --- |
| flags | `@shipeasy/sdk/{server,client}/flags` | `flagsModule` | `getFlag`, `getFlagDetail`, `getConfig`, `getKillswitch`, `overrideFlag` / `overrideConfig` | server: `/sdk/flags`; browser: `/sdk/evaluate` |
| experiments | `@shipeasy/sdk/{server,client}/experiments` | `experimentsModule` | `universe(name).assign()`, exposures, `overrideExperiment`, sticky bucketing | server: `/sdk/experiments` and `/sdk/flags` (targeting and holdout gates); browser: `/sdk/evaluate` |
| events | `@shipeasy/sdk/{server,client}/events` | `eventsModule` | `track()`; in the browser also the automatic web-vitals and engagement guardrails | `/collect` when you track |
| errors | `@shipeasy/sdk/{server,client}/errors` | `errorsModule` | `see()`, `addExtras` / `clearExtras`; in the browser also the `X-SE-Correlation` fetch/XHR correlation | `/collect` when you report |
| i18n | `@shipeasy/sdk/{server,client}/i18n` | `i18nModule` | server: SSR label prefetch and the loader tag; browser: the `i18n` facade and loader injection | the label file / loader script |
| bug reports | `@shipeasy/sdk/client/bug-reports` | `bugReportsModule` | `submitPublicBug` / `submitPublicFeature` — public intake onto your ops queue with the client key | `/cli/report` when you submit |

**Core** (`…/server/core`, `…/client/core`) is what every module builds on:
`configure()` and its `configureForTesting()` / `configureForOffline()`
siblings, `shipeasy()` and the SSR bootstrap helpers, `new Client(user)`, the
`attributes` transform and anonymous id, logging, usage telemetry, the network
switch, `onChange`, `clearOverrides`, and the devtools hand-off. It holds no
feature logic.

`flags` and `experiments` share one internal evaluator (server) or one
`/sdk/evaluate` result (browser), so listing both costs one fetch, not two.
Listing `experimentsModule` alone does not answer `getFlag` — that still needs
`flagsModule`.

## Calling a module you did not configure

Reads never throw. The call logs **one** warning per module and API, naming the
entry to import, and returns the same default as a client that has not fetched
yet:

| Call | Without its module |
| --- | --- |
| `getFlag(name, default?)` | `default` (`false`) |
| `getFlagDetail(name)` | `{ value: false, reason: "CLIENT_NOT_READY" }` |
| `getConfig(name)` | `undefined` (or your default) |
| `getKillswitch(name)` | `false` |
| `universe(name).assign()` | a not-enrolled assignment (`get` returns your fallback) |
| `track(...)` | nothing sent |
| `see(err)...` | a no-op chain, nothing sent |

Test helpers are the exception: `overrideFlag`, `overrideConfig` and
`overrideExperiment` **throw** when their module is not configured, because an
override that silently does nothing hides a broken test.

Importing only a core entry and passing no `modules` list starts nothing; the
SDK warns once at configure. `modules: []` is taken as deliberate and stays
quiet.

## Keep the full entries

`@shipeasy/sdk/server` and `@shipeasy/sdk/client` still register every module.
Every existing integration keeps working without a change, and a configure call
there may still pass `modules` to start fewer of them (their code is bundled,
but they fetch and answer nothing):

```ts
import { configure, Client, see } from "@shipeasy/sdk/server";

configure({ apiKey: process.env.SHIPEASY_SERVER_KEY! }); // every module
```

Use one style per app: mixing `@shipeasy/sdk/server` with
`@shipeasy/sdk/server/<module>` imports works (they share one SDK instance), but
the full entry pulls every module into the bundle anyway.

## Public bug and feature intake

`bugReportsModule` files onto your project's ops queue with the **client** key.
It needs no other module:

```ts
import { configure } from "@shipeasy/sdk/client/core";
import { bugReportsModule, submitPublicBug, submitPublicFeature } from "@shipeasy/sdk/client/bug-reports";

configure({ clientKey: import.meta.env.VITE_SHIPEASY_CLIENT_KEY, modules: [bugReportsModule] });

await submitPublicBug({
  title: "Checkout 500s on Safari",               // required
  description: "Open the cart, tap the price row", // optional
});
await submitPublicFeature({ title: "Dark mode", description: "Reading at night" });
```

When a report is for one of your customers only, name them with `scope`. Triage
can then limit the change to them, behind a feature flag Shipeasy creates:

```ts
await submitPublicFeature({
  title: "PO number on invoices",
  scope: { attr: "org_id", value: org.id, label: org.name },
});
```

Both reject with `PublicTicketsDisabled` when public intake is off for the
project.

## Tests

`configureForTesting({ modules })` and `configureForOffline({ modules })` take
the same list. Omit it under a full entry to seed every module; under a core
entry, list the modules the code under test reads.
