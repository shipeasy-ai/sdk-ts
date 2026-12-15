// Shared browser-side types. Type-only (plus the FLAG_REASONS tuple) — core and
// every module share it at no runtime cost.

import type { LogLevel } from "../logger";
import type { DevtoolsCapabilities } from "../devtools-contract/capabilities";
import type { ClientModule } from "./core";

export interface User {
  user_id?: string;
  [attr: string]: unknown;
}

export interface ExperimentResult<P> {
  inExperiment: boolean;
  group: string;
  params: P;
}

/** Options object form of `getExperiment` — the legacy `decode`/`variants`
 *  positional args plus per-call exposure control. */
export interface GetExperimentOptions<P> {
  /** Decode the raw stored params into the typed shape callers want. */
  decode?: (raw: unknown) => P;
  /** Variant-specific param overrides merged on top of group params. */
  variants?: Record<string, Partial<P>>;
  /**
   * Override automatic exposure logging for this read. Defaults to the client's
   * setting (`disableAutoExposure` flips it). `false` reads the variant without
   * logging an exposure — pair with `logExposure(name)` at render time.
   */
  logExposure?: boolean;
}

/**
 * Why a flag evaluated the way it did (LaunchDarkly variationDetail parity).
 * Computed at the client boundary:
 *   - CLIENT_NOT_READY — no eval result yet (identify() hasn't resolved)
 *   - FLAG_NOT_FOUND   — the gate name isn't present in the eval result
 *   - OFF              — folded into DEFAULT here (the server pre-evaluates the
 *     gate's enabled/killed state into a plain boolean, so the browser can't
 *     distinguish a disabled gate from one a rule denied)
 *   - OVERRIDE         — a local override or a ?se_gate_/?se_ks_ URL override
 *     decided the value
 *   - RULE_MATCH       — the gate evaluated true
 *   - DEFAULT          — the gate evaluated false
 */
export const FLAG_REASONS = [
  "CLIENT_NOT_READY",
  "FLAG_NOT_FOUND",
  "OFF",
  "OVERRIDE",
  "RULE_MATCH",
  "DEFAULT",
] as const;
export type FlagReason = (typeof FLAG_REASONS)[number];

export interface FlagDetail {
  value: boolean;
  reason: FlagReason;
}

/** Options object form of `getConfig` — keeps the legacy `decode` callback and
 *  adds a `defaultValue` returned when the config key is absent. */
export interface GetConfigOptions<T = unknown> {
  /** Decode the raw stored value into the typed shape callers want. */
  decode?: (raw: unknown) => T;
  /** Returned when the config key is absent (not overridden, not in the eval result). */
  defaultValue?: T;
}

export interface EvalExpResult {
  inExperiment: boolean;
  group: string;
  params: Record<string, unknown>;
  /** The universe this experiment belongs to — lets `universe(name).assign()`
   *  find the enrolled experiment within a universe. */
  universe?: string;
}

export interface EvalResponse {
  flags: Record<string, boolean>;
  configs: Record<string, unknown>;
  experiments: Record<string, EvalExpResult>;
  /** Per-universe param defaults (name → default map) so `universe(name).get()`
   *  resolves to the universe default even when the unit is not enrolled. */
  universes?: Record<string, { defaults: Record<string, unknown> }>;
  /**
   * Killswitch state, flattened by the server. A boolean means the killswitch
   * is whole-killed; an object means it's not whole-killed and carries per-
   * switch booleans.
   */
  killswitches?: Record<string, boolean | Record<string, boolean>>;
  /**
   * Newly-assigned sticky entries (doc 20 §2). The worker returns these so the
   * browser can merge them into the `__se_sticky` cookie. Present only when
   * sticky bucketing is on and at least one assignment was made/refreshed.
   */
  sticky?: Record<string, StickyCookieEntry>;
  /**
   * Project capability flags for the devtools overlays (worker blob format ≥6).
   * `allow_public_tickets` drives the "file a public bug" affordance — absent on
   * older workers, so readers must treat missing as false.
   */
  devtools?: { allow_public_tickets?: boolean };
}

/**
 * The result of `universe(name).assign()` — the visitor's standing in a universe.
 * A universe is a mutual-exclusion pool, so the visitor lands in **at most one**
 * experiment. Never throws: an un-enrolled visitor still resolves `get()` to the
 * universe defaults (or your fallback). `assign()` auto-logs one exposure when
 * enrolled (subject to `disableAutoExposure`).
 */
export interface Assignment<P = Record<string, unknown>> {
  /** The experiment the visitor landed in, or `null` when not enrolled. */
  readonly name: string | null;
  /** The assigned variant/group name, or `null` when not enrolled. */
  readonly group: string | null;
  /** True iff the visitor is enrolled in an experiment in this universe. */
  readonly enrolled: boolean;
  /**
   * Read a resolved param: variant override ?? universe default ?? `fallback`.
   *
   * Supply the universe's param shape at the `universe()` call to get typed
   * fields and autocompleted names — `universe<{ button_color: string }>("checkout")`
   * makes `.get("button_color")` a `string | undefined` and rejects a typo.
   * Without a shape the field is any `string` and the value is `unknown`,
   * exactly as before.
   */
  get<K extends keyof P & string>(field: K, fallback?: P[K]): P[K] | undefined;
}

/** One persisted sticky assignment: group + 8-char salt prefix (reshuffle key). */
export interface StickyCookieEntry {
  g: string;
  s: string;
}

// ---- Non-DOM runtime safety (React Native, etc.) ----
//
// React Native (and some server runtimes) define a global `window` that === the
// global object but expose NO DOM APIs on it: `window.addEventListener` is
// undefined and `document` / `localStorage` / `sessionStorage` / `document.cookie`
// simply don't exist. Using `typeof window !== "undefined"` as a "we're in a real
// browser" proxy therefore throws under React Native. These helpers gate on the
// actual capability so the browser build degrades gracefully — evaluation,
// `track()`, exposure logging and `see()` all still work over `fetch`; only the
// DOM-only extras (lifecycle listeners, cookie/storage persistence, devtools
// hotkey, loader-driven i18n events) are skipped when there is no DOM.

export interface AutoCollectGroups {
  vitals: boolean;
  errors: boolean;
  engagement: boolean;
}

export type EngineEnv = "dev" | "staging" | "prod";

/**
 * A pluggable persistence backend for the anonymous id. Primarily for non-DOM
 * runtimes (React Native / Expo) where there is no cookie or `localStorage`, so
 * the anon id would otherwise regenerate every app launch and re-bucket the
 * visitor. Point it at `@react-native-async-storage/async-storage` (or any
 * store) and the SDK hydrates a stable id before the first `/sdk/evaluate`:
 *
 * ```ts
 * import AsyncStorage from "@react-native-async-storage/async-storage";
 * configure({
 *   clientKey: "...",
 *   anonymousStore: {
 *     get: (k) => AsyncStorage.getItem(k),
 *     set: (k, v) => AsyncStorage.setItem(k, v),
 *     remove: (k) => AsyncStorage.removeItem(k),
 *   },
 * });
 * ```
 *
 * Methods may be sync or async — the SDK awaits either. Any thrown error is
 * swallowed (the in-memory id is used as a fallback).
 */
export interface AnonymousStore {
  get(key: string): string | null | Promise<string | null>;
  set(key: string, value: string): void | Promise<void>;
  remove(key: string): void | Promise<void>;
}

export interface EngineOptions {
  sdkKey: string;
  baseUrl?: string;
  /**
   * Cookie `Domain` for the override cookies (`se_ov`, `se_ov_dev`), e.g.
   * `".example.com"`, so an API on a sibling subdomain sees them. Default:
   * auto-detected (broadest domain the browser accepts; host-only on localhost
   * / IPs).
   */
  overrideCookieDomain?: string;
  autoGuardrails?: boolean;
  /**
   * Per-group enablement for auto-collected metrics. When set, overrides the
   * blanket `autoGuardrails` flag for the specific groups listed. Any group
   * not present in the object falls back to `autoGuardrails` (defaulting to
   * true when `autoGuardrails` is true).
   */
  autoGuardrailGroups?: Partial<AutoCollectGroups>;
  /**
   * Emit `__auto_*` metric events for ALL visitors, not just experiment
   * participants. Default false: auto-metrics are gated on the visitor having
   * seen ≥1 experiment exposure (the only data the analysis pipeline reads;
   * ungated emission is pure AE write cost at scale — see cost.md).
   */
  autoCollectAlways?: boolean;
  /** Which published env to read values from. Defaults to "prod". */
  env?: EngineEnv;
  /**
   * Master network switch — when `false`, the browser SDK makes NO outbound
   * requests at all: identify()/init never call /sdk/evaluate (getters read code
   * defaults / overrides), track() and exposure logging are no-ops, usage
   * telemetry is off, and SDK-internal error self-monitoring is off.
   *
   * DEFAULT is environment-derived (see {@link isProductionEnv}): ON in
   * production, OFF everywhere else. In the browser there is usually no native
   * `NODE_ENV`, so production is taken from the `env` option above (default
   * `"prod"`) — meaning it defaults ON. Pass `false` (or set `env: "dev"`) to
   * keep a local build quiet.
   */
  isNetworkEnabled?: boolean;
  /**
   * Per-evaluation usage telemetry ("tracking") — each getFlag/getConfig/
   * getExperiment/getKillswitch call fires one fire-and-forget sendBeacon so
   * usage is counted by Cloudflare's native per-path analytics.
   *
   * DEFAULT is environment-derived: ON in production, OFF everywhere else (same
   * inference as {@link isNetworkEnabled}). Pass `true` to force it off, `false`
   * to force it on. Forced off whenever `isNetworkEnabled` is false.
   */
  disableTelemetry?: boolean;
  /** Override the telemetry beacon host. Defaults to {@link DEFAULT_TELEMETRY_URL}. */
  telemetryUrl?: string;
  /**
   * How chatty the SDK is on `console` when it catches an error internally.
   * Every public runtime method (getFlag/getConfig/getExperiment/getKillswitch/
   * track/logExposure/see) fails silently — returning a safe default instead of
   * throwing — and surfaces the swallowed error through this level. Ordering:
   * `silent` < `error` < `warn` < `info` < `debug`. Defaults to `"warn"`.
   */
  logLevel?: LogLevel;
  /**
   * Opt out of SDK-internal error self-monitoring. When one of the SDK's own
   * last-resort guards catches an internal failure (an "on our end" bug), the
   * SDK reports it to Shipeasy's own project so we can track SDK bugs across
   * apps — never to your project. ON by default; forced off in test mode. Pass
   * `true` to disable.
   */
  disableInternalErrorReporting?: boolean;
  /**
   * Suppress automatic exposure logging in `getExperiment` (Statsig's
   * `disableExposureLogging`). Default false — reading an enrolled variant
   * auto-logs a deduped exposure. When true, no exposure fires unless you call
   * `logExposure(name)` yourself, or pass `{ logExposure: true }` per call.
   */
  disableAutoExposure?: boolean;
  /**
   * Attribute names usable for targeting but never persisted in analytics
   * (LD/Statsig `privateAttributes`). They are sent to `/sdk/evaluate` under
   * `private_attributes` so the edge can evaluate with them (unavoidable —
   * the edge evaluates), but the worker never stores them, and the listed keys
   * are stripped from any `track(props)` payload.
   */
  privateAttributes?: string[];
  /**
   * Sticky bucketing (doc 20 §2). ON by default in the browser: a unit's
   * first-assigned variant is locked in the `__se_sticky` cookie so changing an
   * experiment's allocation % or group weights never silently re-buckets
   * enrolled users. Changing the experiment salt is the deliberate reshuffle
   * lever. Pass `false` to opt out (pure deterministic eval).
   */
  stickyBucketing?: boolean;
  /**
   * Pluggable persistence for the anonymous id (React Native / Expo, or any
   * runtime without a cookie / `localStorage`). When set, the SDK hydrates the
   * stored id before the first `/sdk/evaluate` so bucketing stays stable across
   * app launches; on a fresh device it persists the freshly-minted id. See
   * {@link AnonymousStore}.
   */
  anonymousStore?: AnonymousStore;
  /**
   * Test mode — no network at all. identify()/init are no-ops (never call
   * /sdk/evaluate), track() is a no-op, telemetry is forced off, and the client
   * starts "ready" with an empty eval result. Prefer the
   * {@link Engine.forTesting} factory over passing this directly.
   */
  testMode?: boolean;
  /**
   * The modules this engine runs — only these fetch and answer reads. Import
   * each from its own entry (`flagsModule` from `@shipeasy/sdk/client/flags`,
   * `errorsModule` from `@shipeasy/sdk/client/errors`, …) so code for the rest
   * never reaches your bundle. Omitted: every module when the all-in-one
   * `@shipeasy/sdk/client` entry is loaded, none from `@shipeasy/sdk/client/core`.
   */
  modules?: readonly ClientModule[];
}

/** Bridge written to window.__shipeasy — mirrors the browser devtools' contract. */
export interface ShipeasySdkBridge {
  getFlag(name: string): boolean;
  getExperiment(name: string): { inExperiment: boolean; group: string } | undefined;
  getConfig(name: string): unknown;
  /** Live killswitch state (true = killed) — the devtools Killswitches panel reads it. */
  getKillswitch?(name: string): boolean;
  /** Last identify() payload (caller fields ⊕ auto-collected attrs) — the
   *  devtools User panel reads it. Null before the app identifies. */
  user?: Record<string, unknown> | null;
}

// Bootstrap payload injected by the server via `window.__SE_BOOTSTRAP`.
// Allows flags.get/getConfig to return real values synchronously on first
// render when the server has pre-evaluated them, without hitting _mountedAndReady.
export interface BootstrapPayload {
  flags: Record<string, boolean>;
  configs: Record<string, unknown>;
  experiments: Record<
    string,
    { inExperiment: boolean; group: string; params: Record<string, unknown> }
  >;
  /**
   * Killswitch state, flattened by the server. A value of `boolean` means the
   * killswitch is killed as a whole (no per-switch detail); a `Record` means
   * the killswitch is not whole-killed and the map carries per-switch state.
   */
  killswitches?: Record<string, boolean | Record<string, boolean>>;
  /** i18n profile the server rendered with, so the client loader matches. No key is embedded. */
  i18nProfile?: string;
  apiUrl?: string;
  /** Stable anonymous bucketing id the server evaluated against (cross-SDK contract). */
  anonId?: string;
  /**
   * The identified user the SERVER evaluated against (its `identify()` result),
   * emitted as `data-user`. The browser SDK adopts it so `bridge.user` shows the
   * server's identity and the bootstrap flags are already this user's — no
   * anon→identified flip. A later client `identify()` reconciles against it
   * (no-op when it matches). Absent for anonymous SSR.
   */
  user?: User;
}

