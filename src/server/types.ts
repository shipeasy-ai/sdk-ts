// Shared server-side types. Type-only (plus the FLAG_REASONS tuple) — importing
// this file costs nothing at runtime, so core and every module can share it.

import type { LogLevel } from "../logger";
import type { ServerModule } from "./core";

export interface User {
  user_id?: string;
  anonymous_id?: string;
  [attr: string]: unknown;
}

/**
 * Resolves the identified user for a request. Called once per `shipeasy()` by
 * the SDK; read your own session inside it. May be sync or async; return
 * `null`/`undefined` for an anonymous request. See {@link setServerIdentity}.
 */
export type IdentityResolver = () => User | null | undefined | Promise<User | null | undefined>;

export interface ExperimentResult<P> {
  inExperiment: boolean;
  group: string;
  params: P;
  /** The universe this experiment belongs to. Carried in the SSR bootstrap +
   *  `/sdk/evaluate` so the client can resolve `universe(name).assign()` by
   *  finding the enrolled experiment in a universe. */
  universe?: string;
}

/**
 * Why a flag evaluated the way it did (LaunchDarkly variationDetail parity).
 * Computed at the client boundary, never inside the canonical eval:
 *   - CLIENT_NOT_READY — no rules blob loaded yet (init()/initOnce() pending)
 *   - FLAG_NOT_FOUND   — the gate name isn't present in the loaded blob
 *   - OFF              — the gate exists but is disabled / killed
 *   - OVERRIDE         — a local override (overrideFlag) decided the value
 *   - RULE_MATCH       — the gate evaluated true (rules + rollout passed)
 *   - DEFAULT          — the gate evaluated false (a rule or the rollout denied)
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
  /** Returned when the config key is absent (not overridden, not in the blob). */
  defaultValue?: T;
}

export interface GateRule {
  attr: string;
  op: "eq" | "neq" | "in" | "not_in" | "gt" | "gte" | "lt" | "lte" | "contains" | "regex";
  value: unknown;
}

export interface Gate {
  rules: GateRule[];
  rolloutPct: number;
  salt: string;
  enabled: 0 | 1 | boolean;
  killswitch?: 0 | 1 | boolean;
  /**
   * Ordered gatekeeper stack (modern gates). When present it — not the flat
   * `rules`/`rolloutPct` above — drives evaluation: entries are tried
   * top-to-bottom and the gate passes on the first whose rules match AND whose
   * bucket hits. The flat columns remain only as a best-effort approximation
   * for older SDKs; a stack-aware SDK MUST prefer this. Mirrors
   * @shipeasy/core `Gatekeeper.stack`.
   */
  stack?: StackedGateEntry[] | null;
}

/** A rollout % that ramps linearly from→to over [startAt, startAt+durationMs]
 *  against wall-clock `now`. Mirrors @shipeasy/core `Ramp`. */
export interface Ramp {
  from: number; // start basis points (0–10000)
  to: number; // end basis points (0–10000)
  startAt: number; // epoch ms (UTC)
  durationMs: number; // ramp length
}

/**
 * One entry in a gate's ordered gatekeeper stack. A `condition` gates on its
 * rules then buckets at its own rollout (absent ⇒ 100%: every match passes);
 * a `rollout` buckets everyone who reached it (absent ⇒ 0%). Mirrors
 * @shipeasy/core `StackedGateEntry`.
 */
export type StackedGateEntry =
  | {
      id: string;
      type: "condition";
      pass?: "all" | "any";
      rules: GateRule[];
      rolloutPct?: number;
      bucketBy?: string | null;
      salt?: string;
      ramp?: Ramp;
    }
  | {
      id: string;
      type: "rollout";
      rolloutPct: number;
      bucketBy?: string | null;
      salt?: string;
      ramp?: Ramp;
    };

export interface ExperimentGroup {
  name: string;
  weight: number;
  params: Record<string, unknown>;
}

export interface Experiment {
  universe: string;
  targetingGate?: string | null;
  /**
   * Per-experiment holdout flag (a `type='holdout'` gate). When set and the flag
   * passes for a unit, that unit is *held out* of THIS experiment — never
   * assigned, sees the universe defaults. Checked after the universe holdout,
   * before allocation. Mirrors @shipeasy/core §B3.
   */
  holdoutGate?: string | null;
  allocationPct: number;
  /**
   * Contiguous half-open slice `[poolOffsetBp, poolOffsetBp + poolSizeBp)` of the
   * *universe* hash space this experiment claims. Used only when `hashVersion >= 2`
   * (pooled assignment / real mutual exclusion, §B4): the unit's universe segment
   * must fall in this range to be in the experiment. Null ⇒ fall back to the
   * legacy independent-salt `allocationPct` gate.
   */
  poolOffsetBp?: number | null;
  poolSizeBp?: number | null;
  /**
   * A tail of the group split kept empty (basis points) so a new variant can be
   * appended into it while running without reshuffling enrolled units. Group
   * weights sum to `10000 − reservedHeadroomBp`; a unit hashing into the reserved
   * tail is treated as not-assigned (sees universe defaults). §B5.
   */
  reservedHeadroomBp?: number | null;
  salt: string;
  groups: ExperimentGroup[];
  status: "draft" | "running" | "stopped" | "archived";
  /** Bucketing scheme version. `>= 2` unlocks pooled (mutually-exclusive) assignment. */
  hashVersion?: number;
  /** Attribute to bucket on (e.g. company_id); defaults to user_id/anonymous_id. */
  bucketBy?: string | null;
  /**
   * Durable per-unit overrides (spec step 1, tier 1): bucketing-unit value → the
   * forced group. Forced-but-gated — the unit still has to pass targeting and not
   * be held out, else it sees universe defaults. Bypasses allocation + the
   * weighted pick only. Applies on every hash_version. Mirrors @shipeasy/core.
   */
  idOverrides?: Record<string, string> | null;
  /**
   * Durable cohort/GK overrides (spec step 1, tier 2): priority-ordered
   * `{ gate, group }`. First entry whose gate passes forces that group (again
   * forced-but-gated). ID overrides win over cohort overrides. Mirrors @shipeasy/core.
   */
  cohortOverrides?: { gate: string; group: string; priority?: number }[] | null;
}

/** One param the universe owns: a name, a type, and the default a variant
 *  inherits when it doesn't override the value (§A/§B2). */
export interface UniverseParam {
  name: string;
  type: "bool" | "int" | "number" | "string";
  default: unknown;
}
export type UniverseParamSchema = UniverseParam[];

/** One persisted sticky assignment: group + 8-char salt prefix (reshuffle key). */
export interface StickyEntry {
  g: string;
  s: string;
}

/** Per-experiment sticky seam bound to one (unit, experiment): `get` reads the
 *  stored entry, `set` persists a freshly-assigned one. Built over a
 *  {@link StickyBucketStore} by the assignment path. */
export interface StickyContext {
  get(): StickyEntry | undefined;
  set(entry: StickyEntry): void;
}

/**
 * Pluggable sticky-bucketing store for the server (doc 20 §2). Keyed by the
 * bucketing unit; the value is that unit's per-experiment assignments. Absent
 * from {@link EngineOptions} ⇒ today's deterministic behaviour. Use
 * {@link createInMemoryStickyStore} or a cookie-bridge built from request
 * cookies.
 */
export interface StickyBucketStore {
  get(unit: string): Record<string, StickyEntry> | undefined;
  set(unit: string, exp: string, entry: StickyEntry): void;
}

export interface Universe {
  holdout_range: [number, number] | null;
  /**
   * The universe's config schema — the single source of truth for param names,
   * types, and defaults (§A). The `assign()` merge layers these defaults *under*
   * an assigned variant's overrides so an unset param still returns the universe
   * default. Null/absent ⇒ no defaults (legacy: variant params returned verbatim).
   */
  param_schema?: UniverseParamSchema | null;
}

export interface Killswitch {
  killed: 0 | 1 | boolean;
  switches?: Record<string, 0 | 1 | boolean>;
}

/** Body of `GET /sdk/flags` — the snapshot's `flags` field. See {@link Engine.fromSnapshot}. */
export interface FlagsBlob {
  version: string;
  plan: string;
  gates: Record<string, Gate>;
  configs: Record<string, { value: unknown }>;
  killswitches: Record<string, Killswitch>;
  /**
   * Per-project VERIFY key (base64url of `Kp`) for signed DevTools override
   * cookies, injected by the worker. Absent when `SE_OVERRIDE_SECRET` is unset —
   * then override cookies are never trusted (fail-closed). Paired with `overrideKeyId`.
   */
  overrideKey?: string;
  /** Rotation id the override cookie's `keyId` must match. */
  overrideKeyId?: string;
}

/** Body of `GET /sdk/experiments` — the snapshot's `experiments` field. See {@link Engine.fromSnapshot}. */
export interface ExpsBlob {
  version: string;
  universes: Record<string, Universe>;
  experiments: Record<string, Experiment>;
}

export interface BootstrapPayload {
  flags: Record<string, boolean>;
  configs: Record<string, unknown>;
  experiments: Record<string, ExperimentResult<Record<string, unknown>>>;
  killswitches: Record<string, boolean | Record<string, boolean>>;
  /** Per-universe param defaults (name → default map) so the client can resolve
   *  `universe(name).get(field)` to the universe default even when the unit is
   *  not enrolled in any experiment there. Only universes with running
   *  experiments are included. */
  universes?: Record<string, { defaults: Record<string, unknown> }>;
}

// ---- Evaluation helpers ----

/**
 * The result of `universe(name).assign(user)` — a user's standing in a universe.
 * A universe is a mutual-exclusion pool, so a unit lands in **at most one**
 * experiment. Never throws: an un-enrolled unit still resolves `get()` to the
 * universe defaults (or your fallback).
 *
 * Exposure is logged **on read** (spec step 7): the single exposure fires the
 * first time an enrolled unit's param is actually read via `get()`, not at
 * `assign()` time — so an assignment that is computed but never read logs
 * nothing. Deduped per process; the durable per-(unit, experiment, group) dedup
 * lives server-side. Pass `{ exposure: false }` to read without logging (peek).
 */
export interface Assignment<P = Record<string, unknown>> {
  /** The experiment the unit landed in, or `null` when not enrolled. */
  readonly name: string | null;
  /** The assigned variant/group name, or `null` when not enrolled. */
  readonly group: string | null;
  /** True iff the unit is enrolled in an experiment in this universe. Reading it
   *  does NOT log an exposure (only `get()` of a param does). */
  readonly enrolled: boolean;
  /**
   * Read a resolved param: the assigned variant's override, else the universe
   * default, else `fallback`. Works even when not enrolled (variant layer is
   * absent, so you get `universeDefault ?? fallback`). The first enrolled read
   * logs the single exposure; pass `{ exposure: false }` to suppress it (peek).
   *
   * Supply the universe's param shape at the `universe()` call to get typed
   * fields and autocompleted names — `universe<{ primary_label: string }>("hero_cta")`
   * makes `.get("primary_label")` a `string | undefined` and rejects a typo.
   * Without a shape the field is any `string` and the value is `unknown`,
   * exactly as before.
   */
  get<K extends keyof P & string>(
    field: K,
    fallback?: P[K],
    opts?: { exposure?: boolean },
  ): P[K] | undefined;
}

export type EngineEnv = "dev" | "staging" | "prod";

export interface EngineOptions {
  apiKey: string;
  baseUrl?: string;
  /**
   * Which published env to read values from. Omit it (the default) to read the
   * env the server key is bound to — the SDK then sends no `?env=` at all.
   * Set it only to override that binding for this process.
   */
  env?: EngineEnv;
  /**
   * Preload the flags blob synchronously without a network fetch. Primarily
   * for tests; production callers should rely on init()/initOnce().
   */
  initialBlob?: FlagsBlob;
  /**
   * Master network switch — when `false`, the SDK makes NO outbound requests at
   * all: init()/initOnce() never fetch (getters read code defaults / overrides),
   * track() and exposure logging are no-ops, usage telemetry is off, and
   * SDK-internal error self-monitoring is off. Think of it as a production-safe
   * offline mode.
   *
   * DEFAULT is environment-derived (see {@link isProductionEnv}): ON in
   * production, OFF everywhere else — so a local/dev/CI run never phones home
   * unless you opt in. Production is inferred from `SHIPEASY_ENV`/`NODE_ENV`, or
   * (when neither is set, e.g. on Cloudflare Workers) from the `env` option
   * above, which defaults to `"prod"`. Pass an explicit value to override.
   */
  isNetworkEnabled?: boolean;
  /**
   * Per-evaluation usage telemetry ("tracking"/outside logging). Each
   * getFlag/getConfig/getExperiment/getKillswitch (and the per-key evaluate()
   * loop) fires one fire-and-forget beacon counted by Cloudflare's native
   * per-path analytics.
   *
   * DEFAULT is environment-derived: ON in production, OFF everywhere else (same
   * inference as {@link isNetworkEnabled}). Pass `true` to force it off, `false`
   * to force it on. NOTE: on Cloudflare Workers each beacon is an outbound
   * subrequest (cap 50 free / 1000 paid per invocation), so disable this on hot
   * request paths that evaluate many flags per request. Forced off whenever
   * `isNetworkEnabled` is false.
   */
  disableTelemetry?: boolean;
  /** Override the telemetry beacon host. Defaults to {@link DEFAULT_TELEMETRY_URL}. */
  telemetryUrl?: string;
  /**
   * How chatty the SDK is on `console` when it catches an error internally.
   * Every public runtime method (getFlag/getConfig/getExperiment/getKillswitch/
   * track/logExposure/see) fails silently — it returns a safe default rather
   * than throwing — and surfaces the swallowed error through this level so you
   * still find out. Ordering: `silent` < `error` < `warn` < `info` < `debug`.
   * Defaults to `"warn"` (prints `error` + `warn`). Pass `"silent"` to mute the
   * SDK entirely. See {@link LogLevel}.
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
   * Attribute names usable for targeting but never persisted in analytics
   * (LD/Statsig `privateAttributes`). The server evaluates locally so private
   * attrs never leave for evaluation at all; the only egress is `/collect`, and
   * the listed keys are stripped from every outbound `track()` payload.
   */
  privateAttributes?: string[];
  /**
   * Sticky-bucketing store (doc 20 §2). When provided, `getExperiment` locks a
   * unit to its first-assigned variant — changing allocation % or weights won't
   * re-bucket enrolled units (changing the experiment salt is the reshuffle
   * lever). Absent ⇒ deterministic (fully backward compatible). Built-ins:
   * {@link createInMemoryStickyStore}, or a cookie-bridge over `__se_sticky`.
   */
  stickyStore?: StickyBucketStore;
  /**
   * Test mode — no network at all. init()/initOnce() are no-ops (never fetch),
   * track() is a no-op, telemetry is forced off, and the client starts
   * "initialized" with an empty blob. Prefer the {@link Engine.forTesting}
   * factory over passing this directly.
   */
  testMode?: boolean;
  /**
   * Opt in to the unsigned dev-only `se_ov_dev` URL-override cookie (written by
   * the browser SDK in non-production builds) inside `withRequestOverrides`.
   * Default false. Honoured only in a non-production process; in production it
   * is ignored (one warning) and the cookie is never even read.
   */
  devOverrides?: boolean;
  /**
   * The modules this engine runs — only these fetch, poll and answer reads.
   * Import each from its own entry (`flagsModule` from `@shipeasy/sdk/server/flags`,
   * `errorsModule` from `@shipeasy/sdk/server/errors`, …) so code for the rest
   * is never loaded. Omitted: every module when the all-in-one
   * `@shipeasy/sdk/server` entry is loaded, none from `@shipeasy/sdk/server/core`.
   */
  modules?: readonly ServerModule[];
}

